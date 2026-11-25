import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse, type Block, type Node } from '@progfay/scrapbox-parser';
import sharp from 'sharp';
import { namedNotePath, noteId } from '../src/lib/note-filenames.ts';
import { normalizeMarkdownLayout } from '../src/lib/markdown-layout.ts';

interface ExportPage {
  title: string;
  id?: string;
  updated?: number;
  lines: (string | { text: string })[];
}
interface Note {
  title: string;
  filename: string;
  updated?: number;
  blocks: Block[];
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const label = (value: string) => value.replace(/[\\[\]]/g, '\\$&');
const destination = (url: string) => url.replace(/[()\s<>]/g, c => '%' + c.charCodeAt(0).toString(16));
const mdLink = (text: string, url: string) => `[${label(text)}](${destination(url)})`;
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const isImage = (n: Node) => n.type === 'image' || n.type === 'strongImage';
const isIcon = (n: Node) => n.type === 'icon' || n.type === 'strongIcon';

function* walk(nodes: Node[]): Generator<Node> {
  for (const node of nodes) {
    yield node;
    if ('nodes' in node) yield* walk(node.nodes);
  }
}

function* noteNodes(note: Note) {
  for (const block of note.blocks) {
    if (block.type === 'line') yield* walk(block.nodes);
    if (block.type === 'table') for (const row of block.cells) for (const cell of row) yield* walk(cell);
  }
}

function imageSource(node: Node, project: string, icons: Map<string, string>) {
  if (isImage(node)) return node.src;
  if (!isIcon(node)) return;
  const path = node.pathType === 'root' ? node.path.slice(1) : `${project}/${node.path}`;
  const slash = path.indexOf('/');
  return icons.get(path) ?? `https://scrapbox.io/api/pages/${encodeURIComponent(path.slice(0, slash))}/${encodeURIComponent(path.slice(slash + 1))}/icon`;
}

async function atomicWrite(path: string, data: string | Buffer, replace: boolean, updated?: number) {
  const temporary = join(dirname(path), `.scrapbox-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { flag: 'wx' });
    if (updated !== undefined) await utimes(temporary, updated, updated);
    if (replace) await rename(temporary, path);
    else await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function fetchImage(source: string) {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt < 3) continue;
      throw error;
    }
    await response.body?.cancel();
    if (attempt === 3 || (response.status < 500 && response.status !== 429)) {
      throw new Error(`HTTP ${response.status}`);
    }
  }
}

async function convertImage(source: string, output: string, original?: string) {
  const asset = `assets/scrapbox-${hash(source)}.webp`;
  const path = join(output, asset);
  try {
    const cached = await readFile(path);
    if ((await sharp(cached).metadata()).format === 'webp') return asset;
  } catch (error) {
    if (!isMissing(error) && (error as NodeJS.ErrnoException).code) throw error;
  }
  let input: Buffer | undefined;
  if (original) {
    try { input = await readFile(original); }
    catch (error) { if (!isMissing(error)) throw error; }
  }
  input ??= await fetchImage(source);
  const webp = await sharp(input, { animated: true }).rotate().webp({ quality: 85 }).toBuffer();
  await atomicWrite(path, webp, true);
  return asset;
}

function render(note: Note, notes: Map<string, Note>, project: string, icons: Map<string, string>, assets: Map<string, string>) {
  // pure previews an image on its own line (also inside a list). Split inline icons
  // from surrounding prose while keeping them at the same place in reading order.
  function inline(nodes: Node[], separateImages = true): string {
    return nodes.map(node => {
      const source = imageSource(node, project, icons);
      if (source) {
        const path = assets.get(source);
        const alt = isIcon(node) ? node.path : '';
        if (!path) {
          // The parser expands Gyazo share links into thumbnail URLs. Keep the
          // original page accessible even when its image CDN is unavailable.
          const original = source.replace(/^(https?:\/\/gyazo\.com\/[a-f\d]{32})\/thumb\/\d+$/i, '$1');
          return mdLink(alt || '画像の元URL', original);
        }
        const image = '!' + mdLink(alt, path);
        const target = node.type === 'image' && node.link;
        if (!separateImages) return target ? `[${image}](${destination(target)})` : image;
        return '\n' + image + '\n' + (target ? mdLink('リンク先', target) : '');
      }
      switch (node.type) {
        case 'hashTag': return `[${node.href}]`;
        case 'link': {
          const text = node.content || node.href;
          if (node.pathType === 'absolute') return mdLink(text, node.href);
          if (node.pathType === 'root') return mdLink(text, 'https://scrapbox.io' + node.href.split('/').map(encodeURIComponent).join('/'));
          const target = notes.get(node.href);
          return target ? mdLink(text, encodeURIComponent(target.filename)) : node.raw;
        }
        case 'strong': return `**${inline(node.nodes, separateImages)}**`;
        case 'decoration': {
          let content = inline(node.nodes, separateImages);
          if (node.rawDecos.includes('*')) content = `**${content}**`;
          if (node.rawDecos.includes('/')) content = `*${content}*`;
          if (node.rawDecos.includes('-')) content = `~~${content}~~`;
          return content;
        }
        case 'quote': {
          const lines = inline(node.nodes, separateImages).trim().split('\n');
          return lines.map(line => line.startsWith('![') ? line : '> ' + line.trimStart()).join('\n');
        }
        case 'numberList': return node.rawNumber + '. ' + inline(node.nodes, separateImages);
        case 'formula': return '$' + node.formula + '$';
        case 'googleMap': return mdLink(node.place || node.raw, node.url);
        default: return node.raw;
      }
    }).join('');
  }

  const lines = ['# ' + note.title, ''];
  const levels: number[] = [];
  for (const block of note.blocks) {
    if (block.type === 'title') continue;
    if (block.type === 'line') {
      const content = block.nodes.filter(node => node.type !== 'plain' || node.text.trim());
      if (!content.length) { lines.push(''); continue; }
      const [heading] = content;
      if (content.length === 1 && heading.type === 'decoration' && (heading.rawDecos === '*' || heading.rawDecos === '**')) {
        levels.length = 0;
        const marker = heading.rawDecos === '*' ? '##' : '#';
        lines.push(`${marker} ${inline(heading.nodes).trim()}`);
        continue;
      }
    }
    while (levels.length && levels.at(-1)! > block.indent) levels.pop();
    if (block.indent && levels.at(-1) !== block.indent) levels.push(block.indent);
    const prefix = levels.length ? '  '.repeat(levels.length - 1) + '- ' : '';
    const continuation = ' '.repeat(prefix.length);
    let body: string[];
    if (block.type === 'codeBlock') {
      const longest = Math.max(0, ...Array.from(block.content.matchAll(/`+/g), m => m[0].length));
      const fence = '`'.repeat(Math.max(3, longest + 1));
      const language = extname(block.fileName.trim()).slice(1).replace(/[^\w+-]/g, '');
      body = [block.fileName.trim(), '', fence + language, ...block.content.split('\n'), fence, ''];
    } else if (block.type === 'table') {
      const width = Math.max(0, ...block.cells.map(row => row.length));
      body = ['**' + block.fileName + '**', ''];
      for (const [index, row] of block.cells.entries()) {
        const cells = Array.from({ length: width }, (_, i) => inline(row[i] ?? [], false).replaceAll('|', '\\|'));
        body.push('| ' + cells.join(' | ') + ' |');
        if (index === 0) body.push('| ' + Array(width).fill('---').join(' | ') + ' |');
      }
      body.push('');
    } else {
      body = inline(block.nodes).trim().split(/\n+/);
    }
    for (const [index, line] of body.entries()) {
      lines.push(line ? (index === 0 ? prefix : continuation) + line : '');
    }
  }
  return normalizeMarkdownLayout(lines.join('\n').trimEnd() + '\n');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o', default: 'md' },
      overwrite: { type: 'boolean' },
      'exclude-page': { type: 'string', multiple: true },
    },
  });
  if (positionals.length !== 1) throw new Error('npm run import:scrapbox -- <export.json> [--output md] [--exclude-page タイトル] [--overwrite]');
  const [input] = positionals;
  const data = JSON.parse(await readFile(input, 'utf8'));
  if (!Array.isArray(data.pages)) throw new Error('Scrapbox JSON の pages が見つかりません。');
  const project = data.name || basename(input, extname(input));
  const output = resolve(values.output);
  await mkdir(join(output, 'assets'), { recursive: true });
  const existing = new Map((await readdir(output)).map(filename => [noteId(filename), filename]));
  const notes = new Map<string, Note>();
  const ids = new Set<string>();
  for (const page of data.pages as ExportPage[]) {
    const { title, updated } = page;
    if (typeof title !== 'string' || !Array.isArray(page.lines)) throw new Error('ページの title / lines が不正です。');
    const lines = page.lines.map(line => typeof line === 'string' ? line : line.text);
    if (!lines.every(line => typeof line === 'string')) throw new Error(`${title} の本文が不正です。`);
    if (lines[0]?.trim() === title.trim()) lines.shift();
    const id = hash(JSON.stringify([project, page.id || title]));
    if (ids.has(id) || notes.has(title)) throw new Error(`ページが重複しています: ${title}`);
    ids.add(id);
    const filename = existing.get(id) ?? namedNotePath(title, id);
    notes.set(title, { title, filename, updated, blocks: parse(lines.join('\n'), { hasTitle: false }) });
  }

  const icons = new Map<string, string>();
  for (const note of notes.values()) {
    for (const node of noteNodes(note)) {
      if (isImage(node)) { icons.set(project + '/' + note.title, node.src); break; }
    }
  }
  // A skipped user page may still supply the image for [user.icon] in an article.
  const excluded = new Set(values['exclude-page']?.map(title => title.normalize('NFC')));
  for (const title of notes.keys()) if (excluded.has(title.normalize('NFC'))) notes.delete(title);
  const sources = new Map<string, Set<string>>();
  for (const note of notes.values()) {
    for (const node of noteNodes(note)) {
      const source = imageSource(node, project, icons);
      if (source) {
        if (!sources.has(source)) sources.set(source, new Set());
        sources.get(source)!.add(note.title);
      }
    }
  }

  // A local original can supply an authenticated or expired URL. Only use a
  // basename when it identifies one source unambiguously within this export.
  const names = new Map<string, number>();
  const originalName = (url: string) => basename(new URL(url).pathname);
  for (const url of sources.keys()) {
    const name = originalName(url);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const assets = new Map<string, string>();
  const urls = Array.from(sources.keys());
  for (let i = 0; i < urls.length; i += 6) {
    await Promise.all(urls.slice(i, i + 6).map(async url => {
      try {
        const name = originalName(url);
        const original = names.get(name) === 1 && name ? join(dirname(input), 'assets', name) : undefined;
        assets.set(url, await convertImage(url, output, original));
      } catch (error) {
        console.error(`画像未取得: ${url} (${(error as Error).message})\n  記事: ${[...sources.get(url)!].join('、')}`);
      }
    }));
  }

  let saved = 0;
  for (const note of notes.values()) {
    const path = join(output, note.filename);
    const markdown = render(note, notes, project, icons, assets);
    let previous: string | undefined;
    try { previous = await readFile(path, 'utf8'); }
    catch (error) { if (!isMissing(error)) throw error; }
    if (previous !== markdown) {
      if (previous !== undefined && !values.overwrite) {
        console.error(`内容が異なる既存ファイルを保護しました: ${note.filename} (--overwrite で再生成)`);
        continue;
      }
      await atomicWrite(path, markdown, previous !== undefined, note.updated);
    }
    saved++;
  }
  console.log(`Markdown ${saved}/${notes.size} ページ、WebP ${assets.size}/${sources.size} 件 → ${output}`);
  if (saved !== notes.size || sources.size !== assets.size) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
