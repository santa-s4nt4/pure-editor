import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as actual from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as nativeFs from '@tauri-apps/plugin-fs';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => (await import('node:path')).join(...parts), appDataDir: async () => '/unused', appConfigDir: async () => '/unused' }));
vi.mock('@tauri-apps/plugin-fs', async () => {
  const fs = await import('node:fs/promises');
  return {
    exists: vi.fn(async (path: string) => fs.access(path).then(() => true, () => false)),
    mkdir: fs.mkdir, readFile: fs.readFile, writeFile: fs.writeFile, rename: fs.rename, remove: fs.unlink, stat: fs.stat,
    readDir: async (path: string) => (await fs.readdir(path, { withFileTypes: true })).map(entry => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory(), isSymlink: entry.isSymbolicLink() })),
  };
});
import { createBackend, relocateImages, StorageManager, type Settings } from '../src/lib/storage';

let root: string;
beforeEach(async () => { root = await actual.mkdtemp(join(tmpdir(), 'pure-storage-test-')); });
afterEach(async () => { await actual.rm(root, { recursive: true, force: true }); });
const config = (images: string): Settings => ({ folder: join(root, 'Notes'), imagesFolder: join(root, images), endpoint: '', bucket: '', accessKeyId: '', secretAccessKey: '', syncEnabled: false, lastFile: '' });

describe('ネイティブ FS アダプターの保存先', () => {
  it('500件の一覧を開いた後、記事を1件開く際はその本文だけを読み、変更のない再走査では本文を読まない', async () => {
    const settings = config('Pictures');
    const backend = await createBackend(settings);
    const paths = Array.from({ length: 500 }, (_, i) => `記事-${i}.md`);
    await Promise.all(paths.map((path, i) => actual.writeFile(join(settings.folder, path), `# 記事 ${i}\n\n本文 [タグ]`)));
    const manager = new StorageManager(backend);
    vi.mocked(nativeFs.exists).mockClear();
    await manager.initialize();
    expect(vi.mocked(nativeFs.exists).mock.calls.filter(([path]) => String(path).endsWith('.md'))).toHaveLength(0);
    expect(await manager.listNotes()).toHaveLength(500);
    const read = vi.spyOn(backend, 'read');
    const countBodies = () => read.mock.calls.filter(([path]) => path.endsWith('.md')).length;
    expect(await manager.readNote(paths[250])).toContain('# 記事 250');
    expect(countBodies()).toBe(1);
    read.mockClear();
    await manager.refresh();
    await manager.listNotes();
    expect(countBodies()).toBe(0);
  });
  it('存在しないファイルだけを null とし、実在するパスの読み込み失敗を伝える', async () => {
    const settings = config('Pictures');
    const backend = await createBackend(settings);
    expect(await backend.read('missing.md')).toBeNull();
    await actual.mkdir(join(settings.folder, 'folder.md'));
    await expect(backend.read('folder.md')).rejects.toThrow();
  });
  it('別フォルダの画像を実ファイルに保存し、.md に相対パスを書く', async () => {
    const settings = config('My Pictures');
    const manager = new StorageManager(await createBackend(settings)); await manager.initialize();
    const image = await manager.saveImage(new Uint8Array([1, 2, 3]));
    await manager.saveNote('folder/note.md', `# 題名\n![](${image})`);
    const disk = await actual.readFile(join(settings.folder, 'folder/note.md'), 'utf8');
    expect(disk).toContain(`![](../../My%20Pictures/${image.slice(7)})`);
    expect(await manager.readNote('folder/note.md')).toBe(`# 題名\n![](${image})`);
    expect(await actual.readFile(join(settings.imagesFolder!, image.slice(7)))).toEqual(Buffer.from([1, 2, 3]));
  });
  it('画像フォルダを変更するとコピーと参照更新を行い、同期ハッシュを維持する', async () => {
    const previous = config('Before'); const next = config('After');
    const manager = new StorageManager(await createBackend(previous)); await manager.initialize();
    const image = await manager.saveImage(new Uint8Array([4, 5, 6]));
    await manager.saveNote('note.md', `# 題名\n![](${image})`);
    const oldIndex = JSON.parse(await actual.readFile(join(previous.folder, '_sync.json'), 'utf8'));
    await relocateImages(previous, next);
    expect(await actual.readFile(join(next.folder, 'note.md'), 'utf8')).toContain(`../After/${image.slice(7)}`);
    const restarted = new StorageManager(await createBackend(next)); await restarted.initialize();
    const nextIndex = JSON.parse(await actual.readFile(join(next.folder, '_sync.json'), 'utf8'));
    expect(nextIndex.files['note.md']).toEqual(oldIndex.files['note.md']);
    expect(await restarted.readNote('note.md')).toBe(`# 題名\n![](${image})`);
  });
  it('実ファイルの改名でも別フォルダ画像の参照を維持し、原本を退避する', async () => {
    const settings = config('My Pictures');
    const backend = await createBackend(settings);
    const manager = new StorageManager(backend); await manager.initialize();
    const image = await manager.saveImage(new Uint8Array([1, 2, 3]));
    const text = `# 新しい題名\n![](${image})`;
    await manager.saveNote('folder/old.md', text);
    await manager.migrateNoteNames();
    const [note] = await manager.listNotes();
    expect(note.path).toMatch(/^folder\/新しい題名--[a-f0-9]{32}\.md$/);
    expect(await actual.readFile(join(settings.folder, note.path), 'utf8')).toContain(`../../My%20Pictures/${image.slice(7)}`);
    expect(await manager.readNote('folder/old.md')).toBe(text);
    await expect(actual.stat(join(settings.folder, 'folder/old.md'))).rejects.toThrow();
    const backups = await actual.readdir(join(settings.folder, '.trash'));
    expect(backups[0]).toMatch(/^renamed-/);
    const renamed = await manager.saveNamedNote(note.path, text.replace('新しい題名', '次の題名'), text);
    const restarted = new StorageManager(backend); await restarted.initialize();
    expect(await restarted.readNote('folder/old.md')).toContain('# 次の題名');
    expect((await restarted.listNotes())[0].path).toBe(renamed);
  });

});
