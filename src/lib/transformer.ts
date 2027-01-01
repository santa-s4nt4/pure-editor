import { parser } from '@lezer/markdown';

export interface TextRange { from: number; to: number }
export interface Reference extends TextRange { kind: 'page' | 'url' | 'tag'; value: string; label?: string; contentFrom?: number; contentTo?: number }

const literalNodes = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock', 'HTMLTag', 'CommentBlock', 'ProcessingInstruction']);

/** Markdown パーサーを共用し、変換・装飾・タグ索引でコードの扱いを揃える。 */
export function protectedRanges(text: string, includeLinks = true, tree = parser.parse(text)): TextRange[] {
  const ranges: TextRange[] = [];
  const definitions = new Set<string>();
  if (includeLinks && text.includes(']:')) tree.iterate({ enter(node) {
    if (node.name === 'LinkReference') {
      const match = /^\[([^\]\n]+)\]:/.exec(text.slice(node.from, node.to));
      if (match) definitions.add(match[1].trim().replace(/\s+/g, ' ').toLocaleLowerCase());
    }
  } });
  tree.iterate({ enter(node) {
    if (includeLinks && node.name === 'Link') {
      const source = text.slice(node.from, node.to);
      const explicitLink = /\]\s*[([]/.test(source);
      if (!explicitLink && (!definitions.size || !definitions.has(source.slice(1, -1).trim().replace(/\s+/g, ' ').toLocaleLowerCase()))) return;
    } else if (!literalNodes.has(node.name) && node.name !== 'Image' && node.name !== 'LinkReference') return;
    ranges.push({ from: node.from, to: node.to });
    return false;
  } });
  return ranges;
}

function escaped(text: string, at: number): boolean {
  let count = 0;
  while (at > 0 && text[--at] === '\\') count++;
  return count % 2 === 1;
}

export function isExternalUrl(value: string): boolean {
  if (!/^https?:/i.test(value)) return false;
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !/\s/.test(value); }
  catch { return false; }
}

export function pagePath(name: string): string {
  const path = name.trim().normalize('NFC').replace(/\.md$/i, '');
  if (!path || /[<>:"\\|?*#\u0000-\u001f\u007f]/.test(path) || path.split('/').some(part => !part.trim() || part === '.' || part === '..' || part.endsWith('.') || part.endsWith(' '))) {
    throw new Error('ファイル名に使えない文字が含まれています。');
  }
  return `${path}.md`;
}

export function scanReferences(text: string, tree?: ReturnType<typeof parser.parse>): Reference[] {
  if (!text.includes('[')) return [];
  const protectedText = protectedRanges(text, true, tree);
  // Both the syntax ranges and bracket matches are in source order.
  let blocked = 0;
  const refs: Reference[] = [];
  const brackets = /\[([^\[\]\n]+)\]/g;
  for (const match of text.matchAll(brackets)) {
    const from = match.index;
    const to = from + match[0].length;
    while (blocked < protectedText.length && protectedText[blocked].to <= from) blocked++;
    if ((blocked < protectedText.length && protectedText[blocked].from < to) || escaped(text, from) || text[from - 1] === '!' || /[([\]:]/.test(text[to] || '\0')) continue;
    const value = match[1].trim();
    if (!value) continue;
    const before = text.slice(text.lastIndexOf('\n', from - 1) + 1, from);
    if (/^[ xX]$/.test(value) && /^\s*(?:[-+*]|\d+[.)])\s+$/.test(before)) continue;
    const valueFrom = from + 1 + match[1].indexOf(value);
    const labeled = /^(https?:\/\/\S+)[ \t]+(.+)$/i.exec(value);
    const trailingUrl = /^(.+?)[ \t]+(https?:\/\/\S+)$/i.exec(value);
    if (labeled && isExternalUrl(labeled[1])) {
      const contentFrom = valueFrom + value.length - labeled[2].length;
      refs.push({ kind: 'url', value: labeled[1], label: labeled[2], contentFrom, contentTo: contentFrom + labeled[2].length, from, to });
    } else if (trailingUrl && isExternalUrl(trailingUrl[2])) {
      refs.push({ kind: 'url', value: trailingUrl[2], label: trailingUrl[1], contentFrom: valueFrom, contentTo: valueFrom + trailingUrl[1].length, from, to });
    } else if (isExternalUrl(value)) refs.push({ kind: 'url', value, contentFrom: valueFrom, contentTo: valueFrom + value.length, from, to });
    else refs.push({ kind: 'tag', value, contentFrom: from + 1, contentTo: to - 1, from, to });
  }
  return refs;
}

function replaceRanges(text: string, edits: (TextRange & { text: string })[]): string {
  for (const edit of edits.sort((a, b) => b.from - a.from)) text = text.slice(0, edit.from) + edit.text + text.slice(edit.to);
  return text;
}

const encodePathSegment = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
const urlDestination = (value: string) => value.replace(/[()]/g, character => character === '(' ? '%28' : '%29');

export function toMarkdown(text: string, _resolvePath: (name: string) => string = pagePath): string {
  // Save, conflict checks and GitHub publishing share this conversion.
  // List boundaries and intentional blank lines belong to the author.
  return replaceRanges(text, scanReferences(text).filter(ref => ref.kind === 'url').map(ref => ({
    ...ref,
    text: `[${ref.label ?? ref.value}](${urlDestination(ref.value)})`,
  })));
}

export function fromMarkdown(text: string, resolveInternal?: (label: string, target: string) => boolean, preservePaths = false): string {
  if (!text.includes('](')) return text;
  const edits: (TextRange & { text: string })[] = [];
  const tree = parser.parse(text);
  const blocked = protectedRanges(text, false, tree);
  tree.iterate({ enter(node) {
    if (node.name !== 'Link' || blocked.some(r => node.from >= r.from && node.from < r.to)) return;
    // タイトル付き・別名付き・参照形式のリンクは意味を失わないよう保持する。
    const match = /^\[([^\[\]\n]+)\]\(([^\s]+)\)$/.exec(text.slice(node.from, node.to));
    if (!match) return;
    const [, label, target] = match;
    let internal = false;
    try { const path = decodeURIComponent(target.replace(/^\.\//, '')); internal = !!resolveInternal?.(label, path) || (!preservePaths && path === pagePath(label)); } catch { /* 外部リンク等。 */ }
    if (internal) edits.push({ from: node.from, to: node.to, text: `[${label}]` });
    else if (isExternalUrl(target)) {
      const url = target.replace(/%28/gi, '(').replace(/%29/gi, ')');
      edits.push({ from: node.from, to: node.to, text: label === target || label === url ? `[${label}]` : `[${url} ${label}]` });
    }
    return false;
  } });
  return replaceRanges(text, edits);
}

export function extractTags(text: string): string[] {
  return [...new Set(scanReferences(text).filter(r => r.kind === 'tag').map(r => r.value))];
}

/** 最初の H1 を記事タイトルにする。コード内の # は対象にしない。 */
export function noteTitle(text: string, fallback = '無題'): string {
  // A heading on the first line cannot be inside a code block.
  let blocked: TextRange[] | undefined;
  for (const match of text.matchAll(/^ {0,3}#[ \t]+([^\n]*)$/gm)) {
    if (match.index > 0) {
      blocked ??= protectedRanges(text, false);
      if (blocked.some(range => match.index >= range.from && match.index < range.to)) continue;
    }
    return match[1].replace(/[ \t]+#+[ \t]*$/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim() || fallback;
  }
  return fallback;
}

type MarkdownNode = ReturnType<typeof parser.parse>['topNode'];

// Use the same destination for file conversion, article display and hover.
// A quoted title belongs to the image but is never part of its filename.
function imageDestination(text: string, node: MarkdownNode) {
  const url = node.getChild('URL');
  if (url) {
    const raw = text.slice(url.from, url.to);
    const path = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw;
    return { from: url.from, to: url.to, path, end: node.to };
  }
  // Earlier pure versions emitted unbracketed spaces. In that case Lezer
  // recognizes only ![alt]. Allow the legacy WebP destination on this line.
  const legacy = /^(\([ \t]*)((?:[^()<>\r\n"]|\([^()\r\n]*\))+?\.webp)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?[ \t]*\)/i.exec(text.slice(node.to));
  if (!legacy || !legacy[2].includes(' ')) return null;
  const from = node.to + legacy[1].length;
  return { from, to: from + legacy[2].length, path: legacy[2], end: node.to + legacy[0].length };
}

/** Decode a Markdown URL once, keeping literal percent signs in filenames. */
export function decodeImageDestination(source: string) {
  if (/%(?:2f|5c)/i.test(source)) return null;
  const raw = source.replace(/\\([()])/g, '$1');
  try {
    const path = decodeURIComponent(raw.replace(/%(?![0-9a-f]{2})/gi, '%25'));
    if (/[\\:\u0000-\u001f\u007f]/.test(path)) return null;
    const parts = raw.split('/');
    if (path.split('/').some((part, i) => (part === '..' || part === '.') && part !== parts[i])) return null;
    return path;
  } catch { return null; }
}

export function localImagePath(source: string) {
  const path = decodeImageDestination(source)?.replace(/^\.\//, '');
  return path && /^assets\/(?!\.)[^/]+\.webp$/i.test(path) ? path : null;
}

/** 保存先に応じて画像の URL だけを書き換える。コードは変更しない。 */
export function mapImagePaths(text: string, map: (path: string) => string): string {
  if (!text.includes('![')) return text;
  const edits: (TextRange & { text: string })[] = [];
  const tree = parser.parse(text);
  tree.iterate({ enter(node) {
    if (literalNodes.has(node.name)) return false;
    if (node.name === 'Image') {
      const url = imageDestination(text, node.node);
      if (url) {
        const next = map(url.path);
        if (next !== url.path) edits.push({ from: url.from, to: url.to, text: /\s/.test(next) ? '<' + next + '>' : next });
      }
      return false;
    }
  } });
  return replaceRanges(text, edits);
}

export function videoEmbed(value: string) {
  if (!/^https?:/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.replace(/^www\./, '');
    if (host === 'youtu.be' || host === 'youtube.com' || host === 'm.youtube.com') {
      const id = host === 'youtu.be' ? url.pathname.slice(1) : url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|embed)\/([^/]+)$/.exec(url.pathname)?.[1];
      if (id && /^[\w-]{11}$/.test(id)) return { provider: 'youtube' as const, id, src: `https://www.youtube-nocookie.com/embed/${id}`, title: 'YouTube 動画' };
    }
    if (host === 'vimeo.com' || host === 'player.vimeo.com') {
      const match = /^\/(?:video\/)?(\d+)(?:\/([a-zA-Z0-9]+))?\/?$/.exec(url.pathname);
      if (match) {
        const hash = match[2] || url.searchParams.get('h') || '';
        if (hash && !/^[a-zA-Z0-9]+$/.test(hash)) return null;
        const id = match[1];
        return { provider: 'vimeo' as const, id, hash, src: `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ''}`, title: 'Vimeo 動画' };
      }
    }
  } catch { /* URL 以外は通常のテキストとして扱う。 */ }
  return null;
}

function imageAt(text: string, node: MarkdownNode) {
  const destination = imageDestination(text, node);
  if (!destination) return null;
  const path = localImagePath(destination.path);
  if (!path) return null;
  const closingMark = node.getChildren('LinkMark')[1];
  if (!closingMark) return null;
  const alt = text.slice(node.from + 2, closingMark.from).replace(/\\([\[\]\\])/g, '$1');
  return { path, alt, length: destination.end - node.from };
}

export function localImage(source: string) {
  if (!source.startsWith('![')) return null;
  const image = parser.parse(source).topNode.firstChild?.firstChild;
  return image?.name === 'Image' && image.from === 0 ? imageAt(source, image) : null;
}

/** 本文の順で探す。コードや画像の代替テキストに書かれた URL は対象外。 */
export function firstPreviewMedia(text: string) {
  if (!/!\[|https?:\/\//i.test(text)) return null;
  const tree = parser.parse(text);
  candidates: for (const match of text.matchAll(/!\[|https?:\/\/[^\s<>()[\]"`]+/gi)) {
    const at = match.index;
    if (escaped(text, at)) continue;
    const node = tree.cursorAt(at, 1);
    do {
      if (literalNodes.has(node.name) || node.name === 'LinkReference') continue candidates;
      if (node.name === 'Image') {
        if (node.from !== at) continue candidates;
        const image = imageAt(text, node.node);
        if (image) return { provider: 'local' as const, path: image.path };
        continue candidates;
      }
      if (node.name === 'Link') {
        const url = node.node.getChild('URL');
        if (url && at < url.from) continue candidates;
      }
    } while (node.parent());
    if (match[0] !== '![') {
      const video = videoEmbed(match[0]);
      if (video) return video;
    }
  }
  return null;
}
