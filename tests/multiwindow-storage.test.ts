import { describe, expect, it } from 'vitest';
import { StorageManager, parseManifest, sha256, type LocalBackend } from '../src/lib/storage';
import { PaperNotebook } from '../src/lib/paper-notebook';
import { publicationDocument, withPublication } from '../src/lib/publication';

class SharedFiles implements LocalBackend {
  constructor(readonly coordinationKey: string, readonly files: Map<string, Uint8Array>) {}
  async read(path: string) { return this.files.get(path)?.slice() ?? null; }
  async write(path: string, bytes: Uint8Array) { await Promise.resolve(); this.files.set(path, bytes.slice()); }
  async remove(path: string) { this.files.delete(path); }
  async list() { return [...this.files.keys()].filter(path => !path.startsWith('.') && /\.md$|^assets\/.+\.webp$/.test(path)).map(path => ({ path, updatedAt: Date.now() })); }
}
async function windows() {
  const files = new Map<string, Uint8Array>(); const key = crypto.randomUUID();
  const a = new StorageManager(new SharedFiles(key, files));
  const b = new StorageManager(new SharedFiles(key, files));
  await Promise.all([a.initialize(), b.initialize()]);
  return { a, b, files };
}

describe('複数ウィンドウの保存', () => {
  it('同じ記事の復元操作が重なっても、他方で復元した同名ファイルを上書きしない', async () => {
    const { a, b } = await windows();
    const path = await a.createNote('元の記事'); await a.saveNote(path, '元の本文');
    const backup = await a.deleteNote(path);
    const results = await Promise.allSettled([a.restoreNote(path, backup), b.restoreNote(path, backup)]);
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(await a.readNote(path)).toBe('元の本文');
  });
  it('別ウィンドウの削除後は、キャッシュを持つ一覧も通知や手動更新なしに実体を確認する', async () => {
    const { a, b } = await windows(); const path = await a.createNote('削除する記事');
    await a.saveNote(path, '# 削除する記事'); await b.reloadSharedState();
    expect(await b.listNotes()).toHaveLength(1);
    await a.deleteNote(path);
    expect(await b.listNotes()).toHaveLength(0); expect(await b.readNote(path)).toBeNull();
  });
  it('別の記事を同時に保存しても記事索引から記事を落とさない', async () => {
    const { a, b, files } = await windows();
    const [first, second] = await Promise.all([a.createNote('A'), b.createNote('B')]);
    const paths = await Promise.all([a.saveNamedNote(first, '# A\n\n本文A'), b.saveNamedNote(second, '# B\n\n本文B')]);
    const manifest = parseManifest(files.get('.pure-index.json')!);
    expect(paths.every(path => manifest.files[path])).toBe(true);
    await a.reloadSharedState();
    expect((await a.listNotes()).map(note => note.title).sort()).toEqual(['A', 'B']);
  });

  it('他方で改名した記事を古いパスから編集しても、同じ記事を保存し両方の本文を残す', async () => {
    const { a, b } = await windows();
    const path = await a.createNote('記事'); const base = '# 記事\n\n初期本文';
    await a.saveNamedNote(path, base); await b.readNote(path);
    const renamed = await a.saveNamedNote(path, '# 変更後\n\n本文A', base);
    const saved = await b.saveNamedNote(path, '# 記事\n\n本文B', base);
    expect(await a.readNote(renamed)).toBe('# 記事\n\n本文B');
    expect(saved.match(/--([a-f0-9]{32})\.md$/)?.[1]).toBe(path.match(/--([a-f0-9]{32})\.md$/)?.[1]);
    const notes = await a.listNotes();
    const contents = await Promise.all(notes.map(note => a.readNote(note.path)));
    expect(contents.some(text => text?.includes('本文A'))).toBe(true);
    expect(contents.some(text => text?.includes('本文B'))).toBe(true);
  });

  it('同じ記事への同時編集では片方の本文を競合コピーに残す', async () => {
    const { a, b } = await windows(); const path = await a.createNote('記事'); const base = '# 記事\n\n元';
    await a.saveNamedNote(path, base); await b.readNote(path);
    await Promise.all([a.saveNamedNote(path, '# 記事\n\n窓A', base), b.saveNamedNote(path, '# 記事\n\n窓B', base)]);
    await a.reloadSharedState();
    const contents = await Promise.all((await a.listNotes()).map(note => a.readNote(note.path)));
    expect(contents.some(text => text?.includes('窓A'))).toBe(true);
    expect(contents.some(text => text?.includes('窓B'))).toBe(true);
  });

  it('他方で削除した記事を、古い編集画面から自動的に復活させない', async () => {
    const { a, b, files } = await windows(); const path = await a.createNote('記事');
    await a.saveNamedNote(path, '# 記事\n\n元'); await b.readNote(path); await a.deleteNote(path);
    await expect(b.saveNamedNote(path, '# 記事\n\n未保存の編集', '# 記事\n\n元')).rejects.toThrow('削除');
    expect(files.has(path)).toBe(false);
    expect(parseManifest(files.get('.pure-index.json')!).files[path]).toBeUndefined();
  });

  it('Paper も他方の編集を読み直して、元の名前と競合前の本文を保持する', async () => {
    const { a, b, files } = await windows(); const first = new PaperNotebook(a.backend, null); const second = new PaperNotebook(b.backend, null);
    const path = await first.attach({ file: { id: 'id:doc', name: '会議.paper' }, revision: 1, markdown: '# 会議\n\n元' });
    await second.initialize(); await first.saveNote(path, '# 会議\n\n窓A');
    await second.saveNote(path, '# 会議\n\n窓B', '# 会議\n\n元');
    expect(await first.readNote(path)).toContain('窓B');
    expect(path).toMatch(/\/会議\.paper$/);
    expect([...files.entries()].some(([name, bytes]) => name.startsWith('.paper/backups/') && new TextDecoder().decode(bytes).includes('窓A'))).toBe(true);
  });

  it('Paper の再読み込み中に共有状態を更新しても、同じ文書を繰り返し取得しない', async () => {
    const { a } = await windows();
    const original = { file: { id: 'id:doc', name: '会議.paper' }, revision: 1, markdown: '# 会議\n\n元' };
    let exports = 0;
    const book = new PaperNotebook(a.backend, {
      connected: true,
      export: async () => { if (++exports > 2) throw new Error('同じ文書を繰り返しています'); return { ...original, revision: 2, markdown: '# 会議\n\n更新済み' }; },
      update: async () => 2,
    });
    const path = await book.attach(original);
    await book.refresh();
    expect(exports).toBe(1);
    expect(await book.readNote(path)).toContain('更新済み');
  });

  it('公開した記事を別ウィンドウで開き直しても箇条書きの後の改行を保持する', async () => {
    const { a, b, files } = await windows();
    const publication = { repository: 'test/notes', branch: 'main', visibility: 'public' as const, revision: crypto.randomUUID(), parent: null };
    const path = await a.createNote('A');
    const body = '# A\n\n- item\n2025.1\n- next\n\n2024.1';
    const original = withPublication(body, publication);
    files.set(path, new TextEncoder().encode(original));
    await a.refresh();
    const before = parseManifest(files.get('.pure-index.json')!).files[path];
    await b.initialize();
    expect(await b.readNote(path)).toBe(body);
    const entry = parseManifest(files.get('.pure-index.json')!).files[path];
    expect(entry).toEqual(before);
    expect(entry.sha256).toBe(await sha256(files.get(path)!));
    expect(new TextDecoder().decode(files.get(path)!)).toBe(original);
    expect([...files.keys()].some(key => key.startsWith('.trash/markdown-layout-'))).toBe(false);
  });

  it('リスト直後の空行の削除を保存し、続けて編集しても競合コピーを作らない', async () => {
    const { a, b } = await windows(); const path = await a.createNote('記事');
    const original = '# 記事\n\n- item\n\n2025.1';
    const compact = original.replace('item\n\n', 'item\n');
    await a.saveNamedNote(path, original);
    await a.saveNamedNote(path, compact, original);
    expect(await b.readNote(path)).toBe(compact);
    await a.saveNamedNote(path, compact + '\n追記', compact);
    expect((await a.listNotes()).filter(note => note.path.includes('conflict'))).toHaveLength(0);
    expect(await b.readNote(path)).toBe(compact + '\n追記');
  });

  it('復元した記事は非公開に戻し、本文の空行は増減させない', async () => {
    const { a, files } = await windows();
    const path = await a.createNote('復元');
    const original = '# 復元\n\n- parent\n  - child\n2025.4\n- next\n\n本文\n';
    await a.saveNote(path, original);
    const publication = { repository: 'test/notes', branch: 'main', visibility: 'public' as const, revision: crypto.randomUUID(), parent: null };
    await a.setPublication(path, publication);
    const backup = await a.deleteNote(path);
    await a.restoreNote(path, backup);
    const restored = publicationDocument(new TextDecoder().decode(files.get(path)!));
    expect(restored.body).toBe(original);
    expect(restored.publication).toMatchObject({ visibility: 'private', parent: publication.revision });
  });
});
