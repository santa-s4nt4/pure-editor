import { parser, Table } from '@lezer/markdown';
import { invoke } from '@tauri-apps/api/core';
import { folderPath, type CheckedBackend } from './folder-backend';
import { native, safeRelativePath, sha256, type LocalBackend, type Settings } from './storage';
import { workspaceLock } from './workspace';

type Destination = LocalBackend & Pick<CheckedBackend, 'writeChecked'>;
type Roots = { notes: string; images: string };
type Audit = { missing: string[]; warnings: string[] };
type FileCheck = { path: string; original: string; output: string; existed: boolean };
export interface FolderCopyPlan extends Audit {
  notes: number;
  images: number;
  skipped: number;
  conflicts: string[];
  execute(): Promise<void>;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const markdown = parser.configure(Table);
const roots = (settings: Settings): Roots => ({ notes: settings.folder, images: settings.imagesFolder || settings.folder + '/assets' });
const key = (path: string) => path.normalize('NFC').toLowerCase();
const asset = (path: string) => /^assets\/[^/]+\.webp$/i.test(path);
const encode = (name: string) => encodeURIComponent(name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function absolute(path: string) {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return '/' + parts.join('/');
}

async function validateRoots({ notes, images }: Roots, target: string) {
  const names = [notes, images, target];
  if (names.some(path => !path.startsWith('/') || path.includes('\0'))) throw new Error('コピー元とコピー先のフォルダを確認してください。');
  const [a, b, dest] = names.map(path => key(absolute(path)).replace(/\/$/, '') + '/');
  if ([a, b].some(dir => dir.startsWith(dest) || dest.startsWith(dir))) {
    throw new Error('記事・画像の保存先と同じフォルダや、入れ子のフォルダにはコピーできません。');
  }
  // Finder can return two different paths to the same folder through symlinks.
  if (native) await invoke('validate_copy_roots', { notes, images, target });
}

async function inventory(backend: LocalBackend) {
  const files = new Map<string, string>();
  for (const { path } of await backend.list()) {
    safeRelativePath(path);
    try { folderPath(path); } catch { continue; } // Never copy management files, backups or hidden entries.
    if (files.has(key(path))) throw new Error(`名前の大文字・小文字や文字の正規化だけが異なるファイルがあります。 ${path}`);
    files.set(key(path), path);
  }
  return files;
}

// Legacy indexes are evidence of possibly missing paths only. Never apply deletions,
// reuse credentials, or write the old indexes into either folder.
async function auditIndexes(source: LocalBackend, files: Map<string, string>, missing: Set<string>, warnings: string[]) {
  const listed = new Set<string>();
  for (const name of ['_sync.json', '_sync-state.json']) {
    try {
      const bytes = await source.read(name);
      if (!bytes) {
        if (name === '_sync.json') warnings.push('旧索引が見つかりません。バックアップの一覧と照合してください。');
        continue;
      }
      const value = JSON.parse(decoder.decode(bytes));
      const primary = name === '_sync.json';
      const entries = primary ? value?.version === 1 && value.files : value;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error();
      let invalid = false;
      for (const [path, entry] of Object.entries(entries)) {
        try { folderPath(path); } catch { invalid = true; continue; }
        if (listed.has(key(path))) continue;
        if (primary) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { invalid = true; continue; }
          if (!('sha256' in entry) || !/^[a-f\d]{64}$/.test(String(entry.sha256))
            || !('updatedAt' in entry) || !Number.isFinite(entry.updatedAt)
            || ('deleted' in entry && typeof entry.deleted !== 'boolean')) invalid = true;
          listed.add(key(path));
          if ('deleted' in entry && entry.deleted === true) continue;
        } else {
          if (typeof entry !== 'string' || !/^(deleted:)?[a-f\d]{64}$/.test(entry)) { invalid = true; continue; }
          if (entry.startsWith('deleted:')) continue;
        }
        if (!files.has(key(path))) missing.add(path);
      }
      if (invalid) warnings.push(`${name} に確認できない項目があります。`);
    } catch {
      warnings.push(`${name} を読み取れません。バックアップの一覧と照合してください。`);
    }
  }
}

function relativePath(directory: string[], path: string) {
  if (path.startsWith('/')) return;
  const parts = [...directory];
  for (const part of path.split('/')) {
    if (part === '..') { if (!parts.pop()) return; }
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

// Resolve URLs using the original note directory, but only against the inventory.
// No reference is ever opened as a filesystem path. Keep labels, code, metadata,
// fragments and all other bytes unchanged, including the BOM and line endings.
function prepareNote(bytes: Uint8Array, path: string, root: Roots, files: Map<string, string>, missing: Set<string>) {
  let text = decoder.decode(bytes);
  if (!text.includes('[')) return bytes;
  const directory = path.split('/').slice(0, -1);
  const notes = key(absolute(root.notes)) + '/', images = key(absolute(root.images)) + '/';
  const header = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text)?.[0].length ?? 0;
  const edits: { from: number; to: number; url: string }[] = [];
  markdown.parse(text).iterate({ enter(node) {
    if (node.name !== 'URL' || node.from < header) return;
    const value = text.slice(node.from, node.to);
    const angled = value.startsWith('<') && value.endsWith('>');
    const url = angled ? value.slice(1, -1) : value;
    if (/^(?:[a-z][\w+.-]*:|\/\/|[?#])/i.test(url)) return;
    const name = url.split(/[?#]/, 1)[0];
    let link: string;
    try { link = decodeURIComponent(name.replace(/\\([()])/g, '$1')); }
    catch { missing.add(`${path} → ${name}`); return; }
    const resolved = key(absolute(link.startsWith('/') ? link : [root.notes, ...directory, link].join('/')));
    let relative = resolved.startsWith(notes) ? resolved.slice(notes.length) : '';
    if (resolved.startsWith(images)) relative = 'assets/' + resolved.slice(images.length);
    else if (asset(link)) relative = key(link); // LocalBackend.read may already have normalized the image.
    if (!relative && link.startsWith('/')) return;
    const found = files.get(relative);
    if (!found) { missing.add(`${path} → ${name}`); return; }
    // Already portable, including valid non-ASCII or angle-bracketed destinations.
    if (relativePath(directory, link)?.normalize('NFC') === found.normalize('NFC')) return;
    const parts = found.split('/');
    let shared = 0;
    while (shared < directory.length && parts[shared] === directory[shared]) shared++;
    const next = '../'.repeat(directory.length - shared) + parts.slice(shared).map(encode).join('/') + url.slice(name.length);
    edits.push({ from: node.from, to: node.to, url: angled ? '<' + next + '>' : next });
  } });
  if (!edits.length) return bytes;
  for (const edit of edits.reverse()) text = text.slice(0, edit.from) + edit.url + text.slice(edit.to);
  return encoder.encode(text);
}

const original = (source: LocalBackend, path: string) =>
  source.readOriginal ? source.readOriginal(path) : source.read(path);

async function inspect(source: LocalBackend, root: Roots, destination?: Destination) {
  const files = await inventory(source);
  const existing = destination ? await inventory(destination) : new Map<string, string>();
  const missing = new Set<string>();
  const warnings = ['この端末で確認できる範囲の結果です。他の端末やクラウドにだけある記事・画像は確認できません。'];
  const conflicts: string[] = [], checks: FileCheck[] = [];
  let skipped = 0;
  await auditIndexes(source, files, missing, warnings);
  for (const path of files.values()) {
    let before, after;
    try {
      before = await original(source, path);
      if (!before || (asset(path) && !before.length)) { missing.add(path); continue; }
      after = asset(path) ? before : prepareNote(before, path, root, files, missing);
    } catch {
      missing.add(path);
      warnings.push(`${path} を読み取れません。ファイルの内容とアクセス権を確認してください。`);
      continue;
    }
    if (!destination) continue;
    const hash = await sha256(before);
    const output = after === before ? hash : await sha256(after);
    const present = existing.get(key(path));
    checks.push({ path, original: hash, output, existed: !!present });
    if (present) {
      const bytes = await destination.read(present);
      if (!bytes || present.normalize('NFC') !== path.normalize('NFC') || await sha256(bytes) !== output) conflicts.push(path);
      else skipped++;
    }
  }
  const images = [...files.values()].filter(asset).length;
  return { notes: files.size - images, images, skipped, conflicts, missing: [...missing], warnings, checks, files };
}

export async function auditLocalFolder(source: LocalBackend, settings: Settings): Promise<Audit> {
  const { missing, warnings } = await inspect(source, roots(settings));
  return { missing, warnings };
}

export async function planFolderCopy(source: LocalBackend, settings: Settings, destination: Destination, target: string): Promise<FolderCopyPlan> {
  const root = roots(settings);
  await validateRoots(root, target);
  if (source === destination || (source.coordinationKey && source.coordinationKey === destination.coordinationKey)
    || ('root' in destination && destination.root !== target)) throw new Error('コピー先が選択したフォルダと一致しません。');
  const { checks, files, ...summary } = await inspect(source, root, destination);
  // Keep hashes rather than every attachment in memory while waiting for confirmation.
  const copy = async () => {
    if (summary.conflicts.length || summary.missing.length) throw new Error('不足または同名の異なるファイルを確認してから、もう一度お試しください。');
    await validateRoots(root, target);
    const listed = await inventory(source);
    if (listed.size !== files.size || [...files].some(([k, path]) => listed.get(k) !== path)) throw new Error('コピー元の一覧が変わりました。もう一度確認してください。');
    const existing = await inventory(destination);
    // Verify every image before writing any Markdown that might reference it.
    for (const item of checks.sort((a, b) => Number(asset(b.path)) - Number(asset(a.path)))) {
      const { path } = item;
      const bytes = await original(source, path);
      if (!bytes || await sha256(bytes) !== item.original) throw new Error(`コピー元の内容が変わりました。 ${path}`);
      const present = existing.get(key(path));
      if (!present) {
        if (item.existed) throw new Error(`確認時にあったファイルをコピー先で確認できません。 ${path}`);
        const missing = new Set<string>();
        const output = asset(path) ? bytes : prepareNote(bytes, path, root, files, missing);
        if (missing.size) throw new Error(`記事の参照先を確認できません。 ${path}`);
        await destination.writeChecked(path, output, 'absent');
      }
      const copied = await destination.read(present ?? path);
      if (!copied || (present && present.normalize('NFC') !== path.normalize('NFC')) || await sha256(copied) !== item.output) {
        throw new Error(`コピー先の内容を確認できません。 ${path}`);
      }
    }
    const verified = await inventory(destination);
    if (checks.length !== files.size || checks.some(item => verified.get(key(item.path))?.normalize('NFC') !== item.path.normalize('NFC'))) {
      throw new Error('コピー先の件数またはファイル名が一致しません。再読み込みして確認してください。');
    }
  };
  // Serialize with writes from other editor windows, only after confirmation.
  return { ...summary, execute: () => workspaceLock(source.coordinationKey, () => workspaceLock(destination.coordinationKey, copy)) };
}

export async function executeFolderCopy(plan: FolderCopyPlan): Promise<void> {
  await plan.execute();
}
