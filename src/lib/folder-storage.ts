import { StorageManager, sha256, type LocalBackend, type LocalFile, type Note } from './storage';
import { folderKey, folderPath, type CheckedBackend, type Folder } from './folder-backend';
import { diskImagePaths } from './image-paths';
import { filenameTitle, namedNotePath, noteId, renameNoteLinks } from './note-filenames';
import { extractTags, fromMarkdown, localImagePath, mapImagePaths, noteTitle, toMarkdown } from './transformer';
import { publicationDocument, withPublication, type Publication } from './publication';
import { workspaceLock } from './workspace';
import { isPaperPath } from './paper-notebook';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const sameName = (path: string) => path.normalize('NFC').toLowerCase();
const asset = (path: string) => /^assets\//i.test(path);
const object = (hash: string) => `objects/${hash}.bin`;
const conflict = () => new Error('PURE_CONFLICT');
const toDisk = (text: string, path: string) => diskImagePaths(text, path, '/notes', '/notes/assets', true);
function editorText(bytes: Uint8Array, path: string) {
  const { body } = publicationDocument(decode(bytes));
  return fromMarkdown(diskImagePaths(body, path, '/notes', '/notes/assets', false), undefined, true);
}

interface Listed extends LocalFile { hash?: string; note?: Note; stale?: boolean }
export interface Recovery {
  id: string; path: string; hash: string; kind: 'pending' | 'conflict' | 'deleted';
  // An explicit reload switched to the shared version. Keep this draft in
  // recovery, independent of any subsequent edits to the shared version.
  archived?: boolean;
  manualRetry?: boolean;
  expected: string; owner: string; target?: string; time: number;
  writtenTarget?: { path: string; hash: string };
}
interface Index {
  root: string; files: Listed[]; records: Recovery[]; aliases: [string, string][];
}
export interface FolderStatus {
  label: string; pending: number; conflicts: number; reconnect: boolean; records: Recovery[]; detail: string;
}

// Only device-local state is serialized. Immutable objects keep a failed edit and
// its original bytes available even when a provider evicts the entire directory.
export class FolderStorage extends StorageManager {
  private files = new Map<string, Listed>();
  private moves = new Map<string, string>();
  private records: Recovery[] = [];
  private opened = new Map<string, string>();
  private readonly unverified = new Set<string>();
  private unlisted = new Set<string>();
  private connection = '';
  private denied = false;
  private changed = false;
  private readonly imageReads = new Map<string, Promise<Uint8Array>>();
  private readonly cachingImages = new Map<string, Uint8Array>();
  private lastChecked = '';
  private readonly imageQueue: (() => void)[] = [];
  private downloading = 0;
  private statusListener?: (status: FolderStatus) => void;
  readonly publishPaths = new Set<string>();
  constructor(readonly folder: Folder, readonly shared: CheckedBackend, readonly device: LocalBackend, private owner = 'main') {
    super(shared);
  }
  override get hasHistory() { return true; }
  override get renamedPaths() { return Object.fromEntries(this.moves); }
  override resolvePath(path: string) {
    const visited = new Set<string>();
    while (!this.files.has(path) && this.moves.has(path) && !visited.has(path)) {
      visited.add(path); path = this.moves.get(path)!;
    }
    return path;
  }
  override async migrateNoteNames() { return 0; }
  get status(): FolderStatus {
    const pending = this.records.filter(r => r.kind === 'pending').length;
    const conflicts = this.records.filter(r => r.kind === 'conflict').length;
    const reconnect = this.denied;
    const label = conflicts ? '競合あり' : reconnect ? '再接続が必要' : pending ? '端末に保存・反映待ち' : this.connection ? 'フォルダの更新待ち' : 'フォルダに保存済み';
    return { label, pending, conflicts, reconnect, records: [...this.records], detail: this.connection };
  }
  onStatus(listener: (status: FolderStatus) => void) {
    this.statusListener = listener; listener(this.status);
    return () => { this.statusListener = undefined; };
  }
  private failed(error: unknown) {
    this.denied = String(error).includes('PURE_RECONNECT');
    this.connection = this.denied ? 'アクセス権を確認し、元のフォルダを選び直してください。' : 'ファイルの取得を待っています。接続後にもう一度確認します。';
  }
  private async locked<T>(task: () => Promise<T>) {
    return workspaceLock('pure-folder:' + this.folder.id, async () => {
      const bytes = await this.device.read('index.json');
      if (bytes) {
        const state = JSON.parse(decode(bytes)) as Index;
        if (state.root !== folderKey(this.folder)) throw new Error('別のフォルダの記録は使用できません。');
        this.files = new Map(state.files.map(item => [folderPath(item.path), item]));
        this.moves = new Map(state.aliases); this.records = state.records;
      }
      try { return await task(); }
      finally {
        if (this.changed) await this.commitIndex();
        this.statusListener?.(this.status);
      }
    });
  }
  private async commitIndex() {
    const state: Index = { root: folderKey(this.folder), files: [...this.files.values()], records: this.records, aliases: [...this.moves] };
    await this.device.write('index.json', encode(JSON.stringify(state)));
    this.changed = false;
  }
  private async retain(bytes: Uint8Array) {
    const hash = await sha256(bytes);
    await this.device.write(object(hash), bytes);
    return hash;
  }
  private async original(hash: string) {
    const bytes = await this.device.read(object(hash));
    if (!bytes || await sha256(bytes) !== hash) throw new Error('端末内の保存内容を確認できません。');
    return bytes;
  }
  private async cache(path: string, bytes: Uint8Array, updatedAt = Date.now(), retainedHash?: string) {
    const old = this.files.get(path);
    const hash = retainedHash ?? await sha256(bytes);
    if (old?.hash === hash && !old.stale && (old.note || asset(path))) return;
    if (!retainedHash && old?.hash !== hash) await this.device.write(object(hash), bytes);
    const file: Listed = { path, hash, updatedAt, stamp: old?.stamp };
    if (!asset(path)) {
      const text = editorText(bytes, path);
      file.note = { path, updatedAt, title: noteTitle(text, filenameTitle(path)), excerpt: text.replace(/\s+/g, ' ').slice(0, 100),
        tags: extractTags(text), publication: publicationDocument(decode(bytes)).publication };
    }
    this.files.set(path, file); this.changed = true;
  }
  // The picker must pass a real list operation before taking over the editor.
  // At startup a revoked bookmark can still open the private copy for recovery.
  override async initialize(requireAccess = false) {
    await this.reloadSharedState();
    if (requireAccess) await this.refresh();
  }
  override async reloadSharedState() { await this.locked(async () => {}); }
  override async refresh(verify = false) {
    const images = new Set<string>();
    const changed = await this.locked(async () => {
      let rows: LocalFile[];
      let partial = false;
      try {
        if (this.shared.scan) ({ files: rows, partial } = await this.shared.scan());
        else rows = await this.shared.list();
      }
      catch (error) { this.unlisted.clear(); this.failed(error); throw new Error(this.connection); }
      this.connection = partial ? '一部のファイルは取得待ちです。自動で再確認します。' : '';
      this.denied = false;
      // Files may return the same Japanese filename in NFC or NFD on
      // different scans. Keep the path of the open editor and its journal.
      // Preserve both paths if the provider explicitly lists both spellings.
      const names = new Map<string, string | null>();
      for (const path of this.files.keys()) {
        const key = path.normalize('NFC');
        names.set(key, names.has(key) ? null : path);
      }
      const distinct = new Set<string>(), ambiguous = new Set<string>();
      for (const { path } of rows) {
        const key = path.normalize('NFC');
        if (distinct.has(key)) ambiguous.add(key);
        distinct.add(key);
      }
      rows = rows.map(row => {
        const key = row.path.normalize('NFC');
        const known = !ambiguous.has(key) && names.get(key);
        return known && known !== row.path ? { ...row, path: known } : row;
      });
      const live = new Set(rows.map(row => row.path));
      const candidates = new Map<string, string | null>();
      // Absence in a listing is inconclusive. Never propagate it as a deletion.
      for (const row of rows) {
        const id = noteId(row.path);
        if (id) candidates.set(id, candidates.has(id) ? null : row.path);
        const old = this.files.get(folderPath(row.path));
        if (old && old.stamp === row.stamp && old.updatedAt === row.updatedAt) {
          if (old.stale && asset(row.path)) images.add(sameName(row.path));
          continue;
        }
        if (asset(row.path)) images.add(sameName(row.path));
        const next = { ...old, ...row, stale: !!old?.hash };
        if (next.note) next.note = { ...next.note, updatedAt: row.updatedAt };
        this.files.set(row.path, next); this.changed = true;
      }
      if (partial) { this.unlisted.clear(); return this.changed; }
      // Another device can send the new name before the old one disappears.
      // Follow a unique ID only after a direct check, never delete either file.
      const recheck = new Set<string>();
      let checks = 0;
      for (const [path, previous] of this.files) {
        if (live.has(path) || asset(path) || !rows.length) continue;
        const id = noteId(path), next = id && candidates.get(id);
        if (this.records.some(r => r.path === path && !r.archived && r.kind !== 'deleted')) continue;
        // For an external removal, require two non-empty listings AND a
        // confirmed direct miss. Keep a local restore point, never a tombstone.
        recheck.add(path);
        if (!next && (!this.unlisted.has(path) || checks++ >= 8)) continue;
        try {
          if (await this.shared.read(path) !== null) continue;
          if (next) this.moves.set(path, next);
          else if (previous.hash && !this.records.some(r => r.path === path && r.hash === previous.hash)) {
            this.records.unshift({ id: crypto.randomUUID(), path, hash: previous.hash, expected: previous.hash,
              kind: 'deleted', owner: this.owner, time: Date.now() });
          }
          this.files.delete(path); this.changed = true;
        } catch (error) { this.failed(error); }
      }
      this.unlisted = recheck;
      return this.changed;
    });
    this.refreshImages(verify ? undefined : images);
    return changed;
  }
  // The list can be displayed immediately. Refresh metadata for previously
  // opened notes in small batches, without eagerly downloading a whole library.
  async refreshMetadata(limit = 6, visible: readonly string[] = []) {
    const targets = new Set(visible);
    for (const record of this.records) {
      if (record.kind === 'pending' && record.writtenTarget) targets.add(record.writtenTarget.path);
    }
    const pending = [...this.files.values()].filter(file =>
      !asset(file.path) && (file.stale && file.note || targets.has(file.path)) && !this.own(file.path))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const start = pending.findIndex(file => file.path === this.lastChecked) + 1;
    const stale = pending.slice(start).concat(pending.slice(0, start)).slice(0, limit);
    let updated = false;
    for (const item of stale) {
      this.lastChecked = item.path;
      let bytes: Uint8Array | null;
      try { bytes = await this.shared.read(item.path); }
      catch { continue; }
      if (!bytes) continue;
      const hash = await sha256(bytes);
      if (!item.stale && hash === item.hash) continue;
      await this.locked(async () => {
        const current = this.files.get(item.path);
        if (!current || current.hash !== item.hash || current.stamp !== item.stamp || current.updatedAt !== item.updatedAt || this.own(item.path)) return;
        await this.cache(item.path, bytes, item.updatedAt);
        updated = true;
      });
    }
    return updated;
  }
  override async listNotes(checkDisk = true) {
    if (checkDisk) await this.refresh().catch(() => false);
    const notes = new Map<string, Note>();
    for (const item of this.files.values()) {
      if (asset(item.path)) continue;
      notes.set(item.path, item.note ?? { path: item.path, updatedAt: item.updatedAt, title: filenameTitle(item.path), tags: [], excerpt: '' });
    }
    for (const record of this.records) {
      if (record.kind !== 'pending' || asset(record.path) || record.owner !== this.owner) continue;
      const text = editorText(await this.original(record.hash), record.path);
      // Until the old name is removed the editor still owns its draft there.
      // Suppress only the exact destination we wrote, never a title/ID match alone.
      const written = record.writtenTarget;
      if (written && written.path === record.target && noteId(record.path) && noteId(record.path) === noteId(written.path)
        && this.files.get(record.path)?.hash === record.expected && this.files.get(written.path)?.hash === written.hash
        && !this.records.some(other => other.path === written.path && other.kind !== 'deleted')) {
        notes.delete(written.path);
      }
      notes.set(record.path, { ...notes.get(record.path), path: record.path, updatedAt: record.time,
        title: noteTitle(text, filenameTitle(record.path)), tags: extractTags(text), excerpt: text.slice(0, 100) });
    }
    const result = [...notes.values()];
    if (this.paper) result.push(...await this.paper.listNotes());
    return result.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path, 'ja'));
  }
  private own(path: string) {
    return this.records.find(r => r.path === path && !r.archived && r.owner === this.owner && r.kind !== 'deleted');
  }
  articleState(path: string) {
    return this.own(path)?.kind ?? (this.unverified.has(path) ? 'cached' : 'shared');
  }
  private async fetchBytes(path: string) {
    const item = this.files.get(path);
    try {
      const bytes = await this.shared.read(folderPath(path));
      if (bytes) {
        await this.cache(path, bytes, item?.updatedAt);
        this.unverified.delete(path);
        return bytes;
      }
      if (!item) return null;
      this.connection = '記事または画像を確認できません。変更は元の場所に再作成せず、端末に保護します。';
    } catch (error) { this.failed(error); }
    if (item?.hash) {
      this.unverified.add(path);
      return this.original(item.hash);
    }
    throw new Error(this.connection);
  }
  // A hover must not advance an editor's conflict baseline or consume a pending
  // title/tag refresh while the home list is still showing the previous title.
  override async previewNote(path: string) {
    if (isPaperPath(path)) return super.readNote(path);
    path = this.resolvePath(folderPath(path));
    const cached = this.files.get(path);
    const hash = this.own(path)?.hash ?? (!cached?.stale && cached?.hash);
    const bytes = hash ? await this.original(hash) : await this.shared.read(path);
    return bytes ? editorText(bytes, path) : null;
  }
  override async readNote(path: string, accept = () => true, manual = false) {
    if (isPaperPath(path)) return super.readNote(path);
    return this.locked(async () => {
      path = this.resolvePath(folderPath(path));
      const record = this.own(path);
      if (record) {
        const draft = editorText(await this.original(record.hash), path);
        if (!manual) return draft;
        // Never hide a newer shared article behind a local conflict forever.
        // A failed read or a still-unmodified base must not replace the draft.
        let remote: Uint8Array | null;
        try { remote = await this.shared.read(path); }
        catch (error) { this.failed(error); throw new Error(this.connection + '端末の下書きを保持しています。'); }
        if (!remote && record.expected === 'absent') return draft;
        if (!remote) throw new Error('共有先に記事が見つかりません。端末の下書きを保持しています。');
        const hash = await sha256(remote);
        if (hash === record.expected && hash !== record.hash) return draft;
        const content = editorText(remote, path);
        await this.cache(path, remote, this.files.get(path)?.updatedAt);
        if (!accept()) return draft;
        if (hash === record.hash) this.records = this.records.filter(r => r !== record);
        else { record.kind = 'conflict'; record.archived = true; }
        this.changed = true;
        this.unverified.delete(path);
        this.opened.set(path, hash);
        return content;
      }
      const bytes = await this.fetchBytes(path);
      if (!bytes) return null;
      const hash = await sha256(bytes);
      if (accept()) this.opened.set(path, hash);
      return editorText(bytes, path);
    });
  }
  baseline(path: string) { return this.own(path)?.expected ?? this.opened.get(path); }
  resumeDraft(path: string, base: string) {
    if (base === 'absent' || /^[a-f0-9]{64}$/.test(base)) this.opened.set(path, base);
  }
  async inspect(path: string) {
    return this.locked(async () => {
      const bytes = await this.shared.read(folderPath(path));
      if (!bytes) throw new Error('記事を取得できません。');
      await this.cache(path, bytes, this.files.get(path)?.updatedAt);
      return publicationDocument(decode(bytes)).publication;
    });
  }
  private async stage(path: string, bytes: Uint8Array, expected: string, target?: string) {
    const record = this.own(path);
    const hash = await this.retain(bytes);
    const entry: Recovery = { id: record?.id ?? crypto.randomUUID(), path, hash, owner: this.owner, time: Date.now(),
      kind: record?.kind ?? 'pending', expected: record?.expected ?? expected, target, writtenTarget: record?.writtenTarget,
      manualRetry: record?.manualRetry || this.unverified.has(path) };
    this.records = [entry, ...this.records.filter(r => r !== record)];
    await this.commitIndex();
    return entry;
  }
  private async writeIfCurrent(path: string, bytes: Uint8Array, expected: string) {
    const current = await this.shared.read(path);
    const actual = current ? await sha256(current) : 'absent';
    if (current && actual === await sha256(bytes)) return;
    if (actual !== expected) throw conflict();
    await this.shared.writeChecked(path, bytes, expected);
  }
  private async ensureAssets(bytes: Uint8Array, path: string, expected?: string) {
    const images = new Set<string>();
    mapImagePaths(editorText(bytes, path), value => {
      const key = localImagePath(value);
      if (key) images.add(folderPath(key));
      return value;
    });
    // Existing references are already on disk. Don't fetch an entire photo
    // essay on every keystroke; verify only inserted images before the article.
    if (images.size && expected && expected !== 'absent') {
      const previous = await this.original(expected);
      mapImagePaths(editorText(previous, path), value => {
        const key = localImagePath(value);
        if (key) images.delete(key);
        return value;
      });
    }
    for (const image of images) {
      const staged = this.records.find(entry => entry.path === image && entry.kind !== 'deleted');
      if (staged && !await this.apply(staged)) throw new Error('画像の反映待ちです。');
      if (!await this.shared.read(image)) throw new Error('画像の反映待ちです。');
    }
  }
  private async rename(record: Recovery, target: string, bytes: Uint8Array) {
    const { path, expected, writtenTarget } = record;
    const moves = new Map([[path, target]]);
    const existing = await this.shared.read(target);
    const renamed = encode(renameNoteLinks(decode(bytes), path, moves));
    const hash = await sha256(renamed);
    const existingHash = existing ? await sha256(existing) : undefined;
    // An identical pre-existing file is not proof that this edit created it.
    if (existingHash !== writtenTarget?.hash) throw conflict();
    // A provider can list a placeholder but fail to read it. Finish all reads
    // first, so an unavailable sibling cannot leave a second article behind.
    const links: { path: string; bytes: Uint8Array; expected: string }[] = [];
    const from = path.normalize('NFC'), to = target.normalize('NFC');
    for (const item of await this.shared.list()) {
      const name = item.path.normalize('NFC');
      if (asset(item.path) || name === from || name === to) continue;
      const original = await this.shared.read(folderPath(item.path));
      if (!original) throw new Error('リンク先を確認できません。');
      const previous = decode(original), next = renameNoteLinks(previous, item.path, moves);
      if (next === previous) continue;
      links.push({ path: item.path, bytes: encode(next), expected: await sha256(original) });
    }
    // The source may have changed while a provider downloaded the other notes.
    const source = await this.shared.read(path);
    if (source ? await sha256(source) !== expected : existingHash !== hash) throw conflict();
    if (existingHash !== hash) {
      await this.shared.writeChecked(target, renamed, existingHash ?? 'absent');
      record.writtenTarget = { path: target, hash };
      await this.cache(target, renamed);
      await this.commitIndex();
    }
    for (const link of links) {
      await this.shared.writeChecked(link.path, link.bytes, link.expected);
      await this.cache(link.path, link.bytes);
    }
    const confirmed = await this.shared.read(target);
    if (!confirmed || await sha256(confirmed) !== hash) throw conflict();
    if (source) await this.shared.removeChecked(path, expected);
    this.moves.set(path, target); this.files.delete(path); this.opened.delete(path);
    return renamed;
  }
  private async apply(record: Recovery) {
    if (record.kind !== 'pending') return false;
    const path = record.path;
    const dest = record.target ?? path;
    let bytes = await this.original(record.hash);
    try {
      // A further title edit must not fork a partially completed move again.
      if (record.writtenTarget && record.writtenTarget.path !== record.target) throw conflict();
      if (!asset(path)) await this.ensureAssets(bytes, path, record.expected);
      if (record.target) bytes = await this.rename(record, record.target, bytes);
      else await this.writeIfCurrent(path, bytes, record.expected);
    } catch (error) {
      if (String(error).includes('PURE_CONFLICT')) record.kind = 'conflict';
      else this.failed(error);
      this.changed = true;
      return false;
    }
    await this.cache(dest, bytes, Date.now(), record.target ? undefined : record.hash);
    this.unverified.delete(path); this.unverified.delete(dest);
    this.opened.set(dest, this.files.get(dest)!.hash!);
    this.records = this.records.filter(r => r !== record); this.changed = true;
    if (!asset(path)) this.publishPaths.add(dest);
    this.connection = ''; this.denied = false;
    return true;
  }
  async retry() {
    await this.locked(async () => {
      for (const entry of [...this.records].sort((a, b) => Number(asset(b.path)) - Number(asset(a.path)))) {
        if (entry.kind === 'pending' && this.records.includes(entry)) await this.apply(entry);
      }
    });
    this.emit({ type: 'files' });
  }
  override async createNote(name: string) {
    const path = namedNotePath(name, crypto.randomUUID().replaceAll('-', ''));
    await this.locked(async () => { await this.stage(path, encode(''), 'absent'); });
    return path;
  }
  override async saveNote(path: string, text: string, expectedText?: string) {
    if (isPaperPath(path)) return super.saveNote(path, text, expectedText);
    await this.storeEdit(path, text, expectedText, false);
  }
  override async saveNamedNote(path: string, text: string, expectedText?: string) {
    if (isPaperPath(path)) { await super.saveNote(path, text, expectedText); return path; }
    return this.storeEdit(path, text, expectedText, true);
  }
  private async storeEdit(path: string, text: string, expectedText: string | undefined, rename: boolean) {
    const result = await this.locked(async () => {
      path = this.resolvePath(folderPath(path));
      const pending = this.own(path);
      const expected = this.baseline(path) ?? 'absent';
      const previous = expected === 'absent' ? undefined : await this.original(expected);
      const publication = previous && publicationDocument(decode(previous)).publication;
      const bytes = encode(withPublication(toDisk(toMarkdown(text), path), publication));
      const id = noteId(path);
      const title = noteTitle(text, filenameTitle(path));
      const changedTitle = previous && noteTitle(editorText(previous, path), filenameTitle(path)) !== title;
      const next = rename && id && changedTitle ? namedNotePath(title, id, path) : path;
      const target = sameName(next) !== sameName(path) ? next : undefined;
      const entry = await this.stage(path, bytes, expected, target);
      if (!pending && previous && expectedText !== undefined && toMarkdown(editorText(previous, path)) !== toMarkdown(expectedText)) {
        entry.kind = 'conflict'; this.changed = true;
      }
      // The provider did not confirm the displayed copy. Stage locally and
      // let an explicit retry check the original hash before any cloud write.
      if (entry.manualRetry) return path;
      return await this.apply(entry) ? target ?? path : path;
    });
    this.emit({ type: 'files' });
    return result;
  }
  override async saveImage(bytes: Uint8Array) {
    const path = `assets/img_${Date.now()}_${(await sha256(bytes)).slice(0, 10)}.webp`;
    await this.locked(async () => { await this.apply(await this.stage(path, bytes, 'absent')); });
    return path;
  }
  private async download(path: string) {
    if (this.downloading >= 3) await new Promise<void>(resolve => this.imageQueue.push(resolve));
    else this.downloading++;
    try { return await this.shared.read(path); }
    finally {
      const next = this.imageQueue.shift();
      if (next) next(); else this.downloading--;
    }
  }
  // File providers may spend seconds downloading a placeholder. Do not keep the
  // note/save lock while waiting for it, or queue every image behind the first.
  private async readImage(path: string, reload: boolean): Promise<Uint8Array> {
    const staged = this.records.find(r => r.path === path && r.kind !== 'deleted');
    if (staged) return this.original(staged.hash);
    const recent = this.cachingImages.get(path);
    if (!reload && recent) return recent;
    const item = this.files.get(path);
    if (!reload && item?.hash && item.stamp && !item.stale) {
      try { return await this.original(item.hash); } catch { /* Refill from the provider. */ }
    }
    let bytes: Uint8Array | null;
    try { bytes = await this.download(path); }
    catch (error) {
      if (item?.hash && !reload) return this.original(item.hash);
      throw error;
    }
    if (!bytes?.length) {
      if (item?.hash && !reload) return this.original(item.hash);
      throw new Error('画像をまだ取得できません。');
    }
    // Once the provider supplied the image, a slow scan or a full cache must
    // not keep it off screen. Bound the queue while a folder scan holds the lock.
    if (!recent && this.cachingImages.size >= 6) return bytes;
    this.cachingImages.set(path, bytes);
    void this.locked(async () => {
      const current = this.files.get(path);
      if (this.cachingImages.get(path) !== bytes || current?.stamp !== item?.stamp || current?.updatedAt !== item?.updatedAt ||
          this.records.some(r => r.path === path)) return;
      if (reload && !current?.stale && current?.hash && await sha256(bytes) === current.hash) return;
      const hash = await this.retain(bytes);
      await this.cache(path, bytes, current?.updatedAt, hash);
    }).catch(() => { /* The display cache is optional. */ }).finally(() => {
      if (this.cachingImages.get(path) === bytes) this.cachingImages.delete(path);
    });
    return bytes;
  }
  override async imageUrl(path: string, reload = false) {
    if (!asset(folderPath(path))) throw new Error('画像パスが不正です。');
    if (!this.files.has(path)) {
      const name = sameName(path);
      path = [...this.files.keys()].find(key => sameName(key) === name) ?? path;
    }
    let pending = this.imageReads.get(path);
    if (!pending) {
      pending = this.readImage(path, reload).finally(() => this.imageReads.delete(path));
      this.imageReads.set(path, pending);
    }
    const bytes = await pending;
    return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/webp' }));
  }
  override async setPublication(path: string, publication: Publication) {
    await this.locked(async () => {
      if (this.records.some(r => r.path === path && !r.archived && r.kind !== 'deleted')) throw new Error('未反映の変更を確認してください。');
      const current = await this.shared.read(folderPath(path));
      if (!current) throw new Error('記事を取得できません。');
      const expected = await sha256(current);
      if (this.opened.has(path) && this.opened.get(path) !== expected) throw new Error('記事が変更されました。再読み込みしてください。');
      const bytes = encode(withPublication(publicationDocument(decode(current)).body, publication));
      await this.shared.writeChecked(path, bytes, expected);
      await this.cache(path, bytes); this.opened.set(path, await sha256(bytes)); this.publishPaths.add(path);
    });
    this.emit({ type: 'files' });
  }
  override async deleteNote(path: string) {
    const backup = await this.locked(async () => {
      if (!/\.md$/i.test(folderPath(path)) || this.records.some(r => r.path === path && !r.archived && r.kind !== 'deleted')) throw new Error('未反映の変更を確認してください。');
      const bytes = await this.shared.read(path);
      if (!bytes) throw new Error('削除する記事を確認できません。');
      const hash = await this.retain(bytes), id = crypto.randomUUID();
      if (this.opened.has(path) && this.opened.get(path) !== hash) throw new Error('外部で変更されています。削除前に確認してください。');
      this.records.unshift({ id, path, hash, expected: hash, kind: 'deleted', owner: this.owner, time: Date.now() });
      await this.commitIndex();
      await this.shared.removeChecked(path, hash); this.files.delete(path); this.opened.delete(path); this.changed = true;
      return id;
    });
    this.emit({ type: 'files' });
    return backup;
  }
  async recoveryBytes(id: string) {
    const entry = this.records.find(r => r.id === id);
    if (!entry) throw new Error('退避したデータを確認できません。');
    return this.original(entry.hash);
  }
  async recover(id: string, asCopy = true) {
    const dest = await this.locked(async () => {
      const entry = this.records.find(r => r.id === id);
      if (!entry || asset(entry.path)) throw new Error('退避した記事を確認できません。');
      const bytes = await this.original(entry.hash);
      const destination = asCopy ? namedNotePath(filenameTitle(entry.path) + '（復元）', crypto.randomUUID().replaceAll('-', ''), entry.path) : entry.path;
      const clean = encode(publicationDocument(decode(bytes)).body);
      await this.ensureAssets(clean, destination);
      await this.shared.writeChecked(destination, clean, 'absent');
      await this.cache(destination, clean);
      this.records = this.records.filter(r => r.id !== id); this.changed = true;
      return destination;
    });
    this.emit({ type: 'files' });
    return dest;
  }
  override async restoreNote(_path: string, backup: string) { await this.recover(backup, false); }
}
