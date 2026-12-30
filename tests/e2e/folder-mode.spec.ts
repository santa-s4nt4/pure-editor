import { expect, test, type Page } from '@playwright/test';

// Exercise the real app with only in-memory IPC data. Persist the fake disk in
// sessionStorage to test relaunch without touching a machine's Tauri sandbox.
type Start = 'new' | 'enabled' | 'disabled';
interface Fixture {
  files: Record<string, string>;
  commands: string[];
  shared: Record<string, string>;
  remoteOps: string[];
  picker: 'cancel' | 'choose';
  copyMode?: 'interrupt' | 'resume';
  revoked: boolean;
  localArticle: string;
}
declare global { interface Window { pureTestDisk: Fixture } }

async function start(page: Page, mobile: boolean, initial: Start) {
  await page.clock.install();
  await page.route('**/*', route => {
    if (new URL(route.request().url()).hostname === '127.0.0.1') return route.continue();
    throw new Error('A native fixture attempted a network request');
  });
  await page.addInitScript(({ mobile, initial }) => {
    const local = mobile || initial === 'new' ? '/sandbox/Documents/Notes' : '/Mac/Notes';
    const localArticle = local + '/端末の記事--' + '1'.repeat(32) + '.md';
    const files: Record<string, string> = { [localArticle]: '# 端末の記事\n\n元の本文' };
    if (initial !== 'new') files['/config/settings.json'] = JSON.stringify({
      folder: '/Mac/Notes', imagesFolder: '/Mac/Pictures', lastFile: localArticle.split('/').pop(),
      theme: 'dark', githubRepository: 'test/posts', githubBranch: 'main',
      syncEnabled: initial === 'enabled', endpoint: 'https://example.r2.cloudflarestorage.com',
      bucket: 'test', accessKeyId: 'test-id', secretAccessKey: 'test-secret',
    });
    const publication = { repository: 'test/posts', branch: 'main', visibility: 'public', revision: '11111111-1111-4111-8111-111111111111', parent: null };
    const shared = { ['共有の記事--' + '2'.repeat(32) + '.md']: '<!-- pure:publication ' + JSON.stringify(publication) + ' -->\n\n# 共有の記事\n\n共有の本文' };
    const disk: Fixture = JSON.parse(sessionStorage.getItem('fake-device') || 'null')
      ?? { files, shared, commands: [], remoteOps: [], picker: 'cancel', revoked: false, localArticle };
    window.pureTestDisk = disk;
    const persist = () => sessionStorage.setItem('fake-device', JSON.stringify(disk));
    window.addEventListener('pagehide', persist);
    const encode = (text: string) => new TextEncoder().encode(text);
    const root = mobile ? 'bookmark-test' : '/Dropbox/Notes';
    async function invoke(cmd: string, args: any, options?: any) {
      disk.commands.push(cmd);
      const path = args?.path;
      switch (cmd) {
        case 'plugin:path|resolve_directory': return args.directory === 13 ? '/config' : '/sandbox';
        case 'plugin:path|join': return args.paths.join('/');
        case 'plugin:fs|mkdir': return;
        case 'plugin:fs|exists': return path in disk.files;
        case 'plugin:fs|read_dir': return Object.keys(disk.files)
          .filter(name => name.startsWith(path + '/') && !name.slice(path.length + 1).includes('/'))
          .map(name => ({ name: name.slice(path.length + 1), isFile: true }));
        case 'plugin:fs|stat':
          if (!(path in disk.files)) throw new Error('missing');
          return { size: disk.files[path].length, mtime: 1700000000000, ino: 1 };
        case 'plugin:fs|read_file':
        case 'plugin:fs|read_text_file':
          if (!(path in disk.files)) throw new Error('missing');
          return encode(disk.files[path]);
        case 'plugin:fs|write_file':
        case 'plugin:fs|write_text_file':
          disk.files[decodeURIComponent(options.headers.path)] = new TextDecoder().decode(args); return;
        case 'plugin:fs|rename':
          disk.files[args.newPath] = disk.files[args.oldPath]; delete disk.files[args.oldPath]; return;
        case 'plugin:fs|remove': delete disk.files[path]; return;
        case 'read_paper_auth': return '';
        case 'read_github_token': return 'fake-token';
        case 'double_click_interval': return 50;
        case 'plugin:event|listen': return 1;
        case 'plugin:event|unlisten':
        case 'plugin:window|set_theme':
        case 'plugin:window|set_title': return;
        case 'folder_pick':
        case 'plugin:dialog|open':
          if (disk.picker === 'cancel') return null;
          return mobile ? { id: root, name: 'Notes' } : root;
        case 'validate_copy_roots':
          if (!disk.copyMode || mobile || args.notes !== local || args.images !== '/Mac/Pictures' || args.target !== root) throw new Error('Unexpected copy roots');
          return;
        case 'folder_io':
          disk.remoteOps.push(args.operation);
          if (disk.revoked || args.root !== root) throw new Error('PURE_RECONNECT');
          if (args.operation === 'identity') return 'a'.repeat(64);
          if (args.operation === 'list') return Object.keys(disk.shared).map(path => ({ path, updatedAt: 1700000000123 }));
          if (args.operation === 'read') return path in disk.shared ? btoa(String.fromCharCode(...encode(disk.shared[path]))) : null;
          if (args.operation === 'write' && disk.copyMode) {
            if (path in disk.shared || args.expected !== 'absent') throw new Error('Unexpected overwrite');
            if (disk.copyMode === 'interrupt' && path.endsWith('.md')) throw new Error('Copy interrupted');
            disk.shared[path] = new TextDecoder().decode(Uint8Array.from(atob(args.data), c => c.charCodeAt(0)));
            return;
          }
          throw new Error('Read-only provider');
        default: throw new Error('Unexpected IPC ' + cmd);
      }
    }
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke, metadata: { currentWindow: { label: 'main' } }, transformCallback: () => 1 },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  }, { mobile, initial });
  await page.goto('/');
  await expect(page.locator('.note-title')).toHaveText('端末の記事');
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const disk = (page: Page) => page.evaluate(() => window.pureTestDisk);
async function settings(page: Page) {
  await page.keyboard.press('Meta+,');
  await expect(page.locator('form.settings')).toBeVisible();
  await expect(page.locator('form.settings')).not.toContainText(/Cloudflare|R2|Access Key|Bucket Name|Endpoint URL/);
}
async function refreshLifecycle(page: Page) {
  const reads = async () => (await disk(page)).commands.filter(c => c === 'plugin:fs|read_dir').length;
  for (const event of ['visibilitychange', 'online', 'timer']) {
    const before = await reads();
    if (event === 'timer') await page.clock.fastForward(61_000);
    else await page.evaluate(type => (type === 'online' ? window : document).dispatchEvent(new Event(type)), event);
    await expect.poll(reads).toBeGreaterThan(before);
  }
}

test.afterEach(async ({ page }) => {
  const state = await disk(page);
  expect(state.commands.filter(cmd => /secret|plugin:http|r2/i.test(cmd))).toEqual([]);
  expect(state.commands).toContain('read_paper_auth');
  expect(state.commands).toContain('read_github_token');
});

for (const initial of ['new', 'enabled', 'disabled'] as const) {
  test('端末内で旧サービスを使わず起動、保存、復帰、再読み込み ' + initial, async ({ page, isMobile }) => {
    await start(page, !!isMobile, initial);
    await button(page, '端末の記事').click();
    const editor = page.getByRole('textbox', { name: 'ノート本文' });
    await expect(editor).toContainText('元の本文');
    await editor.fill('# 端末の記事\n\n更新した本文');
    await editor.press('Meta+s');
    await expect.poll(async () => { const state = await disk(page); return state.files[state.localArticle]; }).toContain('更新した本文');
    await settings(page);
    await expect(page.getByRole('radio', { name: '端末内' })).toBeChecked();
    await button(page, '設定を保存').click();
    await expect(page.locator('form.settings')).toBeHidden();
    const saved = (await disk(page)).files['/config/settings.json'];
    expect(saved).not.toMatch(/accessKeyId|secretAccessKey|syncEnabled|endpoint|bucket|test-secret/);
    if (initial !== 'new') expect(JSON.parse(saved)).toMatchObject({ theme: 'dark', githubRepository: 'test/posts' });
    await refreshLifecycle(page);
    await page.reload();
    await button(page, '端末の記事').click();
    await expect(editor).toContainText('更新した本文');
  });
}

test('外部の選択キャンセル、接続失敗、閲覧、権限失効、解除で元の記事を保つ', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'enabled');
  await settings(page);
  await page.getByText('外部フォルダ', { exact: true }).click();
  if (isMobile) await expect(page.locator('.folder-settings')).toContainText('「ブラウズ」');
  const pick = button(page, 'フォルダを選ぶ');
  const open = button(page, 'このフォルダを開く');
  await pick.click();
  await expect(pick).toBeEnabled();
  await expect(open).toHaveCount(0);
  await page.evaluate(() => { window.pureTestDisk.picker = 'choose'; window.pureTestDisk.revoked = true; });
  await pick.click();
  await expect(page.locator('.folder-settings [role=alert]')).toBeVisible();
  await expect(open).toHaveCount(0);
  await page.evaluate(() => { window.pureTestDisk.revoked = false; });
  await pick.click();
  await expect(open).toBeVisible();
  await expect(button(page, '現在の記事と画像をコピーして開く')).toHaveCount(isMobile ? 0 : 1);
  await page.evaluate(() => { window.pureTestDisk.revoked = true; });
  await open.click();
  await expect(page.locator('.folder-settings [role=alert]')).toBeVisible();
  expect(JSON.parse((await disk(page)).files['/config/settings.json']).external).toBeUndefined();
  await page.evaluate(() => { window.pureTestDisk.revoked = false; });
  await open.click();
  await expect(page.locator('.note-title')).toHaveText('共有の記事');
  const selected = await disk(page);
  expect(JSON.parse(selected.files['/config/settings.json']).external.name).toBe('Notes');
  expect(selected.commands).toContain(isMobile ? 'folder_pick' : 'plugin:dialog|open');
  expect(selected.commands).not.toContain(isMobile ? 'plugin:dialog|open' : 'folder_pick');
  await button(page, '共有の記事').click();
  await expect(page.getByRole('textbox', { name: 'ノート本文' })).toContainText('共有の本文');
  await page.clock.fastForward(61_000);
  await page.evaluate(() => { window.pureTestDisk.revoked = true; });
  await page.reload();
  await expect(page.locator('.note-title')).toHaveText('共有の記事');
  await settings(page);
  await expect(page.locator('.folder-settings')).toContainText('再接続が必要');
  await button(page, '解除して端末内に戻す').click();
  await expect(page.locator('.note-title')).toHaveText('端末の記事');
  const final = await disk(page);
  expect(final.files[final.localArticle]).toContain('元の本文');
  expect(JSON.parse(final.files['/config/settings.json']).external).toBeUndefined();
  expect(final.remoteOps.filter(op => !['identity', 'read', 'list'].includes(op))).toEqual([]);
});

test('保存先の切り替え直前の編集は端末内に残し、空のフォルダを空のまま開く', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'disabled');
  await button(page, '端末の記事').click();
  const editor = page.getByRole('textbox', { name: 'ノート本文' });
  await editor.fill('# 端末の記事\n\n切替直前の下書き');
  await settings(page);
  await page.evaluate(() => { window.pureTestDisk.picker = 'choose'; window.pureTestDisk.shared = {}; });
  await page.getByText('外部フォルダ', { exact: true }).click();
  await button(page, 'フォルダを選ぶ').click();
  await button(page, 'このフォルダを開く').click();
  await expect(page.locator('form.settings')).toBeHidden();
  await expect(page.locator('.note-card')).toHaveCount(0);
  const selected = await disk(page);
  expect(selected.files[selected.localArticle]).toContain('切替直前の下書き');
  expect(selected.remoteOps.every(op => op === 'list' || op === 'identity')).toBe(true);
  await settings(page);
  await button(page, '解除して端末内に戻す').click();
  await button(page, '端末の記事').click();
  await expect(editor).toContainText('切替直前の下書き');
});

test('外部の保存に失敗した下書きを再起動と保存先の切り替え後に回復できる', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'enabled');
  await settings(page);
  await page.evaluate(() => { window.pureTestDisk.picker = 'choose'; });
  await page.getByText('外部フォルダ', { exact: true }).click();
  await button(page, 'フォルダを選ぶ').click();
  await button(page, 'このフォルダを開く').click();
  await button(page, '共有の記事').click();
  const editor = page.getByRole('textbox', { name: 'ノート本文' });
  await expect(editor).toContainText('共有の本文');
  await editor.fill('# 共有の記事\n\n未反映の編集');
  await editor.press('Meta+s');
  await expect.poll(async () => (await disk(page)).remoteOps).toContain('write');
  await settings(page);
  await expect(page.locator('.folder-settings')).toContainText('未反映 1 件');
  await button(page, '解除して端末内に戻す').click();
  await expect(page.locator('.note-title')).toHaveText('端末の記事');
  await page.reload();
  await expect(page.locator('.note-title')).toHaveText('端末の記事');
  await settings(page);
  await page.locator('.folder-record summary').filter({ hasText: '以前の保存先' }).click();
  await button(page, '元のフォルダを開く').click();
  await button(page, '共有の記事').click();
  await expect(editor).toContainText('未反映の編集');
  const result = await disk(page);
  expect(Object.values(result.shared)[0]).toContain('共有の本文');
  expect(result.files[result.localArticle]).toContain('元の本文');
});

test('Mac の移行で不足を確認し、中断後は元の保存先で再試行できる。iPhone は開く操作のみ', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'enabled');
  await page.evaluate(() => {
    const d = window.pureTestDisk;
    d.picker = 'choose'; d.shared = {}; d.copyMode = 'interrupt';
    d.files[d.localArticle] += '\n![](../Pictures/sample.webp)';
  });
  await settings(page);
  await button(page, '端末内の記事と画像を確認').click();
  await expect(page.locator('.folder-findings')).toContainText('sample.webp');
  await page.getByText('外部フォルダ', { exact: true }).click();
  await button(page, 'フォルダを選ぶ').click();
  const inspect = button(page, '現在の記事と画像をコピーして開く');
  const confirm = button(page, 'コピーを実行して開く');
  if (isMobile) {
    await expect(button(page, 'このフォルダを開く')).toBeEnabled();
    await expect(inspect).toHaveCount(0);
    expect((await disk(page)).remoteOps).not.toContain('write');
    return;
  }
  await inspect.click();
  await expect(page.locator('.copy-plan')).toContainText('sample.webp');
  await expect(confirm).toHaveCount(0);
  await page.evaluate(() => { window.pureTestDisk.files['/Mac/Pictures/sample.webp'] = 'sample'; });
  await inspect.click();
  await expect(page.locator('.copy-plan')).toContainText('記事 1 件・画像 1 件');
  expect((await disk(page)).remoteOps).not.toContain('write');
  await confirm.click();
  await expect(page.locator('.folder-settings [role=alert]')).toContainText('Copy interrupted');
  const interrupted = await disk(page);
  expect(interrupted.shared).toEqual({ 'assets/sample.webp': 'sample' });
  expect(JSON.parse(interrupted.files['/config/settings.json']).external).toBeUndefined();
  await page.evaluate(() => { window.pureTestDisk.copyMode = 'resume'; });
  await inspect.click();
  await expect(page.locator('.copy-plan')).toContainText('同じ内容 1 件');
  await confirm.click();
  await expect(page.locator('form.settings')).toBeHidden();
  const result = await disk(page);
  expect(JSON.parse(result.files['/config/settings.json']).external.name).toBe('Notes');
  expect(result.files[result.localArticle]).toContain('../Pictures/sample.webp');
  expect(result.shared).toEqual({
    'assets/sample.webp': 'sample',
    [result.localArticle.split('/').at(-1)!]: '# 端末の記事\n\n元の本文\n![](assets/sample.webp)',
  });
});
