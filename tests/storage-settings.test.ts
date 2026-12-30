import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { files, invoke, http, mkdir, isTauri, open } = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(), invoke: vi.fn(), http: vi.fn(), mkdir: vi.fn(), isTauri: vi.fn(), open: vi.fn(),
}));
const encode = (value: string) => new TextEncoder().encode(value);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const config = '/config/settings.json';
const settingsFile = () => decode(files.get(config)!);
vi.mock('@tauri-apps/api/core', () => ({ isTauri, invoke }));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: http }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open }));
vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.join('/'),
  appDataDir: async () => '/sandbox', appConfigDir: async () => '/config',
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir,
  exists: async (path: string) => files.has(path),
  readTextFile: async (path: string) => decode(files.get(path)!),
  writeTextFile: async (path: string, text: string) => { files.set(path, encode(text)); },
  readFile: async (path: string) => {
    if (!files.has(path)) throw new Error('missing');
    return files.get(path)!.slice();
  },
  writeFile: async (path: string, bytes: Uint8Array) => { files.set(path, bytes.slice()); },
  rename: async (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); },
  stat: async (path: string) => {
    if (!files.has(path)) throw new Error('missing');
    return { mtime: new Date(1234), size: files.get(path)!.length, ino: 42 };
  },
  readDir: async (root: string) => [...files.keys()]
    .filter(path => path.startsWith(root + '/') && !path.slice(root.length + 1).includes('/'))
    .map(path => ({ name: path.slice(root.length + 1), isFile: true })),
}));

const legacy = { folder: '/custom/notes', imagesFolder: '/custom/pics', theme: 'dark', lastFile: 'old.md',
  githubRepository: 'test/posts', githubBranch: 'main', endpoint: 'https://test.r2.cloudflarestorage.com',
  accessKeyId: 'example-id', secretAccessKey: 'never-persist', bucket: 'legacy' };
const removed = /accessKeyId|secretAccessKey|endpoint|bucket|syncEnabled|never-persist|example-id/;

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); files.clear(); isTauri.mockReturnValue(true);
  vi.stubGlobal('fetch', http);
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(invoke).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

describe.each(['Macintosh', 'iPhone'])('%s での設定読み込みと端末内保存', platform => {
  it.each(['新規', '旧版で有効', '旧版で無効'])('%s から旧サービスや資格情報へ接続せず移行する', async state => {
    vi.stubGlobal('navigator', { userAgent: platform });
    const fresh = state === '新規';
    if (!fresh) files.set(config, encode(JSON.stringify({ ...legacy, syncEnabled: state === '旧版で有効' })));
    const { loadSettings, persistSettings, persistLastFile, StorageManager, createBackend } = await import('../src/lib/storage');
    const settings = await loadSettings();
    const standard = fresh || platform === 'iPhone';
    const folder = standard ? '/sandbox/Documents/Notes' : legacy.folder;
    const images = standard ? folder + '/assets' : legacy.imagesFolder;
    expect(settings).toMatchObject({ folder, imagesFolder: images, theme: fresh ? 'auto' : 'dark', lastFile: fresh ? '' : 'old.md' });
    if (!fresh) expect(settings).toMatchObject({ githubRepository: 'test/posts', githubBranch: 'main' });
    expect(JSON.stringify(settings)).not.toMatch(removed);
    expect(mkdir).not.toHaveBeenCalled();

    files.set(folder + '/old.md', encode('# 端末の記事'));
    const image = new Uint8Array([5, 4, 3]);
    files.set(images + '/test.webp', image);
    const manager = new StorageManager(await createBackend(settings));
    await manager.initialize();
    expect(await manager.readNote('old.md')).toBe('# 端末の記事');
    expect(await manager.backend.read('assets/test.webp')).toEqual(image);
    await manager.saveNote('second.md', '# 編集');
    await manager.refresh();
    expect(await manager.listNotes()).toHaveLength(2);
    expect(decode(files.get(folder + '/old.md')!)).toBe('# 端末の記事');
    expect(files.get(images + '/test.webp')).toEqual(image);
    expect([...files.keys()].some(key => key.includes('_sync') || key.includes('_note-renames'))).toBe(false);

    await persistLastFile('second.md', settings);
    expect(settingsFile()).not.toMatch(removed);
    expect((await loadSettings()).lastFile).toBe('second.md');
    const options = { ...legacy, syncEnabled: true, ...settings, theme: 'light' as const };
    await persistSettings(options);
    expect(settingsFile()).not.toMatch(removed);
    expect(await loadSettings()).toMatchObject({ theme: 'light', folder, imagesFolder: images });
  });

  it('端末内と外部フォルダごとの最終記事を保ち、切り替え前のウィンドウからの更新を無視する', async () => {
    vi.stubGlobal('navigator', { userAgent: platform });
    const { loadSettings, switchLocation, persistSettings, persistLastFile } = await import('../src/lib/storage');
    files.set(config, encode(JSON.stringify({ ...legacy, syncEnabled: true })));
    const local = await loadSettings();
    const one = { id: 'same-location', name: 'Notes', identity: 'a'.repeat(64) };
    const two = { id: 'same-location', name: 'Notes', identity: 'b'.repeat(64) };
    const first = switchLocation(local, one);
    expect(first.lastFile).toBe('');
    await persistLastFile('renamed.md', local);
    const persisted = await persistSettings(first, local);
    expect(switchLocation(persisted).lastFile).toBe('renamed.md');
    await persistLastFile('first.md', first);
    await persistSettings(switchLocation(await loadSettings(), two));
    await persistLastFile('second.md', await loadSettings());
    await persistLastFile('wrong.md', first);
    await persistLastFile('wrong.md', local);
    await expect(persistSettings(first, local)).rejects.toThrow('保存先が変わりました');
    mkdir.mockClear();
    const resumed = await loadSettings();
    expect(mkdir).not.toHaveBeenCalled();
    expect(resumed).toMatchObject({ external: two, folder: local.folder, imagesFolder: local.imagesFolder, lastFile: 'second.md' });
    expect(switchLocation(resumed, one).lastFile).toBe('first.md');
    await persistSettings(switchLocation(resumed));
    expect(await loadSettings()).toMatchObject({ folder: local.folder, imagesFolder: local.imagesFolder, lastFile: 'renamed.md' });
    expect((await loadSettings()).external).toBeUndefined();
    expect(settingsFile()).not.toMatch(removed);
  });
});

it('旧設定ファイルが破損していてもエラーに資格情報を含めず、元のファイルを残す', async () => {
  const { loadSettings } = await import('../src/lib/storage');
  const broken = '{"secretAccessKey":"never-persist"';
  files.set(config, encode(broken));
  await expect(loadSettings()).rejects.toThrow(/^設定ファイルを読み取れませんでした。$/);
  expect(settingsFile()).toEqual(broken);
});

it('保存先の識別情報が壊れている場合は別の場所として開かず、元の設定も変更しない', async () => {
  const { loadSettings, persistSettings } = await import('../src/lib/storage');
  const current = await loadSettings();
  const external = { id: 'folder', name: 'Notes', identity: 'invalid' };
  await expect(persistSettings({ ...current, external })).rejects.toThrow('保存先の設定');
  expect(files.has(config)).toBe(false);
  files.set(config, encode(JSON.stringify({ ...current, external })));
  await expect(loadSettings()).rejects.toThrow('保存先の設定');
});

it('ブラウザで旧設定を再保存しても外部フォルダや資格情報を引き継がない', async () => {
  isTauri.mockReturnValue(false);
  let saved = JSON.stringify({ ...legacy, syncEnabled: true, external: { id: 'old', name: 'Notes' } });
  vi.stubGlobal('localStorage', { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } });
  const { loadSettings, persistLastFile, persistSettings } = await import('../src/lib/storage');
  const current = await loadSettings();
  expect(current.external).toBeUndefined();
  await persistLastFile('browser.md', current);
  expect(saved).not.toMatch(removed);
  await persistSettings({ ...current, lastFile: 'browser.md' });
  expect(saved).not.toMatch(removed);
  expect(await loadSettings()).toMatchObject({ lastFile: 'browser.md', theme: 'dark' });
});
