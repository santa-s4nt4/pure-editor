import { isTauri } from '@tauri-apps/api/core';
import { appConfigDir, appDataDir, join } from '@tauri-apps/api/path';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as fs from '@tauri-apps/plugin-fs';
import { extractTags, fromMarkdown, noteTitle, toMarkdown } from './transformer';
import { filenameTitle, namedNotePath, noteId, renameNoteLinks } from './note-filenames';
import { isPaperPath, type PaperNotebook } from './paper-notebook';
import { diskImagePaths } from './image-paths';
import { publicationDocument, withPublication, type Publication } from './publication';
import { workspaceLock } from './workspace';
import { normalizeMarkdownLayout } from './markdown-layout';

export interface Settings {
  folder: string;
  imagesFolder?: string;
  theme?: 'light' | 'dark' | 'auto';
  external?: { id: string; name: string; identity?: string };
  lastFiles?: Record<string, string>;
  lastFile: string;
  githubRepository?: string;
  githubBranch?: string;
}
export interface Note { path: string; title: string; tags: string[]; excerpt: string; updatedAt: number; publication?: Publication }
interface IndexEntry { updatedAt: number; sha256: string }
export interface Manifest { version: 1; files: Record<string, IndexEntry> }
export interface LocalFile { path: string; updatedAt: number; stamp?: string }
export interface LocalBackend {
  readonly coordinationKey?: string;
  metadataVersion?(): Promise<string | undefined>;
  read(path: string): Promise<Uint8Array | null>;
  readOriginal?(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  list(): Promise<LocalFile[]>;
}
export type StorageEvent = { type: 'files' };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const indexPath = '.pure-index.json';
const emptyManifest = (): Manifest => ({ version: 1, files: Object.create(null) });
export const native = isTauri();
export const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const mobile = ios || /Android/.test(navigator.userAgent);

export function safeRelativePath(path: string): string {
  if (!path || path.startsWith('/') || /[\\\u0000-\u001f:]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('不正なファイルパスです。');
  return path;
}
function indexable(path: string): boolean {
  return !path.split('/').some(p => p.startsWith('.') || p === '_pure') && (/\.md$/i.test(path) || /^assets\/[^/]+\.webp$/i.test(path));
}
const localMarkdownLink = (path: string) => /\.md$/i.test(path) && !/^(?:[a-z][\w+.-]*:|\/|#)/i.test(path);
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function parseManifest(bytes: Uint8Array): Manifest {
  return parseIndex(JSON.parse(decoder.decode(bytes)));
}
function parseIndex(value: Manifest): Manifest {
  if (value?.version !== 1 || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) throw new Error('記事索引の形式が不正です。');
  const result = emptyManifest();
  for (const [path, raw] of Object.entries(value.files)) {
    const entry = raw as IndexEntry & { deleted?: boolean };
    safeRelativePath(path);
    if (!indexable(path) || !entry || !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('記事索引に不正な項目があります。');
    if (entry.deleted !== undefined && typeof entry.deleted !== 'boolean') throw new Error('削除履歴が不正です。');
    // Older indexes may contain tombstones. They never authorize a deletion.
    if (!entry.deleted) result.files[path] = { updatedAt: entry.updatedAt, sha256: entry.sha256 };
  }
  return result;
}

class NativeBackend implements LocalBackend {
  get coordinationKey() { return `pure-notes:${this.root}`; }
  constructor(private root: string, private images: string) {}
  private full(path: string) {
    safeRelativePath(path);
    return path.startsWith('assets/') ? `${this.images.replace(/\/$/, '')}/${path.slice(7)}` : `${this.root.replace(/\/$/, '')}/${path}`;
  }
  async metadataVersion() {
    const path = this.full(indexPath);
    try {
      const info = await fs.stat(path);
      return info.mtime ? `${info.ino}/${info.size}/${info.mtime.getTime()}` : undefined;
    } catch (error) {
      if (await fs.exists(path)) throw error;
      return 'missing';
    }
  }
  async readOriginal(path: string) {
    const full = this.full(path);
    // A scan already found the file. Avoid a second native round trip for
    // every article and image, but never treat an unreadable file as deleted.
    try { return await fs.readFile(full); }
    catch (error) {
      if (await fs.exists(full)) throw error;
      return null;
    }
  }
  async read(path: string) {
    const bytes = await this.readOriginal(path);
    return bytes && path.endsWith('.md') ? encoder.encode(diskImagePaths(decoder.decode(bytes), path, this.root, this.images, false)) : bytes;
  }
  async write(path: string, bytes: Uint8Array) {
    const full = this.full(path);
    const parts = path.split('/');
    if (path.startsWith('assets/')) await fs.mkdir(this.images, { recursive: true });
    else if (parts.length > 1) await fs.mkdir(await join(this.root, ...parts.slice(0, -1)), { recursive: true });
    const temporary = `${full}.${crypto.randomUUID()}.tmp`;
    const output = path.endsWith('.md') ? encoder.encode(diskImagePaths(decoder.decode(bytes), path, this.root, this.images, true)) : bytes;
    await fs.writeFile(temporary, output);
    try { await fs.rename(temporary, full); }
    catch (error) { await fs.remove(temporary).catch(() => undefined); throw error; }
  }
  async remove(path: string) { const full = this.full(path); if (await fs.exists(full)) await fs.remove(full); }
  async filePaths(includeImages = true) {
    const paths: { path: string; full: string }[] = [];
    const walk = async (directory: string, relative: string) => {
      for (const entry of await fs.readDir(directory)) {
        if (entry.name.startsWith('.') || entry.name === '_pure' || entry.isSymlink) continue;
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        const full = `${directory.replace(/\/$/, '')}/${entry.name}`;
        if (entry.isDirectory && path !== 'assets' && full !== this.images) await walk(full, path);
        else if (entry.isFile && /\.md$/i.test(path)) paths.push({ path, full });
      }
    };
    await walk(this.root, '');
    if (!includeImages) return paths;
    for (const entry of await fs.readDir(this.images)) {
      if (entry.isFile && !entry.name.startsWith('.') && !entry.isSymlink && /\.webp$/i.test(entry.name)) {
        paths.push({ path: `assets/${entry.name}`, full: `${this.images.replace(/\/$/, '')}/${entry.name}` });
      }
    }
    return paths;
  }
  async list() {
    const paths = await this.filePaths();
    const result: LocalFile[] = [];
    for (let i = 0; i < paths.length; i += 32) {
      result.push(...await Promise.all(paths.slice(i, i + 32).map(async ({ path, full }) => {
        const info = await fs.stat(full);
        const updatedAt = info.mtime?.getTime();
        return { path, updatedAt: updatedAt ?? Date.now(), stamp: updatedAt === undefined ? undefined : `${updatedAt}/${info.size}/${info.ino}` };
      })));
    }
    return result;
  }
}

/** Web プレビューも再読み込みで失われない。実機では必ず Tauri FS を使う。 */
export class BrowserBackend implements LocalBackend {
  readonly coordinationKey = 'pure-notes:browser';
  private database: Promise<IDBDatabase>;
  constructor() {
    this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open('pure-notes', 2);
      request.onupgradeneeded = event => {
        const files = event.oldVersion === 0 ? request.result.createObjectStore('files', { keyPath: 'path' }) : request.transaction!.objectStore('files');
        files.createIndex('updatedAt', 'updatedAt');
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('旧版の pure を開いているタブを閉じて再読み込みしてください。'));
    });
  }
  private async transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', mode);
      const request = run(tx.objectStore('files'));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('保存が中断されました。'));
    });
  }
  async read(path: string) {
    safeRelativePath(path);
    const row = await this.transaction('readonly', store => store.get(path));
    return row ? new Uint8Array(row.bytes) : null;
  }
  async write(path: string, bytes: Uint8Array) {
    safeRelativePath(path);
    // Old rows have a numeric key. A nonce distinguishes two writes in one millisecond.
    await this.transaction('readwrite', store => store.put({ path, bytes, updatedAt: [Date.now(), crypto.randomUUID()] }));
  }
  async remove(path: string) { safeRelativePath(path); await this.transaction('readwrite', store => store.delete(path)); }
  async list() {
    const files: LocalFile[] = [];
    await this.transaction('readonly', store => {
      const request = store.index('updatedAt').openKeyCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const path = String(cursor.primaryKey);
        if (indexable(path)) {
          const key = cursor.key;
          files.push(Array.isArray(key) ? { path, updatedAt: Number(key[0]), stamp: String(key[1]) } : { path, updatedAt: Number(key), stamp: `v1/${key}` });
        }
        cursor.continue();
      };
      return request;
    });
    return files;
  }
}

// Read and write only supported fields. Legacy credentials must never escape
// the settings reader, including when another window only updates lastFile.
function cleanSettings(value: Partial<Settings> | null): Settings {
  const settings: Settings = {
    folder: typeof value?.folder === 'string' ? value.folder : '',
    imagesFolder: typeof value?.imagesFolder === 'string' ? value.imagesFolder : '',
    theme: value?.theme === 'dark' || value?.theme === 'light' ? value.theme : 'auto',
    lastFile: typeof value?.lastFile === 'string' ? value.lastFile : '',
  };
  if (typeof value?.githubRepository === 'string') settings.githubRepository = value.githubRepository;
  if (typeof value?.githubBranch === 'string') settings.githubBranch = value.githubBranch;
  if (value?.external && native && (!mobile || ios)) {
    const { id, name, identity } = value.external;
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name
      || (identity !== undefined && (typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity)))) {
      throw new Error('保存先の設定を読み取れませんでした。');
    }
    settings.external = { id, name, ...(identity ? { identity } : {}) };
  }
  if (value?.lastFiles && typeof value.lastFiles === 'object') {
    settings.lastFiles = Object.fromEntries(Object.entries(value.lastFiles).filter(([key, path]) =>
      /^(?:external|local):/.test(key) && typeof path === 'string'));
  }
  return settings;
}

function locationKey(settings: Settings) {
  if (settings.external) {
    const { id, identity } = settings.external;
    return 'external:' + id + (identity ? ':' + identity : '');
  }
  // iOS can change the absolute path of the app sandbox between launches.
  return 'local:' + (mobile ? 'device' : settings.folder);
}

export function switchLocation(settings: Settings, external?: Settings['external']): Settings {
  const lastFiles = { ...settings.lastFiles, [locationKey(settings)]: settings.lastFile };
  const next = { ...settings, external, lastFiles };
  return { ...next, lastFile: lastFiles[locationKey(next)] ?? '' };
}

export async function loadSettings(): Promise<Settings> {
  if (!native) {
    try { return cleanSettings(JSON.parse(localStorage.getItem('pure-settings') || '{}')); }
    catch { return cleanSettings(null); }
  }
  const path = await join(await appConfigDir(), 'settings.json');
  const raw = await fs.exists(path) ? await fs.readTextFile(path) : '{}';
  let data: Partial<Settings> | null;
  try { data = JSON.parse(raw); }
  catch { throw new Error('設定ファイルを読み取れませんでした。'); }
  const settings = cleanSettings(data);
  if (!settings.folder || mobile) settings.folder = await join(await appDataDir(), 'Documents', 'Notes');
  if (!settings.imagesFolder || mobile) settings.imagesFolder = await join(settings.folder, 'assets');
  return settings;
}

export function persistSettings(settings: Settings, expected?: Settings) {
  return workspaceLock('pure-settings', async () => {
    const saved = await loadSettings();
    if (expected && locationKey(saved) !== locationKey(expected)) throw new Error('別のウィンドウで保存先が変わりました。設定を開き直してください。');
    const lastFiles = { ...settings.lastFiles, ...saved.lastFiles, [locationKey(saved)]: saved.lastFile };
    // A flush can rename the active note while the preferences panel is open.
    const lastFile = expected ? lastFiles[locationKey(settings)] ?? '' : settings.lastFile;
    return writeSettings({ ...settings, lastFiles, lastFile });
  });
}
export function persistLastFile(path: string, expected?: Settings) {
  return workspaceLock('pure-settings', async () => {
    const settings = await loadSettings();
    if (expected && locationKey(expected) !== locationKey(settings)) return;
    if (settings.lastFile !== path || !settings.lastFiles) await writeSettings({ ...settings, lastFile: path });
  });
}
async function writeSettings(settings: Settings) {
  const clean = cleanSettings(settings);
  clean.lastFiles = { ...clean.lastFiles, [locationKey(clean)]: clean.lastFile };
  if (!native) {
    localStorage.setItem('pure-settings', JSON.stringify(clean));
    return clean;
  }
  const directory = await appConfigDir();
  await fs.mkdir(directory, { recursive: true });
  const path = await join(directory, 'settings.json');
  await fs.writeTextFile(path + '.tmp', JSON.stringify(clean, null, 2));
  await fs.rename(path + '.tmp', path);
  return clean;
}
export async function chooseFolder(kind: 'notes' | 'images' = 'notes'): Promise<string | null> {
  if (!native || mobile) return null;
  return openDialog({ directory: true, recursive: true, multiple: false, title: kind === 'images' ? 'pure — 画像の保存先' : 'pure — Markdown の保存先' });
}
export async function createBackend(settings: Settings): Promise<LocalBackend> {
  if (!native) return new BrowserBackend();
  await fs.mkdir(settings.folder, { recursive: true });
  const images = settings.imagesFolder || await join(settings.folder, 'assets');
  await fs.mkdir(images, { recursive: true });
  return new NativeBackend(settings.folder, images);
}

// Expose only the original file bytes for explicit export. Never initialize,
// index or create directories in a former iPhone workspace.
export async function legacyPhoneFiles(settings: Settings) {
  if (!native || !ios || !settings.external || !(await fs.exists(settings.folder))) return [];
  const images = settings.imagesFolder || await join(settings.folder, 'assets');
  const backend = new NativeBackend(settings.folder, images);
  const files = await backend.filePaths(await fs.exists(images));
  return files.map(({ path }) => ({ path, read: () => backend.readOriginal(path) }));
}

export async function relocateImages(previous: Settings, next: Settings) {
  if (!native || previous.external || next.external || previous.folder !== next.folder || previous.imagesFolder === next.imagesFolder) return;
  const source = await createBackend(previous);
  const target = await createBackend(next);
  const notes: { path: string; bytes: Uint8Array }[] = [];
  for (const file of await source.list()) {
    const bytes = await source.read(file.path);
    if (!bytes) continue;
    if (file.path.startsWith('assets/')) {
      const existing = await target.read(file.path);
      if (existing && await sha256(existing) !== await sha256(bytes)) throw new Error('移動先に同名の別の画像があります。');
      await target.write(file.path, bytes);
    } else notes.push({ path: file.path, bytes });
  }
  try { for (const note of notes) await target.write(note.path, note.bytes); }
  catch (error) { for (const note of notes) await source.write(note.path, note.bytes); throw error; }
}

/** 同じ保存先の書き込みをウィンドウ間で直列化する。 */
export class StorageManager {
  protected paper: PaperNotebook | undefined;
  setPaperNotebook(paper: PaperNotebook) { this.paper = paper; }
  private manifest = emptyManifest();
  private aliases: Record<string, string> = Object.create(null);
  // Build fallback indexes only when a link needs them. Keep them local to
  // one operation so renames from other windows cannot leave stale entries.
  private pathResolver() {
    const files = this.manifest.files, aliases = this.aliases;
    let aliasKeys: Map<string, string> | undefined;
    const names = new Map<string, string>();
    const ids = new Map<string, string | null>();
    return (path: string) => {
      if (files[path]) return path;
      if (!aliasKeys) {
        aliasKeys = new Map();
        for (const from of Object.keys(aliases)) {
          const key = from.normalize('NFC');
          if (!aliasKeys.has(key)) aliasKeys.set(key, from);
        }
        for (const name of Object.keys(files)) {
          const key = name.normalize('NFC');
          if (!names.has(key)) names.set(key, name);
          const id = noteId(name);
          // Old links can use the stable ID only if unique.
          if (id) ids.set(id, ids.has(id) ? null : name);
        }
      }
      const seen = new Set<string>();
      let key = path.normalize('NFC');
      while (!seen.has(key)) {
        const next = aliases[path] ?? aliases[aliasKeys.get(key) ?? ''];
        if (!next) break;
        seen.add(key);
        path = next;
        key = path.normalize('NFC');
      }
      return names.get(key) ?? ids.get(noteId(path) ?? '') ?? path;
    };
  }
  resolvePath(path: string): string { return this.pathResolver()(path); }
  get renamedPaths() { return { ...this.aliases }; }
  private indexed = false;
  private legacyIndex = false;
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(event: StorageEvent) => void>();
  private noteCache = new Map<string, { hash: string; note: Note; links: { label: string; path: string }[]; listed?: Note }>();
  private diskVersions = new Map<string, { stamp: string; hash: string }>();
  private metadataVersion?: string;
  private layoutHashes = new Map<string, string>();
  constructor(readonly backend: LocalBackend) {}
  get hasHistory() { return this.indexed || this.legacyIndex || Object.keys(this.manifest.files).length > 0; }
  onChange(listener: (event: StorageEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  protected emit(event: StorageEvent) { for (const listener of this.listeners) listener(event); }
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => workspaceLock(this.backend.coordinationKey, async () => {
      if (this.backend.coordinationKey) await this.readMetadata();
      return task();
    }));
    this.queue = next.catch(() => { this.metadataVersion = undefined; });
    return next;
  }
  private async persistIndex(manifest = this.manifest, aliases = this.aliases) {
    await this.backend.write(indexPath, encoder.encode(JSON.stringify({ ...manifest, aliases })));
    this.manifest = manifest;
    this.aliases = aliases;
    this.indexed = true;
  }
  private async readMetadata() {
    // The index is replaced atomically while holding the workspace lock.
    const version = await this.backend.metadataVersion?.();
    if (version !== undefined && this.metadataVersion === version) return;
    const current = await this.backend.read(indexPath);
    this.indexed = !!current;
    this.manifest = emptyManifest();
    this.aliases = Object.create(null);
    if (current) {
      const saved = JSON.parse(decoder.decode(current));
      this.manifest = parseIndex(saved);
      this.readAliases(saved.aliases);
    } else {
      // Only the device-local backend imports dates and rename hints. Original
      // management files stay untouched, even when an older index is unreadable.
      const [legacy, aliases] = await Promise.all(['_sync.json', '_note-renames.json'].map(file => this.backend.read(file).catch(() => null)));
      this.legacyIndex = !!legacy;
      if (legacy) {
        try { this.manifest = parseManifest(legacy); }
        catch { /* The scan below rebuilds metadata from actual files. */ }
      }
      if (aliases) {
        try { this.readAliases(JSON.parse(decoder.decode(aliases))); }
        catch { /* Do not block access to local documents on a malformed hint. */ }
      }
    }
    this.metadataVersion = version;
  }
  private readAliases(value: Record<string, unknown> | undefined) {
    for (const [from, to] of Object.entries(value ?? {})) {
      if (typeof to !== 'string' || !/\.md$/i.test(from) || !/\.md$/i.test(to) || !indexable(from) || !indexable(to)) continue;
      this.aliases[safeRelativePath(from)] = safeRelativePath(to);
    }
  }
  async reloadSharedState() { await this.exclusive(async () => { if (!this.backend.coordinationKey) await this.readMetadata(); }); }
  async initialize() {
    if (!this.backend.coordinationKey) await this.readMetadata();
    await this.refresh();
  }
  private cacheNote(path: string, bytes: Uint8Array, entry: IndexEntry) {
    const cached = this.noteCache.get(path);
    if (cached?.hash === entry.sha256) return;
    const document = publicationDocument(decoder.decode(bytes));
    const links: { label: string; path: string }[] = [];
    const text = fromMarkdown(document.body, (label, target) => {
      if (localMarkdownLink(target)) links.push({ label, path: target });
      return false;
    });
    const note = { publication: document.publication, path, title: noteTitle(text, filenameTitle(path)), tags: extractTags(text), excerpt: text.replace(/^#+\s+/gm, '').replace(/\n/g, ' ').slice(0, 100), updatedAt: entry.updatedAt };
    this.noteCache.set(path, { hash: entry.sha256, note, links });
    if (normalizeMarkdownLayout(document.body) === document.body) this.layoutHashes.set(path, entry.sha256);
  }
  private async scanFiles() {
    const files = await this.backend.list();
    const previous = this.manifest.files;
    const livePaths = new Map(Object.keys(previous).map(path => [path.normalize('NFC'), path]));
    const next = emptyManifest();
    let changed = false;
    for (let i = 0; i < files.length; i += 16) {
      const batch = await Promise.all(files.slice(i, i + 16).map(async file => {
        const path = livePaths.get(file.path.normalize('NFC')) ?? file.path;
        const seen = this.diskVersions.get(path);
        const old = previous[path];
        if (file.stamp && seen?.stamp === file.stamp && old && seen.hash === old.sha256
          && (!/\.md$/i.test(path) || this.noteCache.get(path)?.hash === old.sha256)) {
          return { path, file, entry: old };
        }
        const bytes = await this.backend.read(path);
        if (!bytes) return { path, file, bytes };
        const hash = await sha256(bytes);
        return { path, file, bytes, entry: old?.sha256 === hash ? old : { sha256: hash, updatedAt: file.updatedAt } };
      }));
      for (const { path, file, entry, bytes } of batch) {
        if (!entry) continue;
        next.files[path] = entry;
        if (entry !== previous[path]) changed = true;
        if (bytes && /\.md$/i.test(path)) this.cacheNote(path, bytes, entry);
        if (file.stamp) this.diskVersions.set(path, { stamp: file.stamp, hash: entry.sha256 });
      }
    }
    for (const path of Object.keys(previous)) {
      if (next.files[path]) continue;
      changed = true;
      this.diskVersions.delete(path); this.noteCache.delete(path); this.layoutHashes.delete(path);
    }
    if (changed || (!this.indexed && this.hasHistory)) {
      // A restored article at a previously renamed path owns its own draft.
      for (const path of Object.keys(next.files)) delete this.aliases[path];
      await this.persistIndex(next);
    }
    return changed;
  }
  async refresh(verify = false) {
    const changed = await this.exclusive(() => {
      if (verify) this.diskVersions.clear();
      return this.scanFiles();
    });
    if (changed) this.emit({ type: 'files' });
    return changed;
  }
  async listNotes(checkDisk = true): Promise<Note[]> {
    const { notes, changed } = await this.exclusive(async () => {
      // Notifications from a completed write already have an up-to-date manifest.
      // A freshly opened list also checks Finder/external edits and removals.
      const changed = checkDisk || Object.entries(this.manifest.files).some(([path, entry]) =>
        /\.md$/i.test(path) && this.noteCache.get(path)?.hash !== entry.sha256)
        ? await this.scanFiles() : false;
      const notes: Note[] = [];
      const resolve = this.pathResolver();
      for (const [path, entry] of Object.entries(this.manifest.files)) {
        const cached = this.noteCache.get(path);
        if (!cached) continue;
        if (cached.note.updatedAt !== entry.updatedAt) cached.note = { ...cached.note, updatedAt: entry.updatedAt };
        if (!cached.links.length) { notes.push(cached.note); continue; }
        const tags = new Set(cached.note.tags);
        for (const link of cached.links) {
          const title = this.noteCache.get(resolve(link.path))?.note.title;
          if (title?.normalize('NFC') === link.label.normalize('NFC')) tags.add(link.label);
        }
        const resolved = [...tags];
        if (!cached.listed || cached.listed.updatedAt !== entry.updatedAt || cached.listed.tags.length !== resolved.length
          || resolved.some((tag, i) => cached.listed!.tags[i] !== tag)) cached.listed = { ...cached.note, tags: resolved };
        notes.push(cached.listed);
      }
      return { notes, changed };
    });
    if (changed) this.emit({ type: 'files' });
    if (this.paper) notes.push(...await this.paper.listNotes());
    return notes.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path, 'ja'));
  }
  private async editorText(text: string) {
    const body = publicationDocument(text).body;
    const missing = new Set<string>();
    const titles = new Map<string, string>();
    const resolve = this.pathResolver();
    const convert = () => fromMarkdown(body, (label, target) => {
      if (!localMarkdownLink(target)) return false;
      const path = resolve(target);
      const entry = this.manifest.files[path];
      if (!entry) return false;
      if (titles.has(path)) return titles.get(path) === label.normalize('NFC');
      const cached = this.noteCache.get(path);
      if (cached?.hash !== entry.sha256) { missing.add(path); return false; }
      return cached.note.title.normalize('NFC') === label.normalize('NFC');
    });
    const result = convert();
    if (!missing.size) return result;
    // A different window may have added a link target since this window's scan.
    for (const path of missing) {
      const bytes = await this.backend.read(path);
      if (bytes) {
        this.cacheNote(path, bytes, { ...this.manifest.files[path], sha256: await sha256(bytes) });
        titles.set(path, this.noteCache.get(path)!.note.title.normalize('NFC'));
      }
    }
    return convert();
  }
  async readNote(path: string) {
    if (isPaperPath(path)) return this.paper?.readNote(path) ?? null;
    let stale = false;
    const text = await this.exclusive(async () => {
      path = this.resolvePath(path);
      const entry = this.manifest.files[path];
      const bytes = await this.backend.read(safeRelativePath(path));
      stale = bytes ? await sha256(bytes) !== entry?.sha256 : !!entry;
      if (stale) this.diskVersions.delete(path);
      return bytes ? this.editorText(decoder.decode(bytes)) : null;
    });
    if (stale) await this.refresh();
    return text;
  }
  async deleteNote(path: string): Promise<string> {
    if (isPaperPath(path)) throw new Error('Paper 文書の削除は Dropbox 側で行ってください。');
    path = this.resolvePath(path);
    safeRelativePath(path);
    if (!path.endsWith('.md')) throw new Error('記事を選択してください。');
    const backup = `.trash/${Date.now()}-${crypto.randomUUID()}/${path}`;
    await this.exclusive(async () => {
      path = this.resolvePath(path);
      const bytes = await this.backend.read(path);
      if (!bytes) return;
      await this.backend.write(backup, bytes);
      await this.backend.remove(path);
      delete this.manifest.files[path];
      this.noteCache.delete(path); this.diskVersions.delete(path); this.layoutHashes.delete(path);
      await this.persistIndex();
    });
    this.emit({ type: 'files' }); return backup;
  }
  async restoreNote(path: string, backup: string) {
    await this.exclusive(async () => {
      const bytes = await this.backend.read(backup);
      if (!bytes) throw new Error('復元する記事が見つかりません。');
      const target = this.resolvePath(path);
      if (await this.backend.read(target)) throw new Error('同名の記事があるため復元できません。');
      const document = publicationDocument(decoder.decode(bytes));
      const publication = document.publication ? { ...document.publication, visibility: 'private' as const, parent: document.publication.revision, revision: crypto.randomUUID() } : undefined;
      await this.writeNoteBytes(target, encoder.encode(withPublication(normalizeMarkdownLayout(document.body), publication)));
    });
    this.emit({ type: 'files' });
  }
  async setPublication(path: string, publication: Publication) {
    if (isPaperPath(path)) throw new Error('Paper 文書は公開できません。Markdown の記事を選択してください。');
    path = this.resolvePath(path);
    await this.exclusive(async () => {
      path = this.resolvePath(path);
      const bytes = await this.backend.read(path);
      if (!bytes) throw new Error('記事が見つかりません。');
      await this.writeIndexed(path, encoder.encode(withPublication(publicationDocument(decoder.decode(bytes)).body, publication)));
      await this.persistIndex();
    });
    this.emit({ type: 'files' });
  }
  async saveNote(path: string, text: string, expectedText?: string) {
    if (isPaperPath(path)) { if (!this.paper) throw new Error('Paper の保存先がありません。'); await this.paper.saveNote(path, text, expectedText); return; }
    path = this.resolvePath(path);
    safeRelativePath(path);
    await this.saveBytes(path, encoder.encode(toMarkdown(text)), expectedText, true);
  }
  async createNote(name: string): Promise<string> {
    let path = namedNotePath(name, crypto.randomUUID().replace(/-/g, ''));
    await this.exclusive(async () => {
      while (await this.backend.read(path)) path = namedNotePath(name, crypto.randomUUID().replace(/-/g, ''));
      await this.writeIndexed(path, encoder.encode(''));
      await this.persistIndex();
    });
    this.emit({ type: 'files' });
    return path;
  }
  /** Explicit device-local migration. External folders retain their file names. */
  async migrateNoteNames() {
    const moves = new Map<string, string>();
    await this.exclusive(async () => {
      for (const path of Object.keys(this.manifest.files)) {
        if (!/\.md$/i.test(path) || noteId(path)) continue;
        const bytes = await this.backend.read(path);
        if (!bytes) continue;
        // Deriving legacy IDs from their old paths gives both devices the same identity.
        const id = (await sha256(encoder.encode(`pure-note:${path}`))).slice(0, 32);
        moves.set(path, namedNotePath(noteTitle(fromMarkdown(publicationDocument(decoder.decode(bytes)).body), filenameTitle(path)), id, path));
      }
      await this.renameNotes(moves);
    });
    if (moves.size) this.emit({ type: 'files' });
    return moves.size;
  }
  async saveNamedNote(path: string, text: string, expectedText?: string): Promise<string> {
    if (isPaperPath(path)) { await this.saveNote(path, text, expectedText); return path; }
    let savedPath = path;
    await this.exclusive(async () => {
      path = this.resolvePath(path);
      safeRelativePath(path);
      const title = noteTitle(text, filenameTitle(path));
      const bytes = encoder.encode(toMarkdown(text));
      await this.writeNoteBytes(path, bytes, expectedText, true);
      const id = noteId(path) ?? (await sha256(encoder.encode(`pure-note:${path}`))).slice(0, 32);
      const next = namedNotePath(title, id, path);
      // APFS may address differently cased names as the same file.
      savedPath = path.normalize('NFC').toLocaleLowerCase() === next.normalize('NFC').toLocaleLowerCase() ? path : next;
      if (path !== savedPath) await this.renameNotes(new Map([[path, savedPath]]));
    });
    this.emit({ type: 'files' });
    return savedPath;
  }
  /** Normalize existing files once per content version. Keep original bytes,
   * filenames, publication intent and edit dates; never touch deleted notes. */
  async migrateMarkdownLayout(): Promise<number> {
    let count = 0;
    await this.exclusive(async () => {
      const changes: { path: string; before: Uint8Array; bytes: Uint8Array; entry: IndexEntry }[] = [];
      for (const [path, entry] of Object.entries(this.manifest.files)) {
        if (!/\.md$/i.test(path) || this.layoutHashes.get(path) === entry.sha256) continue;
        const before = await this.backend.read(path);
        if (!before) continue;
        const document = publicationDocument(decoder.decode(before));
        const body = normalizeMarkdownLayout(document.body);
        if (body === document.body) { this.layoutHashes.set(path, entry.sha256); continue; }
        changes.push({ path, before, bytes: encoder.encode(withPublication(body, document.publication)), entry });
      }
      if (!changes.length) return;
      const backup = `.trash/markdown-layout-${crypto.randomUUID()}`;
      // Complete all backups before replacing the first original.
      for (const item of changes) await this.backend.write(`${backup}/${item.path}`, item.before);
      try {
        for (const item of changes) await this.writeIndexed(item.path, item.bytes, { ...item.entry, sha256: await sha256(item.bytes) });
        await this.persistIndex();
      } catch (error) {
        for (const item of changes) { await this.backend.write(item.path, item.before); this.manifest.files[item.path] = item.entry; }
        await this.persistIndex();
        throw error;
      }
      for (const item of changes) this.layoutHashes.set(item.path, this.manifest.files[item.path].sha256);
      count = changes.length;
    });
    if (count) this.emit({ type: 'files' });
    return count;
  }
  private async renameNotes(moves: ReadonlyMap<string, string>) {
    if (!moves.size) return;
    const writes: { from: string; to: string; before: Uint8Array; bytes: Uint8Array; entry: IndexEntry }[] = [];
    for (const [from, entry] of Object.entries(this.manifest.files)) {
      if (!/\.md$/i.test(from)) continue;
      const before = await this.backend.read(from);
      if (!before) continue;
      const text = decoder.decode(before);
      const rewritten = renameNoteLinks(text, from, moves);
      const to = moves.get(from) ?? from;
      if (from === to && rewritten === text) continue;
      const bytes = encoder.encode(rewritten);
      const existing = from === to ? null : await this.backend.read(to);
      if (existing && await sha256(existing) !== await sha256(bytes)) throw new Error(`移行先に異なる記事があります: ${to}`);
      writes.push({ from, to, before, bytes, entry });
    }
    const backup = `.trash/renamed-${crypto.randomUUID()}`;
    // Preserve originals and finish every destination before removing any source.
    for (const item of writes) await this.backend.write(`${backup}/${item.from}`, item.before);
    for (const item of writes) await this.backend.write(item.to, item.bytes);
    const resolve = this.pathResolver();
    const aliases = Object.assign(Object.create(null), this.aliases);
    const manifest = emptyManifest();
    Object.assign(manifest.files, this.manifest.files);
    for (const alias of Object.keys(this.aliases)) {
      const next = moves.get(resolve(alias));
      if (next) aliases[alias] = next;
    }
    for (const [from, to] of moves) {
      aliases[from] = to; delete aliases[to];
    }
    for (const item of writes) {
      manifest.files[item.to] = { ...item.entry, sha256: await sha256(item.bytes) };
      if (item.from !== item.to) delete manifest.files[item.from];
    }
    await this.persistIndex(manifest, aliases);
    for (const item of writes) {
      if (item.from !== item.to) { await this.backend.remove(item.from); this.noteCache.delete(item.from); }
      this.cacheNote(item.to, item.bytes, this.manifest.files[item.to]);
    }
  }
  private async writeIndexed(path: string, bytes: Uint8Array, entry?: IndexEntry) {
    await this.backend.write(path, bytes);
    this.manifest.files[path] = entry ?? { sha256: await sha256(bytes), updatedAt: Date.now() };
    if (/\.md$/i.test(path)) this.cacheNote(path, bytes, this.manifest.files[path]);
  }
  private async saveBytes(path: string, bytes: Uint8Array, expectedText?: string, preservePublication = false) {
    await this.exclusive(() => this.writeNoteBytes(this.resolvePath(path), bytes, expectedText, preservePublication));
    this.emit({ type: 'files' });
  }
  private async writeNoteBytes(path: string, bytes: Uint8Array, expectedText?: string, preservePublication = false) {
    const existing = await this.backend.read(path);
    if (expectedText !== undefined && !existing) throw new Error('この記事は別のウィンドウで削除されています。入力内容は一時保存に残っています。');
    if (preservePublication) {
      const publication = existing ? publicationDocument(decoder.decode(existing)).publication : undefined;
      bytes = encoder.encode(withPublication(decoder.decode(bytes), publication));
    }
    const hash = await sha256(bytes);
    const sameBody = existing && await sha256(existing) === hash;
    if (sameBody && this.manifest.files[path]?.sha256 === hash) return;
    if (existing && !sameBody && expectedText !== undefined && toMarkdown(await this.editorText(decoder.decode(existing))) !== toMarkdown(expectedText)) {
      await this.keepConflict(path, existing);
    }
    await this.writeIndexed(path, bytes, { sha256: hash, updatedAt: Date.now() });
    await this.persistIndex();
  }
  async saveImage(bytes: Uint8Array): Promise<string> {
    const hash = await sha256(bytes);
    const path = `assets/img_${Date.now()}_${hash.slice(0, 10)}.webp`;
    await this.saveBytes(path, bytes);
    return path;
  }
  previewNote(path: string) { return this.readNote(path); }
  private readonly imageListeners = new Set<(changed?: ReadonlySet<string>) => void>();
  onImageRefresh(listener: (changed?: ReadonlySet<string>) => void) {
    this.imageListeners.add(listener);
    return () => { this.imageListeners.delete(listener); };
  }
  // No paths means explicitly revalidate every mounted image, including
  // providers that preserve the timestamp and size across a replacement.
  refreshImages(changed?: ReadonlySet<string>) {
    for (const listener of this.imageListeners) listener(changed);
  }
  async imageUrl(path: string, _reload = false): Promise<string> {
    if (!/^assets\/[^/]+\.webp$/i.test(safeRelativePath(path))) throw new Error('画像パスが不正です。');
    const bytes = await this.backend.read(path);
    if (!bytes) throw new Error('画像が見つかりません。');
    return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/webp' }));
  }
  private async keepConflict(path: string, bytes: Uint8Array) {
    const extension = /\.md$/i.test(path) ? '.md' : '.webp';
    const conflict = `${path.slice(0, -extension.length)} (conflict ${Date.now()}-${crypto.randomUUID().slice(0, 6)})${extension}`;
    await this.writeIndexed(conflict, extension === '.md' ? encoder.encode(publicationDocument(decoder.decode(bytes)).body) : bytes);
  }
}
