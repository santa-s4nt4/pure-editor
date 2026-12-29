import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { BrowserBackend, StorageManager, SyncConflict, parseManifest, safeRelativePath, sha256, type LocalBackend, type RemoteBackend } from '../src/lib/storage';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
class MemoryFiles implements LocalBackend {
  files = new Map<string, Uint8Array>();
  async read(path: string) { const bytes = this.files.get(path); return bytes ? new Uint8Array(bytes) : null; }
  async write(path: string, bytes: Uint8Array) { this.files.set(path, new Uint8Array(bytes)); }
  async remove(path: string) { this.files.delete(path); }
  async list() { return [...this.files.keys()].filter(path => !path.startsWith('.') && /\.md$|^assets\/.+\.webp$/.test(path)).map(path => ({ path, updatedAt: Date.now() })); }
}
class MemoryRemote implements RemoteBackend {
  objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  fail = false;
  async get(path: string) { if (this.fail) throw new Error('offline'); return this.objects.get(path) ?? null; }
  async put(path: string, bytes: Uint8Array, condition?: string | null) {
    if (this.fail) throw new Error('offline');
    const etag = `"${await sha256(bytes)}"`;
    const current = this.objects.get(path);
    if ((condition === null && current) || (condition && current?.etag !== condition)) throw new SyncConflict();
    this.objects.set(path, { bytes: new Uint8Array(bytes), etag });
  }
}
async function setup(remote: RemoteBackend | null = null) {
  const backend = new MemoryFiles();
  const manager = new StorageManager(backend, remote);
  await manager.initialize();
  return { backend, manager };
}

describe('ローカル保存と差分同期', () => {
  it('キャッシュ済みの記事も実ファイルが消えたら一覧から除き、削除履歴を修復する', async () => {
    const { manager, backend } = await setup(); await manager.saveNote('note.md', '# 記事');
    expect(await manager.listNotes()).toHaveLength(1);
    await backend.remove('note.md');
    expect(await manager.listNotes()).toHaveLength(0);
    expect(await manager.readNote('note.md')).toBeNull();
    expect(parseManifest((await backend.read('_sync.json'))!).files['note.md'].deleted).toBe(true);
  });
  it('キャッシュ後の外部編集も本文・タイトル・同期ハッシュに反映する', async () => {
    const { manager, backend } = await setup(); await manager.saveNote('note.md', '# 古い記事');
    await manager.listNotes(); await backend.write('note.md', encode('# 最新の記事'));
    expect((await manager.listNotes())[0].title).toBe('最新の記事');
    expect(parseManifest((await backend.read('_sync.json'))!).files['note.md'].sha256).toBe(await sha256(encode('# 最新の記事')));
  });
  it('別端末から届いた改名はローカルの改名表がなくても、同じIDで旧パスから開ける', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    const path = await a.manager.createNote('旧タイトル'); await a.manager.saveNote(path, '# 旧タイトル'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync(); await b.manager.listNotes();
    const renamed = await a.manager.saveNamedNote(path, '# 新タイトル'); await a.manager.sync(); await b.manager.sync();
    expect(b.manager.resolvePath(path)).toBe(renamed);
    expect(await b.manager.readNote(path)).toBe('# 新タイトル');
    expect((await b.manager.listNotes()).map(note => note.path)).toEqual([renamed]);
  });
  it('ファイル名がNFDで列挙されてもNFCの索引を削除済みにせず、同じ記事として開く', async () => {
    const { manager, backend } = await setup(); const path = await manager.createNote('デザイン');
    await manager.saveNote(path, '# デザイン'); await manager.listNotes();
    const list = backend.list.bind(backend);
    backend.list = async () => (await list()).map(file => ({ ...file, path: file.path.normalize('NFD') }));
    await manager.refresh(); await manager.refresh();
    expect((await manager.listNotes()).map(note => note.path)).toEqual([path]);
    expect(await manager.readNote(path.normalize('NFD'))).toBe('# デザイン');
    expect(parseManifest((await backend.read('_sync.json'))!).files[path].deleted).toBeUndefined();
  });
  it('既存ファイルを整形した後は R2 も修正し、書式の変更だけで競合コピーを作らない', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.backend.write('note.md', encode('# note\n\n- item\n2025.1')); await a.manager.refresh(); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync();
    expect(await b.manager.migrateMarkdownLayout()).toBe(1); await b.manager.sync();
    expect(decode((await remote.get('note.md'))!.bytes)).toBe('# note\n\n- item\n\n2025.1');
    await a.manager.sync();
    expect((await a.manager.listNotes()).filter(note => note.path.includes('conflict'))).toHaveLength(0);
    expect(await a.manager.readNote('note.md')).toContain('- item\n\n2025.1');
  });
  it('標準 Markdown を保存し、リンクとタグを復元する', async () => {
    const { backend, manager } = await setup();
    const path = await manager.createNote('日記');
    await manager.saveNote(path, '[Page] [日々]');
    expect(decode((await backend.read(path))!)).toBe('[Page] [日々]');
    expect(await manager.readNote(path)).toBe('[Page] [日々]');
    expect((await manager.listNotes())[0].tags).toEqual(['Page', '日々']);
    expect(parseManifest((await backend.read('_sync.json'))!).files[path].sha256).toBe(await sha256((await backend.read(path))!));
  });
  it('別の端末に文章と画像を Pull する', async () => {
    const remote = new MemoryRemote();
    const a = await setup(remote);
    await a.manager.saveNote('note.md', 'hello #tag');
    const image = await a.manager.saveImage(new Uint8Array([1, 2, 3]));
    await a.manager.sync();
    const b = await setup(remote);
    await b.manager.sync();
    expect(await b.manager.readNote('note.md')).toBe('hello #tag');
    expect(await b.backend.read(image)).toEqual(new Uint8Array([1, 2, 3]));
  });
  it('両端末で編集された文章を競合ファイルに残す', async () => {
    const remote = new MemoryRemote();
    const a = await setup(remote);
    await a.manager.saveNote('note.md', 'base'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync();
    b.manager.setRemote(null);
    await b.manager.saveNote('note.md', 'B offline');
    await a.manager.saveNote('note.md', 'A online'); await a.manager.sync();
    b.manager.setRemote(remote); await b.manager.sync();
    expect(await b.manager.readNote('note.md')).toBe('A online');
    const conflict = (await b.manager.listNotes()).find(note => note.path.includes('(conflict '));
    expect(conflict).toBeDefined();
    expect(await b.manager.readNote(conflict!.path)).toBe('B offline');
    await a.manager.sync();
    expect((await a.manager.listNotes()).some(note => note.path === conflict!.path)).toBe(true);
  });
  it('ネットワーク障害でもローカルに保存し、復帰後に同期する', async () => {
    const remote = new MemoryRemote(); remote.fail = true;
    const { manager } = await setup(remote);
    await manager.saveNote('offline.md', 'still here'); await manager.sync();
    expect(await manager.readNote('offline.md')).toBe('still here');
    remote.fail = false; await manager.sync();
    expect(decode((await remote.get('offline.md'))!.bytes)).toBe('still here');
  });
  it('外部エディターからの変更を再索引し、再起動後も同期状態を保つ', async () => {
    const remote = new MemoryRemote();
    const { backend, manager } = await setup(remote);
    await manager.saveNote('note.md', 'one'); await manager.sync();
    await backend.write('note.md', encode('external [tag]'));
    await manager.refresh(); await manager.sync();
    const next = new StorageManager(backend, remote); await next.initialize();
    await next.sync();
    expect((await next.listNotes())[0].tags).toEqual(['tag']);
    expect((await next.listNotes()).length).toBe(1);
  });
  it('確定した不変コピーから、途中で上書きされた root ファイルを復元する', async () => {
    const remote = new MemoryRemote();
    const a = await setup(remote);
    await a.manager.saveNote('note.md', 'committed'); await a.manager.sync();
    await remote.put('note.md', encode('uncommitted'));
    const b = await setup(remote); await b.manager.sync();
    expect(await b.manager.readNote('note.md')).toBe('committed');
    expect(decode((await remote.get('note.md'))!.bytes)).toBe('committed');
  });
  it('検証済みのファイルを受信するときは再アップロードせず、複数件の索引をまとめて保存する', async () => {
    const remote = new MemoryRemote(); const a = await setup();
    for (let i = 0; i < 12; i++) await a.manager.saveNote(`note-${i}.md`, `# 記事 ${i}`);
    a.manager.setRemote(remote); expect(await a.manager.sync()).toBe(true);
    const b = await setup(remote);
    let gets = 0; let puts = 0; let indexWrites = 0;
    const get = remote.get.bind(remote); const put = remote.put.bind(remote); const write = b.backend.write.bind(b.backend);
    remote.get = async path => { gets++; return get(path); };
    remote.put = async (...args) => { puts++; return put(...args); };
    b.backend.write = async (path, bytes) => { if (path === '_sync.json') indexWrites++; await write(path, bytes); };
    expect(await b.manager.sync()).toBe(true);
    expect(gets).toBe(25); expect(puts).toBe(0);
    expect(indexWrites).toBeGreaterThan(0); expect(indexWrites).toBeLessThan(12);
    const writes = indexWrites;
    expect(await b.manager.sync()).toBe(true);
    expect(gets).toBe(26); expect(puts).toBe(0); expect(indexWrites).toBe(writes);
  });
  it('R2 の取得が待機中でもローカル記事を開いて保存でき、受信後も両方の編集を残す', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.manager.saveNote('note.md', 'base'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync();
    await a.manager.saveNote('note.md', 'remote edit'); await a.manager.sync();
    let started!: () => void; let resume!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const get = remote.get.bind(remote);
    remote.get = async path => {
      if (path.startsWith('_pure/objects/')) { started(); await release; }
      return get(path);
    };
    const sync = b.manager.sync(); await waiting;
    try {
      expect(await b.manager.readNote('note.md')).toBe('base');
      await b.manager.saveNote('note.md', 'local edit', 'base');
    } finally { resume(); }
    expect(await sync).toBe(true);
    const texts = await Promise.all((await b.manager.listNotes()).map(note => b.manager.readNote(note.path)));
    expect(texts.sort()).toEqual(['local edit', 'remote edit']);
  });
  it('入力中に Pull された文章も、保存時に競合ファイルへ残す', async () => {
    const { manager } = await setup();
    await manager.saveNote('note.md', 'remote change');
    await manager.saveNote('note.md', 'typing draft', 'old loaded text');
    expect(await manager.readNote('note.md')).toBe('typing draft');
    const conflict = (await manager.listNotes()).find(note => note.path.includes('(conflict '));
    expect(await manager.readNote(conflict!.path)).toBe('remote change');
  });
  it('2端末から同時に作成・同期しても両方の文章を残す', async () => {
    const remote = new MemoryRemote();
    const a = await setup(); const b = await setup();
    await a.manager.saveNote('same.md', 'device A');
    await b.manager.saveNote('same.md', 'device B');
    a.manager.setRemote(remote); b.manager.setRemote(remote);
    await Promise.all([a.manager.sync(), b.manager.sync()]);
    await a.manager.sync(); await b.manager.sync();
    const contents = await Promise.all((await a.manager.listNotes()).map(note => a.manager.readNote(note.path)));
    expect(contents).toContain('device A');
    expect(contents).toContain('device B');
  });
  it('同名の新規ノートを作っても既存の文章を上書きしない', async () => {
    const { manager } = await setup();
    await manager.saveNote('note.md', 'keep'); await manager.createNote('note');
    expect(await manager.readNote('note.md')).toBe('keep');
  });
  it('角括弧のタグをそのまま保存し、追記しても競合ファイルを作らない', async () => {
    const { backend, manager } = await setup();
    await manager.saveNote('untitled.md', '# 記事の題名\n本文');
    await manager.saveNote('source.md', '[記事の題名]');
    expect(decode((await backend.read('source.md'))!)).toBe('[記事の題名]');
    expect(await manager.readNote('source.md')).toBe('[記事の題名]');
    await manager.saveNote('source.md', '[記事の題名]\n追記', '[記事の題名]');
    expect((await manager.listNotes()).some(note => note.path.includes('(conflict '))).toBe(false);
  });
  it('記事を削除して再起動しても復活せず、元に戻すことができる', async () => {
    const { backend, manager } = await setup();
    await manager.saveNote('note.md', '# 題名\n本文');
    const backup = await manager.deleteNote('note.md');
    const next = new StorageManager(backend); await next.initialize();
    expect(await next.listNotes()).toHaveLength(0);
    expect(await next.readNote('note.md')).toBeNull();
    await next.restoreNote('note.md', backup);
    expect((await next.listNotes())[0].title).toBe('題名');
  });
  it('削除を別端末に伝え、オフラインの編集は競合ファイルに残す', async () => {
    const remote = new MemoryRemote();
    const a = await setup(remote); await a.manager.saveNote('note.md', 'base'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync(); b.manager.setRemote(null);
    await b.manager.saveNote('note.md', 'offline draft');
    await a.manager.deleteNote('note.md'); await a.manager.sync();
    b.manager.setRemote(remote); await b.manager.sync();
    expect(await b.manager.readNote('note.md')).toBeNull();
    const conflict = (await b.manager.listNotes()).find(note => note.path.includes('(conflict '));
    expect(await b.manager.readNote(conflict!.path)).toBe('offline draft');
  });
  it('外部で削除した記事にも削除履歴を残し、再同期や再起動で復活させない', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.manager.saveNote('note.md', 'base'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync();
    await a.backend.remove('note.md'); await a.manager.refresh(); await a.manager.sync();
    await b.manager.sync();
    expect(await a.manager.listNotes()).toHaveLength(0); expect(await b.manager.listNotes()).toHaveLength(0);
    expect(parseManifest((await remote.get('_sync.json'))!.bytes).files['note.md'].deleted).toBe(true);
    const restarted = new StorageManager(a.backend, remote); await restarted.initialize(); await restarted.sync();
    expect(await restarted.readNote('note.md')).toBeNull();
  });
  it('削除済みの記事の実ファイルが残っていても、再索引で復活させず退避する', async () => {
    const { manager, backend } = await setup(); await manager.saveNote('note.md', 'base');
    await manager.deleteNote('note.md'); await backend.write('note.md', encode('base'));
    const restarted = new StorageManager(backend); await restarted.initialize();
    expect(await restarted.listNotes()).toHaveLength(0); expect(await backend.read('note.md')).toBeNull();
    expect(parseManifest((await backend.read('_sync.json'))!).files['note.md'].deleted).toBe(true);
    expect([...backend.files.entries()].some(([path, bytes]) => path.startsWith('.trash/deleted-') && decode(bytes) === 'base')).toBe(true);
  });
  it('ローカルの削除と別端末の編集が競合しても削除を維持し、編集内容だけを非公開のコピーに残す', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.manager.saveNote('note.md', 'base');
    await a.manager.setPublication('note.md', { repository: 'test/notes', branch: 'main', visibility: 'public', revision: crypto.randomUUID(), parent: null });
    await a.manager.sync();
    const b = await setup(remote); await b.manager.sync(); b.manager.setRemote(null);
    await b.manager.deleteNote('note.md');
    await a.manager.saveNote('note.md', 'other device edit'); await a.manager.sync();
    b.manager.setRemote(remote); await b.manager.sync(); await a.manager.sync();
    for (const { manager } of [a, b]) {
      expect(await manager.readNote('note.md')).toBeNull();
      const notes = await manager.listNotes(); expect(notes).toHaveLength(1); expect(notes[0].publication).toBeUndefined();
      expect(await manager.readNote(notes[0].path)).toBe('other device edit');
    }
  });
  it('削除が同期された後の明示的な復元は、別端末にも反映する', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.manager.saveNote('note.md', 'base'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync();
    const backup = await a.manager.deleteNote('note.md'); await a.manager.sync(); await b.manager.sync();
    await a.manager.restoreNote('note.md', backup); await a.manager.sync(); await b.manager.sync();
    expect(await b.manager.readNote('note.md')).toBe('base');
  });
  it('内容が変わらない同期では一覧の再読み込みと公開同期を繰り返さない', async () => {
    const remote = new MemoryRemote(); const { manager } = await setup(remote);
    await manager.saveNote('note.md', 'base'); await manager.sync();
    let changes = 0; manager.onChange(event => { if (event.type === 'files') changes++; });
    await manager.sync(); await manager.sync(); expect(changes).toBe(0);
  });
  it('同じ内容のファイルはR2の更新日時に揃え、古い端末の日時で上書きしない', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.manager.saveNote('note.md', 'same'); await a.manager.sync();
    const before = (await remote.get('_sync.json'))!;
    const backend = new MemoryFiles(); await backend.write('note.md', encode('same'));
    backend.list = async () => [{ path: 'note.md', updatedAt: 1 }];
    const other = new StorageManager(backend, remote); await other.initialize(); await other.sync();
    expect((await other.listNotes())[0].updatedAt).toBe((await a.manager.listNotes())[0].updatedAt);
    expect((await remote.get('_sync.json'))!.etag).toBe(before.etag);
  });
  it('削除を取り込んだ後で通信が切れても、一覧への変更通知を届ける', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    await a.manager.saveNote('deleted.md', 'base'); await a.manager.saveNote('changed.md', 'base'); await a.manager.sync();
    const b = await setup(remote); await b.manager.sync();
    a.manager.setRemote(null); await a.manager.deleteNote('deleted.md'); await a.manager.saveNote('changed.md', 'new');
    a.manager.setRemote(remote); await a.manager.sync();
    const get = remote.get.bind(remote);
    remote.get = async path => { if (path !== '_sync.json') throw new Error('connection lost'); return get(path); };
    let changes = 0; b.manager.onChange(event => { if (event.type === 'files') changes++; });
    expect(await b.manager.sync()).toBe(false);
    expect(await b.manager.readNote('deleted.md')).toBeNull(); expect(changes).toBeGreaterThan(0);
  });
  it.each([null, 'external edit'])('未同期ファイルが外部で変更された場合も、再試行を繰り返さず再索引する（%s）', async text => {
    const { manager, backend } = await setup(); await manager.saveNote('note.md', 'draft');
    if (text === null) await backend.remove('note.md'); else await backend.write('note.md', encode(text));
    const remote = new MemoryRemote(); const get = remote.get.bind(remote); let reads = 0;
    remote.get = async path => { if (++reads > 20) throw new Error('repeated stale snapshot'); return get(path); };
    manager.setRemote(remote); expect(await manager.sync()).toBe(true);
    const entry = parseManifest((await remote.get('_sync.json'))!.bytes).files['note.md'];
    if (text === null) { expect(entry.deleted).toBe(true); expect(await manager.listNotes()).toHaveLength(0); }
    else { expect(entry.sha256).toBe(await sha256(encode(text))); expect(decode((await remote.get('note.md'))!.bytes)).toBe(text); }
  });
  it('IndexedDB の文章とバイナリが別インスタンスからも読める', async () => {
    const a = new BrowserBackend();
    await a.write('persistent.md', encode('persistent'));
    const b = new BrowserBackend();
    expect(decode((await b.read('persistent.md'))!)).toBe('persistent');
    expect((await b.list()).some(file => file.path === 'persistent.md')).toBe(true);
  });
  it('旧版の IndexedDB から本文と更新日時を引き継ぎ、同じミリ秒の書き換えも検出する', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    try {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('pure-notes', 1);
        request.onupgradeneeded = () => {
          const files = request.result.createObjectStore('files', { keyPath: 'path' });
          files.put({ path: 'old.md', updatedAt: 1234, bytes: encode('# 旧版') });
        };
        request.onsuccess = () => { request.result.close(); resolve(); };
        request.onerror = () => reject(request.error);
      });
      const backend = new BrowserBackend(); const manager = new StorageManager(backend);
      await manager.initialize();
      expect((await manager.listNotes())[0]).toMatchObject({ title: '旧版', updatedAt: 1234 });
      const now = vi.spyOn(Date, 'now').mockReturnValue(4321);
      try {
        await backend.write('old.md', encode('# 初回')); await manager.refresh();
        await backend.write('old.md', encode('# 更新'));
        expect((await manager.listNotes())[0].title).toBe('更新');
      } finally { now.mockRestore(); }
    } finally { vi.unstubAllGlobals(); }
  });
  it('パストラバーサルと不正なマニフェストを拒否する', () => {
    expect(() => safeRelativePath('../secret')).toThrow();
    expect(() => parseManifest(encode('{"version":1,"files":{"../x.md":{"updatedAt":1,"sha256":"bad"}}}'))).toThrow();
    expect(() => parseManifest(encode('{"version":2,"files":{}}'))).toThrow();
  });
});

it('同じ題名で作成しても別ファイルになり、保存時のタイトル変更でIDは維持する', async () => {
  const { manager, backend } = await setup();
  const a = await manager.createNote('無題'); const b = await manager.createNote('無題');
  expect(a).not.toBe(b);
  const renamed = await manager.saveNamedNote(a, '# 朝の記録\n本文');
  expect(renamed).toMatch(/^朝の記録--[a-f0-9]{32}\.md$/);
  expect(renamed.slice(-35)).toBe(a.slice(-35));
  expect(await backend.read(a)).toBeNull();
  expect(await manager.readNote(a)).toBe('# 朝の記録\n本文');
  const back = await manager.saveNamedNote(renamed, '# 無題\n続き', '# 朝の記録\n本文');
  expect(back).toBe(a);
  expect(await manager.readNote(renamed)).toBe('# 無題\n続き');
  expect((await manager.listNotes()).length).toBe(2);
});
it('既存記事はバックアップと更新日を保って移行し、リンク・画像・同期先も移す', async () => {
  const remote = new MemoryRemote();
  const { manager, backend } = await setup();
  await manager.saveNote('old.md', '# 記事\n![](assets/photo.webp)');
  await manager.saveNote('source.md', '# 参照元\n[記事](old.md)');
  const before = (await manager.listNotes()).find(note => note.path === 'old.md')!.updatedAt;
  await manager.migrateNoteNames();
  const notes = await manager.listNotes();
  const target = notes.find(note => note.title === '記事')!;
  expect(target.path).toMatch(/^記事--[a-f0-9]{32}\.md$/);
  expect(target.updatedAt).toBe(before);
  expect(await backend.read('old.md')).toBeNull();
  expect([...backend.files.keys()].some(path => path.startsWith('.trash/renamed-') && path.endsWith('/old.md'))).toBe(true);
  const source = notes.find(note => note.title === '参照元')!;
  expect(decode((await backend.read(source.path))!)).toContain(encodeURIComponent(target.path));
  expect(await manager.readNote('old.md')).toContain('![](assets/photo.webp)');
  await manager.migrateNoteNames(); expect(await manager.listNotes()).toEqual(notes);
  manager.setRemote(remote); await manager.sync();
  const other = await setup(remote); await other.manager.sync();
  expect((await other.manager.listNotes()).map(note => note.path).sort()).toEqual(notes.map(note => note.path).sort());
  const restarted = new StorageManager(backend); await restarted.initialize();
  expect(await restarted.readNote('old.md')).toContain('# 記事');
});
it('両端末の同じ旧パスは同じ移行先を使い、異なる移行先があると上書きしない', async () => {
  const a = await setup(); const b = await setup();
  await a.manager.saveNote('old.md', '# 題名'); await b.manager.saveNote('old.md', '# 題名');
  await a.manager.migrateNoteNames(); await b.manager.migrateNoteNames();
  expect((await a.manager.listNotes())[0].path).toBe((await b.manager.listNotes())[0].path);
  const c = await setup();
  await c.manager.saveNote('old.md', '# 題名');
  const target = (await a.manager.listNotes())[0].path;
  await c.manager.saveNote(target, '既存の別の文章');
  await expect(c.manager.migrateNoteNames()).rejects.toThrow('移行先');
  expect(await c.manager.readNote('old.md')).toBe('# 題名');
  expect(await c.manager.readNote(target)).toBe('既存の別の文章');
});
it('移行途中の書き込み失敗では原本を残し、次回の移行で完了できる', async () => {
  const { manager, backend } = await setup();
  await manager.saveNote('old.md', '# 題名');
  const write = backend.write.bind(backend); let fail = true;
  backend.write = async (path, bytes) => { if (fail && path === '_note-renames.json') { fail = false; throw new Error('disk full'); } await write(path, bytes); };
  await expect(manager.migrateNoteNames()).rejects.toThrow('disk full');
  expect(await backend.read('old.md')).not.toBeNull();
  await manager.migrateNoteNames();
  expect(await manager.listNotes()).toHaveLength(1);
  expect(await manager.readNote('old.md')).toBe('# 題名');
});
it('大文字小文字だけの変更でAPFS上の同じファイルを削除しない', async () => {
  const { manager, backend } = await setup();
  const path = await manager.createNote('Title');
  await manager.saveNote(path, '# Title');
  expect(await manager.saveNamedNote(path, '# title', '# Title')).toBe(path);
  expect(await backend.read(path)).not.toBeNull();
  expect(await manager.readNote(path)).toBe('# title');
});
it('Paperは自動改名やR2へ送らず、同じ.paperの名前のまま読み書きする', async () => {
  const { manager, backend } = await setup();
  const { PaperNotebook } = await import('../src/lib/paper-notebook');
  const notebook = new PaperNotebook(backend, null);
  manager.setPaperNotebook(notebook);
  const path = await notebook.attach({ file: { id: 'id:work-doc', name: '決まった名前.paper' }, revision: 3, markdown: '# 題名' });
  expect(await manager.saveNamedNote(path, '# 新しい題名', '# 題名')).toBe(path);
  await manager.migrateNoteNames();
  expect((await manager.listNotes())[0].path).toBe(path);
  expect(await manager.readNote(path)).toBe('# 新しい題名');
  await expect(manager.deleteNote(path)).rejects.toThrow('Dropbox 側');
  const remote = new MemoryRemote(); manager.setRemote(remote); await manager.sync();
  expect([...remote.objects.keys()].some(key => key.includes('.paper') || key.includes('新しい題名'))).toBe(false);
});

describe('記事の公開設定', () => {
  const publication = { repository: 'santa-s4nt4/pure-notes', branch: 'main', visibility: 'public' as const, revision: '11111111-1111-4111-8111-111111111111', parent: null };
  it('既存記事は非公開で、公開設定は本文に表示せず保存・名前変更・R2 同期する', async () => {
    const remote = new MemoryRemote(); const a = await setup(remote);
    const path = await a.manager.createNote('公開テスト'); await a.manager.saveNote(path, '# 公開テスト\n\n[tag]');
    expect((await a.manager.listNotes())[0].publication).toBeUndefined();
    await a.manager.setPublication(path, publication);
    expect(await a.manager.readNote(path)).toBe('# 公開テスト\n\n[tag]');
    const renamed = await a.manager.saveNamedNote(path, '# 新しい名前\n\n[tag]');
    await a.manager.sync(); const b = await setup(remote); await b.manager.sync();
    const note = (await b.manager.listNotes()).find(note => note.path === renamed)!;
    expect(note.publication).toEqual(publication); expect(note.tags).toEqual(['tag']);
    expect(await b.manager.readNote(renamed)).toBe('# 新しい名前\n\n[tag]');
  });
  it('古い編集内容の保存でも最新の非公開設定を維持し、競合コピーを公開しない', async () => {
    const a = await setup(); const path = await a.manager.createNote('test');
    await a.manager.saveNote(path, 'original'); await a.manager.setPublication(path, publication);
    await a.manager.setPublication(path, { ...publication, visibility: 'private', revision: '22222222-2222-4222-8222-222222222222', parent: publication.revision });
    await a.manager.saveNote(path, 'other'); await a.manager.saveNote(path, 'edit', 'original');
    const notes = await a.manager.listNotes();
    expect(notes.find(note => note.path === path)?.publication?.visibility).toBe('private');
    expect(notes.find(note => note.path !== path)?.publication).toBeUndefined();
  });
  it('公開記事を削除して復元しても、自動で公開に戻らない', async () => {
    const a = await setup(); const path = await a.manager.createNote('test'); await a.manager.saveNote(path, 'text');
    await a.manager.setPublication(path, publication);
    const backup = await a.manager.deleteNote(path); await a.manager.restoreNote(path, backup);
    expect((await a.manager.listNotes())[0].publication?.visibility).toBe('private');
    expect(await a.manager.readNote(path)).toBe('text');
  });
});

it('読み込んだ Markdown のタイトルリンクは、リンク先の作成・改名後も一覧と本文で同じタグになる', async () => {
  const { manager, backend } = await setup();
  const path = 'article--12345678123456781234567812345678.md';
  await backend.write('index.md', encode(`# 目次\n\n[企画?](${path}) [別名](${path})`));
  await manager.refresh();
  const index = async () => (await manager.listNotes()).find(note => note.path === 'index.md')!;
  expect((await index()).tags).toEqual([]);
  await backend.write(path, encode('# 企画?'));
  await manager.refresh();
  expect((await index()).tags).toEqual(['企画?']);
  expect(await manager.readNote('index.md')).toBe(`# 目次\n\n[企画?] [別名](${path})`);
  await backend.write(path, encode('# 別名'));
  await manager.refresh();
  expect((await index()).tags).toEqual(['別名']);
});

it('複数のリンクを Unicode と固有 ID で解決し、同じ ID の記事が追加されたら曖昧なリンクを解決しない', async () => {
  const { manager, backend } = await setup();
  const id = 'a'.repeat(32);
  const nfd = encodeURIComponent('デザイン.md'.normalize('NFD'));
  const old = `old--${id}.md`;
  await backend.write('デザイン.md', encode('# 表示'));
  await backend.write(`new--${id}.md`, encode('# 新しい名前'));
  await backend.write('index.md', encode(`[表示](${nfd}) [新しい名前](${old})`));
  const index = async () => (await manager.listNotes()).find(note => note.path === 'index.md')!;
  expect((await index()).tags).toEqual(['表示', '新しい名前']);
  expect(await manager.readNote('index.md')).toBe('[表示] [新しい名前]');
  await backend.write(`duplicate--${id}.md`, encode('# 他の記事'));
  expect((await index()).tags).toEqual(['表示']);
  expect(await manager.readNote('index.md')).toBe(`[表示] [新しい名前](${old})`);
});
