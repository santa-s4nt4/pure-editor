import { describe, expect, it, vi } from 'vitest';
import { folderPath, type CheckedBackend } from '../src/lib/folder-backend';
import { FolderStorage } from '../src/lib/folder-storage';
import { sha256 } from '../src/lib/storage';
import { publicationDocument, withPublication, type Publication } from '../src/lib/publication';
import { noteId } from '../src/lib/note-filenames';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const article = '友達--0123456789abcdef0123456789abcdef.md';
const publication: Publication = { visibility: 'public', repository: 'test/notes', branch: 'main', revision: crypto.randomUUID(), parent: null };
class Memory implements CheckedBackend {
  files = new Map<string, Uint8Array>();
  online = true;
  limited = false;
  denied = false;
  constructor(initial: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(initial)) this.files.set(path, encode(text));
  }
  check() {
    if (this.denied) throw new Error('PURE_RECONNECT');
    if (!this.online) throw new Error('offline');
  }
  list = vi.fn(async () => {
    this.check();
    return (this.limited ? [] : [...this.files.keys()]).map(path => ({ path, updatedAt: 3, stamp: 'same' }));
  });
  read = vi.fn(async (path: string) => { this.check(); return this.files.get(path) ?? null; });
  write = vi.fn(async (path: string, bytes: Uint8Array) => { this.check(); this.files.set(path, bytes.slice()); });
  remove = vi.fn(async (path: string) => { this.check(); this.files.delete(path); });
  async compare(path: string, expected: string) {
    this.check();
    const current = this.files.get(path);
    if ((current ? await sha256(current) : 'absent') !== expected) throw new Error('PURE_CONFLICT');
  }
  writeChecked = vi.fn(async (path: string, bytes: Uint8Array, expected: string) => {
    await this.compare(path, expected); await this.write(path, bytes);
  });
  removeChecked = vi.fn(async (path: string, expected: string) => {
    await this.compare(path, expected); await this.remove(path);
  });
  text(path: string) { return decode(this.files.get(path)!); }
}
const build = (shared: Memory, device = new Memory(), id = 'one', owner = 'main') => new FolderStorage({ id, name: 'Notes' }, shared, device, owner);

describe('外部フォルダと端末内の保護領域', () => {
  it('初回と再起動時に本文・画像を一括取得せず、閲覧だけでは管理ファイルを書かない', async () => {
    const shared = new Memory({ '記事.md': '# 見出し\n[タグ]', 'assets/example.webp': 'image' });
    const device = new Memory();
    const manager = build(shared, device);
    await manager.initialize(true);
    expect((await manager.listNotes(false))[0].title).toBe('記事');
    expect(shared.read).not.toHaveBeenCalled();
    await manager.readNote('記事.md');
    await manager.migrateNoteNames();
    expect(shared.read).toHaveBeenCalledTimes(1);
    expect(manager.publishPaths.size).toBe(0);
    shared.denied = true;
    const reopened = build(shared, device);
    await reopened.initialize();
    expect((await reopened.listNotes(false))[0]).toMatchObject({ title: '見出し', tags: ['タグ'] });
    await expect(reopened.refresh()).rejects.toThrow('アクセス権');
    expect(reopened.status.reconnect).toBe(true);
    expect(await reopened.readNote('記事.md')).toContain('見出し');
    expect(shared.write).not.toHaveBeenCalled(); expect(shared.remove).not.toHaveBeenCalled();
  });

  it('空や部分的な一覧を削除扱いせず、同じ時刻の外部変更も記事を開くたびに読み直す', async () => {
    const shared = new Memory({ 'a.md': '1', 'b.md': '2' });
    const manager = build(shared);
    await manager.initialize(true);
    shared.limited = true;
    expect(await manager.listNotes()).toHaveLength(2);
    shared.files.delete('b.md');
    shared.limited = false;
    expect(await manager.listNotes()).toHaveLength(2);
    expect(await manager.readNote('a.md')).toBe('1');
    shared.files.set('a.md', encode('3'));
    expect(await manager.readNote('a.md')).toBe('3');
    shared.files.set('b.md', encode('again'));
    expect(await manager.readNote('b.md')).toBe('again');
    expect(shared.remove).not.toHaveBeenCalled(); expect(shared.write).not.toHaveBeenCalled();
  });

  it('別端末での改名は一意の ID で追跡し、旧名と新名が両方ある間は両方を残す', async () => {
    const shared = new Memory({ [article]: 'old' });
    const manager = build(shared);
    await manager.initialize(true);
    const next = article.replace('友達', '友人');
    shared.files.set(next, encode('new'));
    expect(await manager.listNotes()).toHaveLength(2);
    expect(manager.resolvePath(article)).toBe(article);
    shared.files.delete(article);
    expect(await manager.listNotes()).toHaveLength(1);
    expect(manager.resolvePath(article)).toBe(next);
    expect(await manager.readNote(article)).toBe('new');
    expect(shared.write).not.toHaveBeenCalled(); expect(shared.remove).not.toHaveBeenCalled();
  });

  it('外部で削除された記事は直接確認して端末に残し、再び現れても共有先に書き込まない', async () => {
    const shared = new Memory({ 'a.md': '1', 'b.md': '2' });
    const manager = build(shared);
    await manager.initialize(true); await manager.readNote('b.md');
    shared.files.delete('b.md');
    expect(await manager.listNotes()).toHaveLength(2);
    expect(await manager.listNotes()).toHaveLength(1);
    expect(decode(await manager.recoveryBytes(manager.status.records[0].id))).toBe('2');
    shared.files.set('b.md', encode('restored'));
    expect(await manager.listNotes()).toHaveLength(2);
    expect(await manager.readNote('b.md')).toBe('restored');
    expect(shared.remove).not.toHaveBeenCalled(); expect(shared.write).not.toHaveBeenCalled();
  });

  it('保存直前の競合で外部版を保持し、端末内から別の名前で手動復元する', async () => {
    const shared = new Memory({ 'a.md': 'base' });
    const device = new Memory();
    const manager = build(shared, device);
    await manager.readNote('a.md');
    shared.files.set('a.md', encode('theirs'));
    await manager.saveNamedNote('a.md', 'mine', 'base');
    expect(shared.text('a.md')).toBe('theirs');
    expect(manager.status.conflicts).toBe(1);
    const reopened = build(shared, device);
    await reopened.initialize(true); await reopened.retry();
    const [entry] = reopened.status.records;
    expect(decode(await reopened.recoveryBytes(entry.id))).toBe('mine');
    const path = await reopened.recover(entry.id);
    expect(shared.text(path)).toBe('mine');
    expect(shared.text('a.md')).toBe('theirs');
    expect(reopened.status.conflicts).toBe(0);
  });

  it('手動確認で競合した下書きを保護して共有版に切り替え、その後の編集と復元を分離する', async () => {
    const shared = new Memory({ [article]: '# 友達\n昨日' });
    const device = new Memory(), manager = build(shared, device);
    await manager.readNote(article);
    shared.files.set(article, encode('# 友達\n今日'));
    await manager.saveNamedNote(article, '# 別名\n自分の編集');
    expect(await manager.readNote(article)).toContain('自分の編集');
    expect(await manager.readNote(article, () => false, true)).toContain('自分の編集');
    expect(manager.articleState(article)).toBe('conflict');
    shared.online = false;
    await expect(manager.readNote(article, undefined, true)).rejects.toThrow('下書き');
    shared.online = true;
    expect(await manager.readNote(article, undefined, true)).toBe('# 友達\n今日');
    expect(manager.articleState(article)).toBe('shared');
    const reopened = build(shared, device);
    await reopened.initialize();
    const current = await reopened.readNote(article);
    expect(current).toBe('# 友達\n今日');
    await reopened.saveNamedNote(article, '# 友達\n追記', current!);
    await reopened.retry();
    expect([...shared.files.keys()]).toEqual([article]);
    expect(shared.text(article)).toBe('# 友達\n追記');
    expect(decode(await reopened.recoveryBytes(reopened.status.records[0].id))).toContain('自分の編集');
  });

  it('取得に失敗した古い端末コピーの編集は自動で送らず、再試行時にも変更を上書きしない', async () => {
    const shared = new Memory({ 'a.md': 'base' });
    const device = new Memory(), manager = build(shared, device);
    await manager.readNote('a.md');
    shared.online = false;
    expect(await manager.readNote('a.md')).toBe('base');
    expect(manager.articleState('a.md')).toBe('cached');
    shared.online = true;
    await manager.saveNote('a.md', 'mine', 'base');
    expect(manager.articleState('a.md')).toBe('pending');
    expect(await manager.readNote('a.md', undefined, true)).toBe('mine');
    const reopened = build(shared, device);
    await reopened.initialize();
    await reopened.saveNote('a.md', 'mine again', 'mine');
    expect(shared.writeChecked).not.toHaveBeenCalled();
    shared.files.set('a.md', encode('other'));
    await manager.retry();
    expect(manager.articleState('a.md')).toBe('conflict');
    expect(shared.text('a.md')).toBe('other');
  });

  it('同じファイル名が NFC と NFD で交互に届いても一覧が増えず、実在する別ファイルは残す', async () => {
    const path = 'りんご.md', variant = path.normalize('NFD');
    const shared = new Memory({ [path]: 'one' });
    const manager = build(shared);
    await manager.initialize(true);
    shared.list.mockResolvedValueOnce([{ path: variant, updatedAt: 7, stamp: 'nfd' }]);
    expect((await manager.listNotes()).map(note => note.path)).toEqual([path]);
    shared.files.set(variant, encode('two'));
    expect(await manager.listNotes()).toHaveLength(2);
    expect(shared.remove).not.toHaveBeenCalled();
  });

  it('調整中に内容が変わった場合も上書きしない', async () => {
    const shared = new Memory({ 'a.md': 'base' });
    const manager = build(shared);
    await manager.readNote('a.md');
    shared.writeChecked.mockImplementationOnce(async (path, _bytes, expected) => {
      shared.files.set(path, encode('other')); await shared.compare(path, expected);
    });
    await manager.saveNote('a.md', 'new', 'base');
    expect(manager.status.label).toBe('競合あり');
    expect(shared.text('a.md')).toBe('other');
  });

  it('通信断で本文・添付画像を保存し、再起動後に画像を先に書き込む', async () => {
    const shared = new Memory({ 'a.md': 'base' });
    const device = new Memory();
    const manager = build(shared, device);
    await manager.readNote('a.md'); shared.online = false;
    const path = await manager.saveImage(encode('picture'));
    const text = '# 更新\n\n![](' + path + ')';
    await manager.saveNamedNote('a.md', text, 'base');
    expect(manager.status.pending).toBe(2);
    expect(shared.text('a.md')).toBe('base');
    const reopened = build(shared, device);
    await reopened.initialize();
    expect(await reopened.readNote('a.md')).toBe(text);
    const url = await reopened.imageUrl(path);
    expect(url).toMatch(/^blob:/); URL.revokeObjectURL(url);
    shared.online = true;
    await reopened.retry();
    expect(shared.write.mock.calls.map(([path]) => path)).toEqual([path, 'a.md']);
    expect(shared.text('a.md')).toBe(text);
    expect(shared.text(path)).toBe('picture');
    expect(reopened.status.pending).toBe(0);
  });

  it('外部で削除されたファイルを再作成せず、未反映の編集を保全する', async () => {
    const shared = new Memory({ 'a.md': 'base' });
    const manager = build(shared);
    await manager.readNote('a.md'); shared.online = false;
    await manager.saveNamedNote('a.md', 'mine', 'base');
    shared.online = true; shared.files.delete('a.md');
    await manager.retry();
    expect(shared.files.size).toBe(0);
    expect(manager.status.conflicts).toBe(1);
    expect(await manager.readNote('a.md')).toBe('mine');
  });

  it('同名のフォルダや別ウィンドウの保存を混ぜない', async () => {
    const shared = new Memory({ 'a.md': 'base' });
    const device = new Memory();
    const first = build(shared, device);
    const second = build(shared, device, 'one', 'child');
    await Promise.all([first.readNote('a.md'), second.readNote('a.md')]);
    await Promise.all([first.saveNote('a.md', 'One', 'base'), second.saveNote('a.md', 'Two', 'base')]);
    expect(second.status.conflicts).toBe(1);
    expect(shared.text('a.md')).toBe('One');
    const third = build(new Memory(), device, 'two');
    await expect(third.initialize()).rejects.toThrow('別のフォルダ');
    const other = build(new Memory(), new Memory(), 'two');
    await other.initialize(true);
    expect(await other.listNotes()).toHaveLength(0);
    expect(other.status.pending).toBe(0);
  });

  it('名前変更中のエラー時は元の版を残し、再試行で ID・相対リンク・公開設定を保つ', async () => {
    const shared = new Memory({ [article]: withPublication('# 友達', publication), 'sub/other.md': '[旧](../' + article + '#sec)' });
    const manager = build(shared);
    await manager.readNote(article);
    shared.removeChecked.mockRejectedValueOnce(new Error('offline'));
    await manager.saveNamedNote(article, '# 新しい友達', '# 友達');
    expect(shared.files.has(article)).toBe(true);
    expect(manager.status.pending).toBe(1);
    const pending = await manager.listNotes();
    expect(pending.filter(note => noteId(note.path) === noteId(article))).toMatchObject([{ path: article, title: '新しい友達' }]);
    await manager.retry();
    const next = manager.resolvePath(article);
    expect(noteId(next)).toBe(noteId(article));
    expect(shared.files.has(article)).toBe(false);
    expect(shared.text('sub/other.md')).toContain(encodeURIComponent(next) + '#sec');
    expect(publicationDocument(shared.text(next)).publication).toEqual(publication);
    expect(manager.status.pending).toBe(0);
  });

  it('改名時に他の記事を取得できなければ、変更先やリンクを書き込む前に保留する', async () => {
    const link = '[旧](' + article + ')';
    const shared = new Memory({ [article]: '# 友達', 'link.md': link, 'offline.md': '# 取得待ち' });
    const manager = build(shared);
    await manager.readNote(article);
    shared.read.mockImplementation(async path => {
      if (path === 'offline.md') throw new Error('offline');
      return shared.files.get(path) ?? null;
    });
    await manager.saveNamedNote(article, '# 次の題', '# 友達');
    expect(manager.status.pending).toBe(1);
    expect(shared.writeChecked).not.toHaveBeenCalled();
    expect(shared.removeChecked).not.toHaveBeenCalled();
    expect(shared.text('link.md')).toBe(link);
    expect((await manager.listNotes()).filter(n => n.title === '次の題')).toHaveLength(1);
    shared.read.mockImplementation(async path => shared.files.get(path) ?? null);
    await manager.retry();
    expect(shared.files.has(article)).toBe(false);
    expect(shared.text(manager.resolvePath(article))).toBe('# 次の題');
    expect(shared.text('link.md')).toContain(encodeURIComponent(manager.resolvePath(article)));
  });

  it('旧名の削除に失敗して再起動した後も、保留中の本文を追記して同じ ID の改名を完了する', async () => {
    const shared = new Memory({ [article]: '# 友達' }), device = new Memory();
    const manager = build(shared, device);
    await manager.readNote(article);
    shared.removeChecked.mockRejectedValueOnce(new Error('offline'));
    const edited = '# 友人\n\n[自分](' + article + ')';
    await manager.saveNamedNote(article, edited, '# 友達');
    const target = article.replace('友達', '友人');
    const firstWrite = shared.files.get(target)!;
    expect(shared.text(target)).toContain(encodeURIComponent(target));
    const reopened = build(shared, device);
    await reopened.initialize(true);
    shared.read.mockClear();
    expect(await reopened.listNotes(false)).toMatchObject([{ path: article, title: '友人' }]);
    expect(shared.read).not.toHaveBeenCalled();
    const next = await reopened.saveNamedNote(article, edited + '\n追記', edited);
    expect(next).toBe(target);
    expect(shared.writeChecked).toHaveBeenLastCalledWith(target, expect.any(Uint8Array), await sha256(firstWrite));
    expect(shared.text(target)).toContain('追記');
    expect(shared.files.has(article)).toBe(false);
    expect(reopened.status.records).toEqual([]);
    expect(await reopened.listNotes()).toMatchObject([{ path: target, title: '友人' }]);
  });

  it('同じ ID と内容の改名先が最初からある場合も自分で作成したものと見なさない', async () => {
    const target = article.replace('友達', '友人');
    const shared = new Memory({ [article]: '# 友達', [target]: '# 友人' });
    const manager = build(shared);
    await manager.readNote(article);
    await manager.saveNamedNote(article, '# 友人', '# 友達');
    expect(manager.status.conflicts).toBe(1);
    expect(shared.writeChecked).not.toHaveBeenCalled();
    expect(shared.removeChecked).not.toHaveBeenCalled();
    expect(await manager.listNotes()).toHaveLength(2);
  });

  it('リンクの確認中に元の記事が変更された場合は、新しいファイルを作らず競合を保護する', async () => {
    const shared = new Memory({ [article]: '# 友達', 'other.md': '# 別件' });
    const manager = build(shared);
    await manager.readNote(article);
    shared.read.mockImplementation(async path => {
      if (path === 'other.md') shared.files.set(article, encode('# 友達\n別端末の変更'));
      return shared.files.get(path) ?? null;
    });
    await manager.saveNamedNote(article, '# 友人', '# 友達');
    expect(manager.status.conflicts).toBe(1);
    expect(shared.writeChecked).not.toHaveBeenCalled();
    expect(shared.removeChecked).not.toHaveBeenCalled();
    expect(shared.text(article)).toContain('別端末の変更');
  });

  it('中断後に他端末が改名先を変更したら両方を残し、未反映の編集を競合として保持する', async () => {
    const target = article.replace('友達', '友人');
    const shared = new Memory({ [article]: '# 友達' });
    const manager = build(shared);
    await manager.readNote(article);
    shared.removeChecked.mockRejectedValueOnce(new Error('offline'));
    await manager.saveNamedNote(article, '# 友人', '# 友達');
    await shared.write(target, encode('# 友人\n\n別端末'));
    await manager.retry();
    expect(manager.status.conflicts).toBe(1);
    expect(decode(await manager.recoveryBytes(manager.status.records[0].id))).toBe('# 友人');
    expect(shared.text(article)).toBe('# 友達');
    expect(shared.text(target)).toContain('別端末');
    expect(await manager.listNotes()).toHaveLength(2);
  });

  it('中断後にもう一度改題しても新たなコピーを作らない', async () => {
    const shared = new Memory({ [article]: '# 友達' });
    const manager = build(shared);
    await manager.readNote(article);
    shared.removeChecked.mockRejectedValueOnce(new Error('offline'));
    await manager.saveNamedNote(article, '# 友人', '# 友達');
    await manager.saveNamedNote(article, '# 新題', '# 友人');
    expect(manager.status.conflicts).toBe(1);
    expect(decode(await manager.recoveryBytes(manager.status.records[0].id))).toBe('# 新題');
    expect([...shared.files.keys()]).toEqual([article, article.replace('友達', '友人')]);
  });

  it('既存の独自ファイル名、表、タグ、Markdown の相対参照を保存時も保持する', async () => {
    const body = '# 友達\n\n[一覧](一覧.md) [タグ]\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n![](../assets/a.webp)';
    const shared = new Memory({ 'sub/from.md': body, 'assets/a.webp': 'pic' });
    const manager = build(shared);
    const text = await manager.readNote('sub/from.md');
    expect(text).toContain('![](assets/a.webp)');
    expect(await manager.saveNamedNote('sub/from.md', text!.replace('友達', '友人'), text!)).toBe('sub/from.md');
    expect(shared.text('sub/from.md')).toBe(body.replace('友達', '友人'));
  });

  it('公開した記事の箇条書きの直後も、入力した改行だけを残して共有する', async () => {
    const initial = '# About\n\n- 実績\n\n2025.1\n- 制作\n\n次の段落';
    const edited = initial.replace('実績\n\n', '実績\n');
    const shared = new Memory({ 'About.md': withPublication(initial, publication) });
    const manager = build(shared);
    expect(await manager.readNote('About.md')).toBe(initial);
    await manager.saveNamedNote('About.md', edited, initial);
    expect(publicationDocument(shared.text('About.md'))).toEqual({ publication, body: edited });
    expect(await build(shared).readNote('About.md')).toBe(edited);
    expect(manager.status.conflicts).toBe(0);
  });

  it('画像を取得できないまま本文だけを書き込まない', async () => {
    const shared = new Memory({ 'a.md': 'original' });
    const manager = build(shared);
    await manager.readNote('a.md');
    await manager.saveNote('a.md', '![](assets/missing.webp)', 'original');
    expect(shared.text('a.md')).toBe('original');
    expect(manager.status.pending).toBe(1);
  });

  it('削除は復元可能で、同名記事は上書きしない。新規記事には ID を付ける', async () => {
    const shared = new Memory({ 'a.md': 'a' });
    const manager = build(shared);
    const backup = await manager.deleteNote('a.md');
    expect(shared.files.size).toBe(0);
    const path = await manager.createNote('次'); await manager.saveNote(path, '# 次');
    expect(noteId(path)).toHaveLength(32);
    shared.files.set('a.md', encode('later'));
    await expect(manager.restoreNote('a.md', backup)).rejects.toThrow('CONFLICT');
    expect(shared.text('a.md')).toBe('later');
    shared.files.delete('a.md'); await manager.restoreNote('a.md', backup);
    expect(shared.text('a.md')).toBe('a');
  });

  it.each(['../other.md', 'sub/../../escape.md', '/tmp/a.md', '.trash/draft.md', '_pure/a.md', 'assets/../other.webp', 'assets/x/y.webp', 'a\\b.md', 'C:/a.md', '_sync.json'])('対象外のパス %s を拒否する', path => {
    expect(() => folderPath(path)).toThrow();
  });
});

describe('ファイルプロバイダの遅延と再取得', () => {
  it('部分的な列挙は繰り返しても削除にせず、取得済みの更新だけを表示する', async () => {
    const shared = new Memory({ '旧.md': '# 旧' });
    const manager = build(shared);
    await manager.initialize(true);
    await manager.readNote('旧.md');
    shared.files.delete('旧.md');
    const scan = vi.fn(async () => ({ files: [{ path: '追加.md', updatedAt: 4 }], partial: true }));
    Object.assign(shared, { scan });
    await manager.refresh(); await manager.refresh();
    expect((await manager.listNotes(false)).map(note => note.title)).toEqual(['追加', '旧']);
    expect(manager.status).toMatchObject({ conflicts: 0, reconnect: false, records: [] });
    expect(manager.status.detail).toContain('取得待ち');
    expect(shared.read).toHaveBeenCalledTimes(1);
  });

  it('プレビューによって編集開始時点の内容や一覧の更新待ち状態を上書きしない', async () => {
    const shared = new Memory({ '記事.md': '# 旧' });
    const manager = build(shared);
    await manager.initialize(true);
    await manager.readNote('記事.md');
    const baseline = manager.baseline('記事.md');
    shared.files.set('記事.md', encode('# 新\n\n[更新]'));
    shared.list.mockResolvedValue([{ path: '記事.md', updatedAt: 3, stamp: 'different' }]);
    await manager.refresh();
    await expect(manager.previewNote('記事.md')).resolves.toContain('# 新');
    expect(manager.baseline('記事.md')).toEqual(baseline);
    expect(await manager.refreshMetadata()).toBe(true);
    expect(await manager.listNotes(false)).toMatchObject([{ title: '新', tags: ['更新'] }]);
    expect(await manager.refresh()).toBe(false);
    expect(await manager.refreshMetadata()).toBe(false);
    await manager.saveNote('記事.md', '変更', '# 旧');
    expect(manager.status.conflicts).toBe(1);
  });

  it('画像取得中も本文を読め、同じ画像は1回の取得で独立した URL を返す', async () => {
    const shared = new Memory({ '記事.md': '# 写真', 'assets/写真.webp': 'webp' });
    const manager = build(shared);
    await manager.initialize(true);
    let finish!: (bytes: Uint8Array) => void;
    shared.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = manager.imageUrl('assets/写真.webp'), second = manager.imageUrl('assets/写真.webp');
    expect(await manager.readNote('記事.md')).toBe('# 写真');
    finish(encode('webp'));
    const urls = await Promise.all([first, second]);
    expect(new Set(urls).size).toBe(2);
    const cached = await manager.imageUrl('assets/写真.webp');
    expect(shared.read.mock.calls).toEqual([['assets/写真.webp'], ['記事.md']]);
    for (const url of [...urls, cached]) URL.revokeObjectURL(url);
  });

  it('フォルダの一覧が応答待ちでも、端末キャッシュが書けなくても取得済み画像を表示できる', async () => {
    const shared = new Memory({ 'assets/p.webp': 'image' });
    const device = new Memory(), manager = build(shared, device);
    await manager.initialize(true);
    let resume!: () => void;
    shared.list.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve([]); }));
    const scan = manager.refresh();
    await vi.waitFor(() => expect(resume).toBeDefined());
    device.write.mockRejectedValueOnce(new Error('disk full'));
    try {
      const url = await manager.imageUrl('assets/p.webp');
      expect(url).toMatch(/^blob:/);
      URL.revokeObjectURL(url);
    } finally { resume(); await scan; }
    await manager.reloadSharedState();
    const url = await manager.imageUrl('assets/p.webp', true);
    expect(url).toMatch(/^blob:/);
    URL.revokeObjectURL(url);
    await manager.reloadSharedState();
    expect(shared.write).not.toHaveBeenCalled();
  });

  it('ダウンロード待ちの画像は失敗を記憶せず、再接続なしで再試行する', async () => {
    const shared = new Memory({ 'assets/絵.webp': 'downloaded' });
    const manager = build(shared);
    await manager.initialize(true);
    shared.read.mockRejectedValueOnce(new Error('PURE_DOWNLOAD'));
    await expect(manager.imageUrl('assets/絵.webp')).rejects.toThrow('PURE_DOWNLOAD');
    expect(manager.status.reconnect).toBe(false);
    const url = await manager.imageUrl('assets/絵.webp');
    URL.revokeObjectURL(url);
    expect(shared.read).toHaveBeenCalledTimes(2);
  });
});
