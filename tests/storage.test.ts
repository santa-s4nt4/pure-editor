import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { BrowserBackend, StorageManager, parseManifest, safeRelativePath, sha256, type LocalBackend } from '../src/lib/storage';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
class MemoryFiles implements LocalBackend {
  files = new Map<string, Uint8Array>();
  async read(path: string) { const bytes = this.files.get(path); return bytes ? new Uint8Array(bytes) : null; }
  async write(path: string, bytes: Uint8Array) { this.files.set(path, new Uint8Array(bytes)); }
  async remove(path: string) { this.files.delete(path); }
  async list() { return [...this.files.keys()].filter(path => !path.startsWith('.') && /\.md$|^assets\/.+\.webp$/.test(path)).map(path => ({ path, updatedAt: Date.now() })); }
}
async function setup() {
  const backend = new MemoryFiles();
  const manager = new StorageManager(backend);
  await manager.initialize();
  return { backend, manager };
}

describe('端末内の保存と索引', () => {
  it('キャッシュ済みの記事も実ファイルが消えたら一覧から除き、記事索引を更新する', async () => {
    const { manager, backend } = await setup(); await manager.saveNote('note.md', '# 記事');
    expect(await manager.listNotes()).toHaveLength(1);
    await backend.remove('note.md');
    expect(await manager.listNotes()).toHaveLength(0);
    expect(await manager.readNote('note.md')).toBeNull();
    expect(parseManifest((await backend.read('.pure-index.json'))!).files['note.md']).toBeUndefined();
  });
  it('キャッシュ後の外部編集も本文・タイトル・記事索引のハッシュに反映する', async () => {
    const { manager, backend } = await setup(); await manager.saveNote('note.md', '# 古い記事');
    await manager.listNotes(); await backend.write('note.md', encode('# 最新の記事'));
    expect((await manager.listNotes())[0].title).toBe('最新の記事');
    expect(parseManifest((await backend.read('.pure-index.json'))!).files['note.md'].sha256).toBe(await sha256(encode('# 最新の記事')));
  });
  it('ファイルが外部で改名された場合も同じIDで旧パスから開ける', async () => {
    const { manager, backend } = await setup();
    const path = await manager.createNote('旧タイトル');
    await manager.saveNote(path, '# 旧タイトル');
    const renamed = path.replace('旧タイトル', '新タイトル');
    await backend.write(renamed, encode('# 新タイトル')); await backend.remove(path);
    await manager.refresh();
    expect(manager.resolvePath(path)).toBe(renamed);
    expect(await manager.readNote(path)).toBe('# 新タイトル');
    expect((await manager.listNotes()).map(note => note.path)).toEqual([renamed]);
  });
  it('ファイル名がNFDで列挙されてもNFCの索引を削除済みにせず、同じ記事として開く', async () => {
    const { manager, backend } = await setup(); const path = await manager.createNote('デザイン');
    await manager.saveNote(path, '# デザイン'); await manager.listNotes();
    const list = backend.list.bind(backend);
    backend.list = async () => (await list()).map(file => ({ ...file, path: file.path.normalize('NFD') }));
    await manager.refresh(); await manager.refresh();
    expect((await manager.listNotes()).map(note => note.path)).toEqual([path]);
    expect(await manager.readNote(path.normalize('NFD'))).toBe('# デザイン');
    expect(parseManifest((await backend.read('.pure-index.json'))!).files[path]).toBeDefined();
  });
  it('標準 Markdown を保存し、リンクとタグを復元する', async () => {
    const { backend, manager } = await setup();
    const path = await manager.createNote('日記');
    await manager.saveNote(path, '[Page] [日々]');
    expect(decode((await backend.read(path))!)).toBe('[Page] [日々]');
    expect(await manager.readNote(path)).toBe('[Page] [日々]');
    expect((await manager.listNotes())[0].tags).toEqual(['Page', '日々']);
    expect(parseManifest((await backend.read('.pure-index.json'))!).files[path].sha256).toBe(await sha256((await backend.read(path))!));
  });
  it('入力中に別の窓で変更された文章も、保存時に競合ファイルへ残す', async () => {
    const { manager } = await setup();
    await manager.saveNote('note.md', 'remote change');
    await manager.saveNote('note.md', 'typing draft', 'old loaded text');
    expect(await manager.readNote('note.md')).toBe('typing draft');
    const conflict = (await manager.listNotes()).find(note => note.path.includes('(conflict '));
    expect(await manager.readNote(conflict!.path)).toBe('remote change');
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
  it('旧版の削除記録より実ファイルを優先し、旧管理ファイルを変更しない', async () => {
    const backend = new MemoryFiles();
    const text = encode('# 手元にある記事');
    const image = new Uint8Array([5, 4, 3]);
    const old = {
      '_sync.json': encode(JSON.stringify({ version: 1, files: {
        'note.md': { updatedAt: 123, sha256: await sha256(text), deleted: true },
        'assets/img.webp': { updatedAt: 123, sha256: await sha256(image), deleted: true },
        'missing.md': { updatedAt: 123, sha256: await sha256(text) },
      } })),
      '_sync-state.json': encode('unreadable old data'),
      '_note-renames.json': encode(JSON.stringify({ 'before.md': 'note.md', 'note.md': 'missing.md' })),
    };
    for (const [path, bytes] of Object.entries(old)) await backend.write(path, bytes);
    await backend.write('note.md', text); await backend.write('assets/img.webp', image);
    const manager = new StorageManager(backend); await manager.initialize();
    expect((await manager.listNotes()).map(note => note.path)).toEqual(['note.md']);
    expect(manager.renamedPaths['note.md']).toBeUndefined();
    expect(await manager.readNote('before.md')).toBe('# 手元にある記事');
    expect(await manager.readNote('note.md')).toBe('# 手元にある記事');
    expect(await backend.read('assets/img.webp')).toEqual(image);
    expect([...backend.files.keys()].some(path => path.startsWith('.trash/'))).toBe(false);
    await manager.saveNote('note.md', '# 編集');
    const again = new StorageManager(backend); await again.initialize();
    expect(await again.readNote('note.md')).toBe('# 編集');
    for (const [path, bytes] of Object.entries(old)) expect(await backend.read(path)).toEqual(bytes);
  });
  it('削除記録しかない既存の保存先を初回起動と誤認しない', async () => {
    const backend = new MemoryFiles();
    await backend.write('_sync.json', encode(JSON.stringify({ version: 1, files: {
      'old.md': { updatedAt: 123, sha256: '0'.repeat(64), deleted: true },
    } })));
    const manager = new StorageManager(backend); await manager.initialize();
    expect(manager.hasHistory).toBe(true);
    expect(await manager.listNotes()).toHaveLength(0);
    expect(parseManifest((await backend.read('.pure-index.json'))!).files).toEqual({});
  });
  it('旧版の有効な更新日・改名先を継承し、手元にない記事を再作成しない', async () => {
    const backend = new MemoryFiles();
    const bytes = encode('# 既存の記事');
    const entry = { updatedAt: 123, sha256: await sha256(bytes) };
    await backend.write('current.md', bytes);
    await backend.write('_sync.json', encode(JSON.stringify({ version: 1, files: { 'current.md': entry, 'missing.md': entry } })));
    await backend.write('_note-renames.json', encode(JSON.stringify({ 'old.md': 'current.md' })));
    const manager = new StorageManager(backend); await manager.initialize();
    expect((await manager.listNotes()).map(({ path, updatedAt }) => ({ path, updatedAt }))).toEqual([{ path: 'current.md', updatedAt: 123 }]);
    expect(await manager.readNote('old.md')).toBe('# 既存の記事');
    expect(await backend.read('missing.md')).toBeNull();
    expect(Object.keys(parseManifest((await backend.read('.pure-index.json'))!).files)).toEqual(['current.md']);
  });
  it('壊れた旧索引や不正な改名先を適用せず、取り戻した記事を再起動後に読み込める', async () => {
    const backend = new MemoryFiles();
    await backend.write('_sync.json', encode('unreadable'));
    await backend.write('_note-renames.json', encode(JSON.stringify({ 'note.md': '../outside.md' })));
    await backend.write('note.md', encode('content'));
    const manager = new StorageManager(backend); await manager.initialize();
    await manager.deleteNote('note.md');
    await backend.write('note.md', encode('recovered'));
    const restarted = new StorageManager(backend); await restarted.initialize();
    expect(await restarted.readNote('note.md')).toBe('recovered');
    expect(await backend.read('_sync.json')).toEqual(encode('unreadable'));
  });
  it('変更のない再読み込みで記事一覧の更新通知を繰り返さない', async () => {
    const { manager } = await setup(); await manager.saveNote('note.md', 'base');
    const listener = vi.fn(); manager.onChange(listener);
    await manager.refresh(); await manager.refresh();
    expect(listener).not.toHaveBeenCalled();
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
it('既存記事はバックアップと更新日を保って移行し、リンクと画像参照を維持する', async () => {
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
  backend.write = async (path, bytes) => { if (fail && path === '.pure-index.json') { fail = false; throw new Error('disk full'); } await write(path, bytes); };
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
it('Paper は自動改名せず、同じ.paperの名前のまま読み書きする', async () => {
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
  expect(await backend.read('.pure-index.json')).toBeNull();
});

describe('記事の公開設定', () => {
  const publication = { repository: 'your-account/your-notes', branch: 'main', visibility: 'public' as const, revision: '11111111-1111-4111-8111-111111111111', parent: null };
  it('既存記事は非公開で、公開設定は本文に表示せず、名前変更や再起動後も維持する', async () => {
    const a = await setup();
    const path = await a.manager.createNote('公開テスト'); await a.manager.saveNote(path, '# 公開テスト\n\n[tag]');
    expect((await a.manager.listNotes())[0].publication).toBeUndefined();
    await a.manager.setPublication(path, publication);
    expect(await a.manager.readNote(path)).toBe('# 公開テスト\n\n[tag]');
    const renamed = await a.manager.saveNamedNote(path, '# 新しい名前\n\n[tag]');
    const restarted = new StorageManager(a.backend); await restarted.initialize();
    const note = (await restarted.listNotes()).find(note => note.path === renamed)!;
    expect(note.publication).toEqual(publication); expect(note.tags).toEqual(['tag']);
    expect(await restarted.readNote(renamed)).toBe('# 新しい名前\n\n[tag]');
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
