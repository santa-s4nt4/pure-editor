import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { auditLocalFolder, executeFolderCopy, planFolderCopy } from '../src/lib/folder-copy';
import type { LocalBackend, Settings } from '../src/lib/storage';

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  isTauri: () => true,
  invoke: vi.fn(),
}));

const encode = (s: string) => new TextEncoder().encode(s);
const settings: Settings = { folder: '/Device/Notes', imagesFolder: '/Device/My Pictures', lastFile: 'a.md' };
const target = '/Shared/Notes';
const hash = '1'.repeat(64);
const entry = { sha256: hash, updatedAt: 1 };
class Files implements LocalBackend {
  files = new Map<string, Uint8Array>();
  constructor(initial: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(initial)) this.files.set(path, encode(text));
  }
  list = vi.fn(async () => [...this.files.keys()].map(path => ({ path, updatedAt: 1 })));
  read = vi.fn(async (path: string) => this.files.get(path) ?? null);
  readOriginal = vi.fn(async (path: string) => this.files.get(path) ?? null);
  write = vi.fn(async () => { throw new Error('unconditional write'); });
  remove = vi.fn(async () => { throw new Error('remove'); });
  writeChecked = vi.fn(async (path: string, bytes: Uint8Array, expected: string) => {
    if (expected !== 'absent' || this.files.has(path)) throw new Error('conflict');
    this.files.set(path, bytes.slice());
  });
}
beforeEach(() => { vi.mocked(invoke).mockReset().mockResolvedValue(null); });

describe('Mac で端末内のファイルだけを外部フォルダにコピーする', () => {
  it('サブフォルダの実ファイルに書いた画像 URL だけを直し、ファイル名・公開設定・改行・コードを維持する', async () => {
    const path = '記事/旧名--' + 'a'.repeat(32) + '.md';
    const url = '../../My%20Pictures/%E7%94%BB%20%281%29.webp';
    const header = '\uFEFF<!-- pure:publication {"visibility":"public","repository":"demo/site"} -->\r\n\r\n';
    const text = header + [
      '# 題名', '[タグ] [URL https://example.org]', '[別記事](../other.md#part)', `![alt](${url})`,
      `![題](<${url}?small#part> "タイトル")`, '', '[ref]: ' + url, '', '`![](missing.webp)`', '~~~', '![](no.webp)', '~~~',
    ].join('\r\n');
    const source = new Files({
      [path]: text, 'other.md': '# other', 'assets/画 (1).webp': 'webp',
      '.trash/recovery.md': 'hidden', '_pure/backup.md': 'hidden', 'other/.private/a.md': 'hidden',
      '_sync.json': JSON.stringify({ version: 1, files: { 'other.md': entry } }),
      '_sync-state.json': '{}', '_note-renames.json': '{}', 'settings.json': 'secret', 'Paper.paper': 'paper',
    });
    const destination = new Files({ 'other.md': '# other', '_sync.json': 'unrelated' });
    const plan = await planFolderCopy(source, settings, destination, target);
    expect(plan).toMatchObject({ notes: 2, images: 1, skipped: 1, missing: [], conflicts: [] });
    expect(destination.writeChecked).not.toHaveBeenCalled();
    await executeFolderCopy(plan);
    expect(destination.writeChecked.mock.calls.map(call => [call[0], call[2]])).toEqual([['assets/画 (1).webp', 'absent'], [path, 'absent']]);
    expect(destination.files.get(path)).toEqual(encode(text.replaceAll(url, '../assets/%E7%94%BB%20%281%29.webp')));
    expect(destination.files.get('_sync.json')).toEqual(encode('unrelated'));
    expect(source.files.get(path)).toEqual(encode(text));
    expect(source.write).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
    expect(source.read.mock.calls.map(call => call[0])).toEqual(['_sync.json', '_sync-state.json']);
  });

  it('旧索引の不足・参照切れを示し、削除履歴を適用せず、秘密情報やリンク先を読まない', async () => {
    const source = new Files({
      'a.md': '# A\n[他](no.md#frag) [外](https://example.org/foo.md)\n![](assets/lost.webp)\n[外へ](../../private.md)',
      '_sync.json': JSON.stringify({ version: 1, files: {
        'a.md': { ...entry, deleted: true }, 'offline.md': entry, 'gone.md': { ...entry, deleted: true },
        'assets/old.webp': entry, '../../private.md': entry,
      } }),
      '_sync-state.json': JSON.stringify({ 'unseen.md': hash, 'gone.md': hash, 'obsolete.md': 'deleted:' + hash }),
    });
    const audit = await auditLocalFolder(source, settings);
    expect(audit.missing.sort()).toEqual(['offline.md', 'assets/old.webp', 'unseen.md', 'a.md → no.md', 'a.md → assets/lost.webp', 'a.md → ../../private.md'].sort());
    expect(audit.warnings.join(' ')).toContain('_sync.json');
    expect(source.readOriginal.mock.calls).toEqual([['a.md']]);
    const destination = new Files();
    const plan = await planFolderCopy(source, settings, destination, target);
    expect(plan.notes).toBe(1);
    await expect(executeFolderCopy(plan)).rejects.toThrow(/不足/);
    expect(destination.writeChecked).not.toHaveBeenCalled();
  });

  it('旧索引が無い・壊れている場合も完全性を断定せず、壊れたデータの内容を表示しない', async () => {
    const audit = await auditLocalFolder(new Files({ '_sync-state.json': 'secret-value' }), settings);
    expect(audit.warnings.join(' ')).toContain('旧索引');
    expect(audit.warnings.join(' ')).toContain('_sync-state.json');
    expect(JSON.stringify(audit)).not.toContain('secret-value');
  });

  it('列挙後に消えた記事、読めない画像、壊れた UTF-8 を検出する', async () => {
    const source = new Files({ 'a.md': 'a', 'assets/img.webp': '', 'bad.md': 'b' });
    source.readOriginal.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('not available'));
    source.files.set('bad.md', new Uint8Array([0xff]));
    expect((await auditLocalFolder(source, settings)).missing).toEqual(['a.md', 'assets/img.webp', 'bad.md']);
  });

  it.each(['/Device/Notes', '/Device/NOTES/', '/Device/Notes/folder', '/Device', '/Device/My Pictures/one', '/Device/x/../Notes'])('同一・入れ子の %s を列挙前に拒否する', async path => {
    const source = new Files();
    await expect(planFolderCopy(source, settings, new Files(), path)).rejects.toThrow(/入れ子/);
    expect(source.list).not.toHaveBeenCalled();
  });

  it('ネイティブの実体パス検証を確認時と実行直前に行い、別名のリンク先が変わったら停止する', async () => {
    const destination = new Files();
    const plan = await planFolderCopy(new Files({ 'a.md': 'A' }), settings, destination, target);
    expect(invoke).toHaveBeenCalledWith('validate_copy_roots', { notes: settings.folder, images: settings.imagesFolder, target });
    vi.mocked(invoke).mockRejectedValueOnce(new Error('alias'));
    await expect(executeFolderCopy(plan)).rejects.toThrow('alias');
    expect(destination.writeChecked).not.toHaveBeenCalled();
  });

  it('列挙結果からのパス逸脱を認めない', async () => {
    const source = new Files({ '../escape.md': 'x' });
    await expect(planFolderCopy(source, settings, new Files(), target)).rejects.toThrow();
    expect(source.readOriginal).not.toHaveBeenCalled();
  });

  it('同名異内容を検出し、元と先のどちらも上書きしない', async () => {
    const source = new Files({ 'a.md': 'A', 'assets/img.webp': 'x' });
    const destination = new Files({ 'a.md': 'B', 'assets/img.webp': 'y' });
    const plan = await planFolderCopy(source, settings, destination, target);
    expect(plan.conflicts).toEqual(['a.md', 'assets/img.webp']);
    await expect(executeFolderCopy(plan)).rejects.toThrow(/同名/);
    expect(destination.writeChecked).not.toHaveBeenCalled();
    expect(destination.files.get('a.md')).toEqual(encode('B'));
  });

  it('コピー中断後は検証済みの画像をスキップし、元にある記事を再試行できる', async () => {
    const source = new Files({ 'a.md': '![](../My%20Pictures/img.webp)', 'assets/img.webp': 'data' });
    const destination = new Files();
    destination.writeChecked.mockImplementationOnce(async (path, bytes) => { destination.files.set(path, bytes); }).mockRejectedValueOnce(new Error('offline'));
    await expect(executeFolderCopy(await planFolderCopy(source, settings, destination, target))).rejects.toThrow('offline');
    expect([...destination.files.keys()]).toEqual(['assets/img.webp']);
    const retry = await planFolderCopy(source, settings, destination, target);
    expect(retry.skipped).toBe(1);
    await executeFolderCopy(retry);
    expect(destination.files.get('a.md')).toEqual(encode('![](assets/img.webp)'));
    expect((await planFolderCopy(source, settings, destination, target)).skipped).toBe(2);
    expect(destination.writeChecked).toHaveBeenCalledTimes(3);
  });

  it('確認後のコピー元やコピー先の変更を時刻に依存せずに検出する', async () => {
    const source = new Files({ 'a.md': 'A' }), destination = new Files();
    const plan = await planFolderCopy(source, settings, destination, target);
    source.files.set('a.md', encode('B'));
    await expect(executeFolderCopy(plan)).rejects.toThrow(/コピー元/);
    source.files.set('a.md', encode('A'));
    destination.files.set('a.md', encode('C'));
    await expect(executeFolderCopy(plan)).rejects.toThrow(/コピー先/);
    expect(destination.writeChecked).not.toHaveBeenCalled();
  });

  it('条件付きの作成直前に出現した別内容のファイルを保護する', async () => {
    const source = new Files({ 'a.md': 'A' }), destination = new Files();
    const plan = await planFolderCopy(source, settings, destination, target);
    destination.writeChecked.mockImplementationOnce(async (path, _, expectation) => {
      destination.files.set(path, encode('other'));
      if (expectation === 'absent') throw new Error('conflict');
    });
    await expect(executeFolderCopy(plan)).rejects.toThrow('conflict');
    expect(destination.files.get('a.md')).toEqual(encode('other'));
  });

  it('同じ内容で確認したファイルが見えなくなっても、削除済みと決めつけて再作成しない', async () => {
    const source = new Files({ 'a.md': 'A' }), destination = new Files({ 'a.md': 'A' });
    const plan = await planFolderCopy(source, settings, destination, target);
    expect(plan.skipped).toBe(1);
    destination.files.clear();
    await expect(executeFolderCopy(plan)).rejects.toThrow(/確認時/);
    expect(destination.writeChecked).not.toHaveBeenCalled();
  });

  it('既に有効な日本語の画像 URL とメタデータには手を加えず、移行元のルート名に依存した参照は相対化する', async () => {
    const text = '---\ncaption: "[例](未使用.md)"\n---\n\n![図](../assets/写真.webp)\n[関連](../../Notes/b.md#section)';
    const source = new Files({ 'sub/a.md': text, 'assets/写真.webp': 'data', 'b.md': '# B' });
    const destination = new Files();
    const plan = await planFolderCopy(source, { folder: settings.folder, lastFile: '' }, destination, target);
    expect(plan.missing).toEqual([]);
    await executeFolderCopy(plan);
    expect(destination.files.get('sub/a.md')).toEqual(encode(text.replace('../../Notes/b.md', '../b.md')));
  });

  it('画像の書き込み後に内容が合わなければ、記事を書き込まない', async () => {
    const source = new Files({ 'a.md': '![](assets/img.webp)', 'assets/img.webp': 'a' });
    const destination = new Files();
    destination.writeChecked.mockImplementation(async path => { destination.files.set(path, encode('broken')); });
    await expect(executeFolderCopy(await planFolderCopy(source, settings, destination, target))).rejects.toThrow(/コピー先/);
    expect(destination.files.has('a.md')).toBe(false);
  });

  it('コピー先の最後の一覧で件数が不足すれば完了にしない', async () => {
    const source = new Files({ 'a.md': 'A' }), destination = new Files();
    destination.list.mockResolvedValue([]);
    await expect(executeFolderCopy(await planFolderCopy(source, settings, destination, target))).rejects.toThrow(/件数/);
  });
});
