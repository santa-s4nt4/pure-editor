import { isTauri, invoke } from '@tauri-apps/api/core';
import { appConfigDir, appDataDir, join } from '@tauri-apps/api/path';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import * as fs from '@tauri-apps/plugin-fs';
import { fetch as nativeFetch } from '@tauri-apps/plugin-http';
import { AwsClient } from 'aws4fetch';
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
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  syncEnabled: boolean;
  lastFile: string;
  githubRepository?: string;
  githubBranch?: string;
}
export interface Note { path: string; title: string; tags: string[]; excerpt: string; updatedAt: number; publication?: Publication }
export interface SyncEntry { updatedAt: number; sha256: string; deleted?: boolean }
export interface Manifest { version: 1; files: Record<string, SyncEntry> }
interface LocalFile { path: string; updatedAt: number; stamp?: string }
export interface LocalBackend {
  readonly coordinationKey?: string;
  metadataVersion?(): Promise<string | undefined>;
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  list(): Promise<LocalFile[]>;
}
export interface RemoteBackend {
  get(path: string): Promise<{ bytes: Uint8Array; etag: string } | null>;
  put(path: string, bytes: Uint8Array, condition?: string | null): Promise<void>;
}
export type StorageEvent = { type: 'files' } | { type: 'sync'; state: 'idle' | 'syncing' | 'offline' | 'error'; message?: string };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const defaults: Settings = { folder: '', imagesFolder: '', theme: 'auto', endpoint: '', bucket: '', accessKeyId: '', secretAccessKey: '', syncEnabled: false, lastFile: '' };
const metadataPaths = ['_sync.json', '_sync-state.json', '_note-renames.json'];
const fingerprint = (entry: SyncEntry | undefined) => entry ? `${entry.deleted ? 'deleted:' : ''}${entry.sha256}` : '';
const emptyManifest = (): Manifest => ({ version: 1, files: Object.create(null) });
export const native = isTauri();
export const mobile = /iPhone|iPad|iPod|Android/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function safeRelativePath(path: string): string {
  if (!path || path.startsWith('/') || /[\\\u0000-\u001f:]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('不正なファイルパスです。');
  return path;
}
function syncable(path: string): boolean {
  return !path.split('/').some(p => p.startsWith('.')) && (/\.md$/i.test(path) || /^assets\/[^/]+\.webp$/i.test(path));
}
const localMarkdownLink = (path: string) => /\.md$/i.test(path) && !/^(?:[a-z][\w+.-]*:|\/|#)/i.test(path);
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function parseManifest(bytes: Uint8Array): Manifest {
  const value = JSON.parse(decoder.decode(bytes));
  if (value?.version !== 1 || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) throw new Error('同期インデックスの形式が不正です。');
  const result = emptyManifest();
  for (const [path, raw] of Object.entries(value.files)) {
    const entry = raw as SyncEntry;
    safeRelativePath(path);
    if (!syncable(path) || !entry || !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('同期インデックスに不正な項目があります。');
    if (entry.deleted !== undefined && typeof entry.deleted !== 'boolean') throw new Error('削除履歴が不正です。');
    result.files[path] = { updatedAt: entry.updatedAt, sha256: entry.sha256, ...(entry.deleted ? { deleted: true } : {}) };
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
    const stamps = await Promise.all(metadataPaths.map(async name => {
      const path = this.full(name);
      try {
        const info = await fs.stat(path);
        return info.mtime ? `${info.ino}/${info.size}/${info.mtime.getTime()}` : undefined;
      } catch (error) {
        if (await fs.exists(path)) throw error;
        return 'missing';
      }
    }));
    return stamps.includes(undefined) ? undefined : stamps.join('|');
  }
  async read(path: string) {
    const full = this.full(path);
    // A scan already found the file. Avoid a second native round trip for
    // every article and image, but never treat an unreadable file as deleted.
    let bytes: Uint8Array;
    try { bytes = await fs.readFile(full); }
    catch (error) {
      if (await fs.exists(full)) throw error;
      return null;
    }
    return path.endsWith('.md') ? encoder.encode(diskImagePaths(decoder.decode(bytes), path, this.root, this.images, false)) : bytes;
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
  async list() {
    const paths: { path: string; full: string }[] = [];
    const walk = async (directory: string, relative: string) => {
      for (const entry of await fs.readDir(directory)) {
        if (entry.name.startsWith('.') || entry.isSymlink) continue;
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        const full = `${directory.replace(/\/$/, '')}/${entry.name}`;
        if (entry.isDirectory && path !== 'assets' && full !== this.images) await walk(full, path);
        else if (entry.isFile && /\.md$/i.test(path)) paths.push({ path, full });
      }
    };
    await walk(this.root, '');
    for (const entry of await fs.readDir(this.images)) {
      if (entry.isFile && !entry.isSymlink && /\.webp$/i.test(entry.name)) {
        paths.push({ path: `assets/${entry.name}`, full: `${this.images.replace(/\/$/, '')}/${entry.name}` });
      }
    }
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
        if (syncable(path)) {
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

export function validateR2(settings: Settings) {
  const url = new URL(settings.endpoint);
  if (url.protocol !== 'https:' || !/^(?:[a-z0-9-]+\.)*r2\.cloudflarestorage\.com$/.test(url.hostname) || url.port || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error('R2 の S3 API エンドポイントを入力してください。');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(settings.bucket) || !settings.accessKeyId.trim() || !settings.secretAccessKey.trim()) throw new Error('バケット名とアクセスキーを入力してください。');
}

export class R2Backend implements RemoteBackend {
  private client: AwsClient;
  constructor(private settings: Settings) {
    validateR2(settings);
    this.client = new AwsClient({ accessKeyId: settings.accessKeyId.trim(), secretAccessKey: settings.secretAccessKey.trim(), service: 's3', region: 'auto' });
  }
  private async request(path: string, method: string, bytes?: Uint8Array, condition?: string | null) {
    safeRelativePath(path);
    const url = `${this.settings.endpoint.replace(/\/$/, '')}/${this.settings.bucket}/${path.split('/').map(encodeURIComponent).join('/')}`;
    const headers = new Headers();
    if (bytes) headers.set('Content-Type', path.endsWith('.webp') ? 'image/webp' : path.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'application/json');
    if (condition === null) headers.set('If-None-Match', '*');
    else if (condition) headers.set('If-Match', condition);
    const body = bytes ? new Uint8Array(bytes) : undefined;
    const signed = await this.client.sign(url, { method, headers, body });
    return nativeFetch(signed.url, { method, headers: signed.headers, body, connectTimeout: 15_000, signal: AbortSignal.timeout(45_000) });
  }
  async get(path: string) {
    const response = await this.request(path, 'GET');
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`R2 の取得に失敗しました（${response.status}）。`);
    const etag = response.headers.get('etag');
    if (!etag) throw new Error('R2 が ETag を返しませんでした。');
    return { bytes: new Uint8Array(await response.arrayBuffer()), etag };
  }
  async put(path: string, bytes: Uint8Array, condition?: string | null) {
    const response = await this.request(path, 'PUT', bytes, condition);
    if (response.status === 412 || response.status === 409) throw new SyncConflict();
    if (!response.ok) throw new Error(`R2 の保存に失敗しました（${response.status}）。`);
  }
}
export class SyncConflict extends Error { constructor() { super('ほかの端末の変更を確認しています。'); } }

async function readStoredSettings(): Promise<Settings> {
  if (!native) {
    try { return { ...defaults, ...JSON.parse(localStorage.getItem('pure-settings') || '{}'), syncEnabled: false }; }
    catch { return { ...defaults }; }
  }
  const configDir = await appConfigDir();
  await fs.mkdir(configDir, { recursive: true });
  const path = await join(configDir, 'settings.json');
  return { ...defaults, ...(await fs.exists(path) ? JSON.parse(await fs.readTextFile(path)) : {}) };
}
export async function loadSettings(): Promise<Settings> {
  const settings = await readStoredSettings();
  if (!native) return settings;
  settings.secretAccessKey = await invoke<string>('read_secret');
  if (!settings.folder || mobile) settings.folder = await join(await appDataDir(), 'Documents', 'Notes');
  if (!settings.imagesFolder || mobile) settings.imagesFolder = await join(settings.folder, 'assets');
  return settings;
}
export function persistSettings(settings: Settings) {
  return workspaceLock('pure-settings', async () => {
    if (native) await invoke('write_secret', { secret: settings.secretAccessKey });
    await writeSettings(settings);
  });
}
export function persistLastFile(path: string) {
  return workspaceLock('pure-settings', async () => {
    const settings = await readStoredSettings();
    if (settings.lastFile !== path) await writeSettings({ ...settings, lastFile: path });
  });
}
async function writeSettings(settings: Settings) {
  if (!native) {
    localStorage.setItem('pure-settings', JSON.stringify({ ...settings, secretAccessKey: '', syncEnabled: false }));
    return;
  }
  const directory = await appConfigDir();
  const path = await join(directory, 'settings.json');
  await fs.writeTextFile(`${path}.tmp`, JSON.stringify({ ...settings, secretAccessKey: '' }, null, 2));
  await fs.rename(`${path}.tmp`, path);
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

export async function relocateImages(previous: Settings, next: Settings) {
  if (!native || previous.folder !== next.folder || previous.imagesFolder === next.imagesFolder) return;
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

/** ローカル書込みは直列化。ネットワークの待機中も入力・保存を止めない。 */
export class StorageManager {
  private paper: PaperNotebook | undefined;
  setPaperNotebook(paper: PaperNotebook) { this.paper = paper; }
  private manifest = emptyManifest();
  private aliases: Record<string, string> = Object.create(null);
  // Build fallback indexes only when a link needs them. Keep them local to
  // one operation so another window or an R2 rename can't leave stale entries.
  private pathResolver() {
    const files = this.manifest.files, aliases = this.aliases;
    let aliasKeys: Map<string, string> | undefined;
    const names = new Map<string, string>();
    const ids = new Map<string, string | null>();
    return (path: string) => {
      if (files[path] && !files[path].deleted && !aliases[path]) return path;
      if (!aliasKeys) {
        aliasKeys = new Map();
        for (const from of Object.keys(aliases)) {
          const key = from.normalize('NFC');
          if (!aliasKeys.has(key)) aliasKeys.set(key, from);
        }
        for (const name of Object.keys(files)) {
          if (files[name].deleted) continue;
          const key = name.normalize('NFC');
          if (!names.has(key)) names.set(key, name);
          const id = noteId(name);
          // Old links received over R2 can use the stable ID only if unique.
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
  private bases: Record<string, string> = Object.create(null);
  private queue: Promise<unknown> = Promise.resolve();
  private running: Promise<boolean> | null = null;
  private syncAgain = false;
  private listeners = new Set<(event: StorageEvent) => void>();
  private noteCache = new Map<string, { hash: string; note: Note; links: { label: string; path: string }[]; listed?: Note }>();
  private diskVersions = new Map<string, { stamp: string; hash: string }>();
  private metadataVersion?: string;
  private layoutHashes = new Map<string, string>();
  constructor(readonly backend: LocalBackend, private remote: RemoteBackend | null = null) {}
  get hasHistory() { return Object.keys(this.manifest.files).length > 0; }
  onChange(listener: (event: StorageEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: StorageEvent) { for (const listener of this.listeners) listener(event); }
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => workspaceLock(this.backend.coordinationKey, async () => {
      if (this.backend.coordinationKey) await this.readMetadata();
      return task();
    }));
    this.queue = next.catch(() => { this.metadataVersion = undefined; });
    return next;
  }
  private async persistIndex() {
    await this.backend.write('_sync.json', encoder.encode(JSON.stringify(this.manifest, null, 2)));
    await this.backend.write('_sync-state.json', encoder.encode(JSON.stringify(this.bases)));
  }
  private async readMetadata() {
    // Native writes replace metadata files atomically. Another window's write
    // changes their identities even when the clock hasn't advanced.
    const version = await this.backend.metadataVersion?.();
    if (version !== undefined && this.metadataVersion === version) return;
    const [existing, state, aliases] = await Promise.all(metadataPaths.map(path => this.backend.read(path)));
    this.manifest = existing ? parseManifest(existing) : emptyManifest();
    this.bases = Object.create(null);
    this.aliases = Object.create(null);
    if (state) {
      const parsed = JSON.parse(decoder.decode(state));
      for (const [path, hash] of Object.entries(parsed)) if (typeof hash === 'string' && /^(?:deleted:)?[a-f0-9]{64}$/.test(hash)) this.bases[safeRelativePath(path)] = hash;
    }
    if (aliases) for (const [from, to] of Object.entries(JSON.parse(decoder.decode(aliases)))) {
      if (typeof to === 'string') this.aliases[safeRelativePath(from)] = safeRelativePath(to);
    }
    this.metadataVersion = version;
  }
  async reloadSharedState() { await this.exclusive(async () => { if (!this.backend.coordinationKey) await this.readMetadata(); }); }
  async initialize() {
    if (!this.backend.coordinationKey) await this.readMetadata();
    await this.refresh();
  }
  private cacheNote(path: string, bytes: Uint8Array, entry: SyncEntry) {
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
    const livePaths = new Map(Object.keys(previous).filter(path => !previous[path].deleted).map(path => [path.normalize('NFC'), path]));
    const next = emptyManifest();
    let changed = false;
    for (let i = 0; i < files.length; i += 16) {
      const batch = await Promise.all(files.slice(i, i + 16).map(async file => {
        const path = livePaths.get(file.path.normalize('NFC')) ?? file.path;
        const seen = this.diskVersions.get(path);
        const old = previous[path];
        if (file.stamp && seen?.stamp === file.stamp && old && !old.deleted && seen.hash === old.sha256
          && (!/\.md$/i.test(path) || this.noteCache.get(path)?.hash === old.sha256)) {
          return { path, file, entry: old };
        }
        const bytes = await this.backend.read(path);
        if (!bytes || old?.deleted) return { path, file, bytes };
        const hash = await sha256(bytes);
        return { path, file, bytes, entry: old?.sha256 === hash ? old : { sha256: hash, updatedAt: file.updatedAt } };
      }));
      for (const { path, file, entry, bytes } of batch) {
        if (!entry) {
          if (bytes && previous[path]?.deleted) {
            await this.backend.write(`.trash/deleted-${crypto.randomUUID()}/${path}`, bytes);
            await this.backend.remove(path);
          }
          continue;
        }
        next.files[path] = entry;
        if (entry !== previous[path]) changed = true;
        if (bytes && /\.md$/i.test(path)) this.cacheNote(path, bytes, entry);
        if (file.stamp) this.diskVersions.set(path, { stamp: file.stamp, hash: entry.sha256 });
      }
    }
    for (const [path, entry] of Object.entries(previous)) {
      if (next.files[path]) continue;
      if (!entry.deleted) changed = true;
      next.files[path] = entry.deleted ? entry : { ...entry, updatedAt: Date.now(), deleted: true };
      this.diskVersions.delete(path); this.noteCache.delete(path); this.layoutHashes.delete(path);
    }
    if (changed) {
      this.manifest = next;
      try { await this.persistIndex(); }
      catch (error) { this.manifest.files = previous; throw error; }
    }
    return changed;
  }
  async refresh() {
    const changed = await this.exclusive(() => this.scanFiles());
    if (changed) {
      if (this.running) this.syncAgain = true;
      this.emit({ type: 'files' });
    }
    return changed;
  }
  async listNotes(checkDisk = true): Promise<Note[]> {
    const { notes, changed } = await this.exclusive(async () => {
      // Notifications from a completed write already have an up-to-date manifest.
      // A freshly opened list also checks Finder/external edits and removals.
      const changed = checkDisk || Object.entries(this.manifest.files).some(([path, entry]) =>
        /\.md$/i.test(path) && !entry.deleted && this.noteCache.get(path)?.hash !== entry.sha256)
        ? await this.scanFiles() : false;
      const notes: Note[] = [];
      const resolve = this.pathResolver();
      for (const [path, entry] of Object.entries(this.manifest.files)) {
        const cached = this.noteCache.get(path);
        if (entry.deleted || !cached) continue;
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
    if (changed) { this.emit({ type: 'files' }); void this.sync(true); }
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
      if (!entry || entry.deleted) return false;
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
      if (entry?.deleted) return null;
      const bytes = await this.backend.read(safeRelativePath(path));
      stale = bytes ? await sha256(bytes) !== entry?.sha256 : !!entry;
      if (stale) this.diskVersions.delete(path);
      return bytes ? this.editorText(decoder.decode(bytes)) : null;
    });
    if (stale) { await this.refresh(); void this.sync(true); }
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
      this.manifest.files[path] = { sha256: await sha256(bytes), updatedAt: Date.now(), deleted: true };
      await this.persistIndex();
    });
    this.emit({ type: 'files' }); void this.sync(true); return backup;
  }
  async restoreNote(path: string, backup: string) {
    const bytes = await this.backend.read(backup);
    if (!bytes) throw new Error('復元する記事が見つかりません。');
    if (await this.backend.read(this.resolvePath(path))) throw new Error('同名の記事があるため復元できません。');
    const document = publicationDocument(decoder.decode(bytes));
    const publication = document.publication ? { ...document.publication, visibility: 'private' as const, parent: document.publication.revision, revision: crypto.randomUUID() } : undefined;
    await this.saveBytes(path, encoder.encode(withPublication(normalizeMarkdownLayout(document.body), publication)));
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
    this.emit({ type: 'files' }); void this.sync(true);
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
    void this.sync(true);
    return path;
  }
  /** Called before opening the first article, after the initial remote pull. */
  async migrateNoteNames() {
    const moves = new Map<string, string>();
    await this.exclusive(async () => {
      for (const [path, entry] of Object.entries(this.manifest.files)) {
        if (!/\.md$/i.test(path) || entry.deleted || noteId(path)) continue;
        const bytes = await this.backend.read(path);
        if (!bytes) continue;
        // Deriving legacy IDs from their old paths gives both devices the same identity.
        const id = (await sha256(encoder.encode(`pure-note:${path}`))).slice(0, 32);
        moves.set(path, namedNotePath(noteTitle(fromMarkdown(publicationDocument(decoder.decode(bytes)).body), filenameTitle(path)), id, path));
      }
      await this.renameNotes(moves);
    });
    if (moves.size) { this.emit({ type: 'files' }); void this.sync(true); }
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
    this.emit({ type: 'files' }); void this.sync(true);
    return savedPath;
  }
  /** Normalize existing files once per content version. Keep original bytes,
   * filenames, publication intent and edit dates; never touch deleted notes. */
  async migrateMarkdownLayout(): Promise<number> {
    let count = 0;
    await this.exclusive(async () => {
      const changes: { path: string; before: Uint8Array; bytes: Uint8Array; entry: SyncEntry }[] = [];
      for (const [path, entry] of Object.entries(this.manifest.files)) {
        if (!/\.md$/i.test(path) || entry.deleted || this.layoutHashes.get(path) === entry.sha256) continue;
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
    if (count) { this.emit({ type: 'files' }); void this.sync(true); }
    return count;
  }
  private async renameNotes(moves: ReadonlyMap<string, string>) {
    if (!moves.size) return;
    const writes: { from: string; to: string; before: Uint8Array; bytes: Uint8Array; entry: SyncEntry }[] = [];
    for (const [from, entry] of Object.entries(this.manifest.files)) {
      if (!/\.md$/i.test(from) || entry.deleted) continue;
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
    for (const alias of Object.keys(this.aliases)) {
      const next = moves.get(resolve(alias));
      if (next) this.aliases[alias] = next;
    }
    for (const [from, to] of moves) {
      this.aliases[from] = to; delete this.aliases[to];
    }
    await this.backend.write('_note-renames.json', encoder.encode(JSON.stringify(this.aliases)));
    for (const item of writes) {
      this.manifest.files[item.to] = { ...item.entry, sha256: await sha256(item.bytes) };
      if (item.from !== item.to) this.manifest.files[item.from] = { ...item.entry, updatedAt: Date.now(), deleted: true };
    }
    await this.persistIndex();
    for (const item of writes) {
      if (item.from !== item.to) { await this.backend.remove(item.from); this.noteCache.delete(item.from); }
      this.cacheNote(item.to, item.bytes, this.manifest.files[item.to]);
    }
  }
  private async writeIndexed(path: string, bytes: Uint8Array, entry?: SyncEntry) {
    await this.backend.write(path, bytes);
    this.manifest.files[path] = entry ?? { sha256: await sha256(bytes), updatedAt: Date.now() };
    if (/\.md$/i.test(path)) this.cacheNote(path, bytes, this.manifest.files[path]);
  }
  private async saveBytes(path: string, bytes: Uint8Array, expectedText?: string, preservePublication = false) {
    await this.exclusive(() => this.writeNoteBytes(this.resolvePath(path), bytes, expectedText, preservePublication));
    this.emit({ type: 'files' });
    void this.sync(true);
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
    if (sameBody && this.manifest.files[path]?.sha256 === hash && !this.manifest.files[path].deleted) return;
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
  async imageUrl(path: string): Promise<string> {
    if (!/^assets\/[^/]+\.webp$/i.test(safeRelativePath(path))) throw new Error('画像パスが不正です。');
    const bytes = await this.backend.read(path);
    if (!bytes) throw new Error('画像が見つかりません。');
    return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/webp' }));
  }
  setRemote(remote: RemoteBackend | null) { this.remote = remote; }
  async waitForSync() { await this.running; }
  sync(localChange = false): Promise<boolean> {
    if (!this.remote) return Promise.resolve(true);
    if (this.running) { if (localChange) this.syncAgain = true; return this.running; }
    this.emit({ type: 'sync', state: 'syncing' });
    this.running = (async () => {
      try {
        await workspaceLock(this.backend.coordinationKey ? `${this.backend.coordinationKey}:sync` : undefined, async () => {
          if (!this.remote) return;
          let attempts = 0;
          do {
            this.syncAgain = false;
            if (this.backend.coordinationKey) await this.reloadSharedState();
            try { await this.reconcile(this.remote!); attempts = 0; }
            catch (error) {
              if (error instanceof SyncConflict && ++attempts < 4) { this.syncAgain = true; continue; }
              throw error;
            }
          } while (this.syncAgain && this.remote);
        });
        this.emit({ type: 'sync', state: 'idle' });
        return true;
      } catch (error) {
        this.emit({ type: 'sync', state: navigator.onLine ? 'error' : 'offline', message: error instanceof Error ? error.message : '同期を完了できませんでした。' });
        return false;
      } finally { this.running = null; }
    })();
    return this.running;
  }
  private async pullBytes(remote: RemoteBackend, path: string, hash: string) {
    const revision = `_pure/objects/${hash}`;
    const [archived, visible] = await Promise.all([remote.get(revision), remote.get(path)]);
    const object = archived ?? visible;
    if (!object || await sha256(object.bytes) !== hash) throw new SyncConflict();
    if (!archived) await this.storeRevision(remote, hash, object.bytes);
    if (!visible || (archived && await sha256(visible.bytes) !== hash)) {
      await remote.put(path, object.bytes, visible?.etag ?? null);
    }
    return object.bytes;
  }
  private async storeRevision(remote: RemoteBackend, hash: string, bytes: Uint8Array) {
    const revision = `_pure/objects/${hash}`;
    try { await remote.put(revision, bytes, null); }
    catch (error) {
      if (!(error instanceof SyncConflict)) throw error;
      const existing = await remote.get(revision);
      if (!existing || await sha256(existing.bytes) !== hash) throw error;
    }
  }
  private async keepConflict(path: string, bytes: Uint8Array) {
    const extension = /\.md$/i.test(path) ? '.md' : '.webp';
    const conflict = `${path.slice(0, -extension.length)} (conflict ${Date.now()}-${crypto.randomUUID().slice(0, 6)})${extension}`;
    await this.writeIndexed(conflict, extension === '.md' ? encoder.encode(publicationDocument(decoder.decode(bytes)).body) : bytes);
  }
  private async reconcile(remote: RemoteBackend) {
    const index = await remote.get('_sync.json');
    const remoteManifest = index ? parseManifest(index.bytes) : emptyManifest();
    let changed = false;
    let lastNotification = -Infinity;
    try {
      await this.queue;
      const pending = Object.entries(remoteManifest.files).filter(([path, entry]) => {
        const local = this.manifest.files[path];
        if (fingerprint(local) === fingerprint(entry)) return local.updatedAt !== entry.updatedAt;
        return !local || this.bases[path] !== fingerprint(entry);
      });
      // Keep network I/O outside the workspace lock. Check again after each
      // download so edits made while it was in flight still get conflict copies.
      for (let i = 0; i < pending.length; i += 4) {
        const batch = pending.slice(i, i + 4);
        const downloads = await Promise.allSettled(batch.map(([path, entry]) =>
          entry.deleted || fingerprint(this.manifest.files[path]) === fingerprint(entry)
            ? undefined : this.pullBytes(remote, path, entry.sha256)));
        await this.exclusive(async () => {
          let applied = false;
          try {
            for (const [n, [path, entry]] of batch.entries()) {
              const current = this.manifest.files[path];
              const base = this.bases[path];
              const incoming = fingerprint(entry);
              if (fingerprint(current) === incoming) {
                if (current.updatedAt === entry.updatedAt) continue;
                this.manifest.files[path] = entry;
              } else {
                if (current && base === incoming) continue;
                const download = downloads[n];
                if (download.status === 'rejected') throw download.reason;
                if (entry.deleted) {
                  const bytes = await this.backend.read(path);
                  if (bytes) {
                    if (current && fingerprint(current) !== base) await this.keepConflict(path, bytes);
                    await this.backend.write(`.trash/${Date.now()}-${crypto.randomUUID()}/${path}`, bytes);
                    await this.backend.remove(path);
                  }
                  this.manifest.files[path] = entry;
                } else {
                  if (!download.value) throw new SyncConflict();
                  if (current?.deleted && fingerprint(current) !== base) {
                    await this.keepConflict(path, download.value);
                  } else {
                    if (current && !current.deleted && fingerprint(current) !== base) {
                      const bytes = await this.backend.read(path);
                      if (bytes) await this.keepConflict(path, bytes);
                    }
                    await this.writeIndexed(path, download.value, entry);
                  }
                }
              }
              this.bases[path] = incoming;
              applied = true;
            }
          } finally {
            if (applied) { await this.persistIndex(); changed = true; }
          }
        });
        if (changed && performance.now() - lastNotification >= 1000) {
          this.emit({ type: 'files' }); changed = false; lastNotification = performance.now();
        }
      }
      await this.queue;
      const snapshot: Manifest = structuredClone(this.manifest);
      const merged: Manifest = { version: 1, files: { ...remoteManifest.files } };
      // 各オブジェクトにも条件付き PUT を行い、他端末の文章の上書きを防ぐ。
      for (const [path, entry] of Object.entries(snapshot.files)) {
        if (entry.deleted) { merged.files[path] = entry; continue; }
        if (fingerprint(remoteManifest.files[path]) !== fingerprint(entry)) {
          const bytes = await this.backend.read(path);
          if (!bytes || await sha256(bytes) !== entry.sha256) {
            // External edits/deletions do not update the manifest themselves.
            // Reindex before retrying so the same stale entry cannot loop forever.
            this.diskVersions.delete(path); await this.refresh(); this.syncAgain = true; continue;
          }
          // 不変の内容を先に置くことで、文章 PUT とインデックス PUT の間の
          // 終了・並行書込みでも、確定したインデックスの内容を必ず取得できる。
          const revision = `_pure/objects/${entry.sha256}`;
          const archived = await remote.get(revision);
          if (!archived) await this.storeRevision(remote, entry.sha256, bytes);
          else if (await sha256(archived.bytes) !== entry.sha256) throw new Error('R2 の保存内容を検証できませんでした。');
          const previous = await remote.get(path);
          await remote.put(path, bytes, previous?.etag ?? null);
        }
        merged.files[path] = entry;
      }
      if (JSON.stringify(merged.files) !== JSON.stringify(remoteManifest.files)) await remote.put('_sync.json', encoder.encode(JSON.stringify(merged, null, 2)), index?.etag ?? null);
      await this.exclusive(async () => {
        const bases = Object.assign(Object.create(null), this.bases);
        let basesChanged = false;
        for (const [path, entry] of Object.entries(merged.files)) {
          const base = fingerprint(entry);
          if (this.bases[path] === base) continue;
          bases[path] = base; basesChanged = true;
        }
        if (basesChanged) {
          await this.backend.write('_sync-state.json', encoder.encode(JSON.stringify(bases)));
          this.bases = bases;
        }
      });
    } finally {
      if (changed) this.emit({ type: 'files' });
    }
  }
}
