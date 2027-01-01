import { expect, test, type Page } from '@playwright/test';
import { button, disk, settings, start } from './folder-fixture';

async function refreshLifecycle(page: Page) {
  const reads = async () => (await disk(page)).commands.filter(c => c === 'plugin:fs|read_dir').length;
  for (const event of ['visibilitychange', 'online', 'timer']) {
    const before = await reads();
    if (event === 'timer') await page.clock.fastForward(61_000);
    else await page.evaluate(type => (type === 'online' ? window : document).dispatchEvent(new Event(type)), event);
    await expect.poll(reads).toBeGreaterThan(before);
  }
}

async function connectPhone(page: Page) {
  await page.evaluate(() => { window.pureTestDisk.picker = 'choose'; });
  await button(page, 'フォルダを選ぶ').click();
  await expect(button(page, 'ノートを開く')).toBeVisible();
}

async function expectFolderOnly(page: Page) {
  const panel = page.locator('.folder-settings');
  await expect(panel).toContainText('Dropbox');
  await expect(panel).toContainText('iCloud Drive');
  await expect(panel).toContainText('「ブラウズ」');
  await expect(panel.getByRole('radio')).toHaveCount(0);
  await expect(panel).not.toContainText(/端末内|コピーして開く/);
  await expect(button(page, 'フォルダを変更')).toBeVisible();
}

test.afterEach(async ({ page }) => {
  const state = await disk(page);
  expect(state.commands.filter(cmd => /secret|plugin:http|r2/i.test(cmd))).toEqual([]);
  expect(state.commands).toContain('read_paper_auth');
  expect(state.commands).toContain('read_github_token');
});

for (const initial of ['new', 'enabled', 'disabled'] as const) {
  test('初回起動で旧サービスを使わず、保存先と既存の設定を保持する ' + initial, async ({ page, isMobile }) => {
    await start(page, !!isMobile, initial);
    if (isMobile) {
      const setup = page.locator('.folder-start');
      await expect(setup).toContainText('Dropbox');
      await expect(setup).toContainText('iCloud Drive');
      await page.keyboard.press('Meta+n');
      await page.keyboard.press('Meta+,');
      await page.keyboard.press('Meta+o');
      await page.clock.fastForward(61_000);
      await expect(page.locator('.home-surface, .cm-editor, .palette')).toHaveCount(0);
      const before = await disk(page);
      expect(before.commands.some(cmd => /read_dir|mkdir|write|read_paper_auth|read_github_token/.test(cmd))).toBe(false);
      expect(before.remoteOps).toEqual([]);
      await connectPhone(page);
      await expect(page.locator('.note-title')).toHaveText('共有の記事');
      await settings(page);
      await expectFolderOnly(page);
      if (initial !== 'new') await expect(page.getByText('旧版のファイルを書き出す')).toBeVisible();
      else await expect(page.getByText('旧版のファイルを書き出す')).toHaveCount(0);
      await button(page, '設定を保存').click();
      await expect(page.locator('form.settings')).toBeHidden();
      const selected = await disk(page);
      expect(selected.directories?.some(dir => dir.startsWith('/sandbox/Documents/Notes'))).toBe(false);
      const saved = selected.files['/config/settings.json'];
      expect(saved).not.toMatch(/accessKeyId|secretAccessKey|syncEnabled|endpoint|bucket|test-secret/);
      expect(JSON.parse(saved).external).toMatchObject({ name: 'Notes', id: 'bookmark-test', identity: 'a'.repeat(64) });
      if (initial !== 'new') {
        expect(JSON.parse(saved)).toMatchObject({ theme: 'dark', githubRepository: 'test/posts', lastFiles: { 'local:device': before.localArticle.split('/').pop() } });
        expect(selected.files[before.localArticle]).toBe(before.files[before.localArticle]);
      } else expect(Object.keys(selected.files).some(path => path.startsWith('/sandbox/Documents/Notes/'))).toBe(false);
      await page.reload();
      await expect(page.locator('.note-title')).toHaveText('共有の記事');
      expect((await disk(page)).commands.filter(cmd => cmd === 'folder_pick')).toHaveLength(1);
      return;
    }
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

test('外部の選択キャンセル、接続失敗、閲覧、権限失効で元の記事を保つ', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'enabled');
  if (!isMobile) {
    await settings(page);
    await page.getByText('外部フォルダ', { exact: true }).click();
  }
  const alert = page.locator(isMobile ? '.folder-start [role=alert]' : '.folder-settings [role=alert]');
  const pick = button(page, 'フォルダを選ぶ');
  const open = button(page, 'このフォルダを開く');
  await pick.click();
  await expect(pick).toBeEnabled();
  await expect(open).toHaveCount(0);
  await page.evaluate(() => { window.pureTestDisk.picker = 'choose'; window.pureTestDisk.revoked = true; });
  await pick.click();
  await expect(alert).toBeVisible();
  await expect(open).toHaveCount(0);
  await page.evaluate(() => { window.pureTestDisk.revoked = false; window.pureTestDisk.inaccessible = true; });
  await pick.click();
  await expect(alert).toBeVisible();
  expect(JSON.parse((await disk(page)).files['/config/settings.json']).external).toBeUndefined();
  await page.evaluate(() => { window.pureTestDisk.inaccessible = false; });
  await pick.click();
  if (!isMobile) {
    await expect(open).toBeVisible();
    await expect(button(page, '現在の記事と画像をコピーして開く')).toBeVisible();
    await page.evaluate(() => { window.pureTestDisk.revoked = true; });
    await open.click();
    await expect(alert).toBeVisible();
    expect(JSON.parse((await disk(page)).files['/config/settings.json']).external).toBeUndefined();
    await page.evaluate(() => { window.pureTestDisk.revoked = false; });
    await open.click();
  }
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
  if (isMobile) {
    await expectFolderOnly(page);
    await page.evaluate(() => { window.pureTestDisk.picker = 'cancel'; });
    await button(page, 'フォルダを変更').click();
    await expect(button(page, 'フォルダを変更')).toBeEnabled();
    await expect(button(page, 'このフォルダを開く')).toHaveCount(0);
  } else {
    await button(page, '解除して端末内に戻す').click();
    await expect(page.locator('.note-title')).toHaveText('端末の記事');
  }
  const final = await disk(page);
  expect(final.files[final.localArticle]).toContain('元の本文');
  expect(JSON.parse(final.files['/config/settings.json']).external?.name).toBe(isMobile ? 'Notes' : undefined);
  expect(final.remoteOps.filter(op => !['identity', 'read', 'list', 'refresh'].includes(op))).toEqual([]);
});

test('保存先の切り替え直前の編集は端末内に残し、空のフォルダを空のまま開く', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'disabled');
  if (isMobile) {
    await page.evaluate(() => { window.pureTestDisk.shared = {}; });
    await connectPhone(page);
    await expect(page.locator('.home-empty')).toBeVisible();
    await expect(page.locator('.note-card')).toHaveCount(0);
    const selected = await disk(page);
    expect(selected.files[selected.localArticle]).toContain('元の本文');
    expect(selected.remoteOps).toContain('refresh');
    expect(selected.remoteOps.every(op => ['list', 'identity', 'refresh'].includes(op))).toBe(true);
    return;
  }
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
  expect(selected.remoteOps.every(op => ['list', 'identity', 'refresh'].includes(op))).toBe(true);
  await settings(page);
  await button(page, '解除して端末内に戻す').click();
  await button(page, '端末の記事').click();
  await expect(editor).toContainText('切替直前の下書き');
});

test('外部の保存に失敗した下書きを再起動と保存先の切り替え後に回復できる', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'enabled');
  if (isMobile) await connectPhone(page);
  else {
    await settings(page);
    await page.evaluate(() => { window.pureTestDisk.picker = 'choose'; });
    await page.getByText('外部フォルダ', { exact: true }).click();
    await button(page, 'フォルダを選ぶ').click();
    await button(page, 'このフォルダを開く').click();
  }
  await button(page, '共有の記事').click();
  const editor = page.getByRole('textbox', { name: 'ノート本文' });
  await expect(editor).toContainText('共有の本文');
  await editor.fill('# 共有の記事\n\n未反映の編集');
  await editor.press('Meta+s');
  await expect.poll(async () => (await disk(page)).remoteOps).toContain('write');
  await settings(page);
  await expect(page.locator('.folder-settings')).toContainText('未反映 1 件');
  if (isMobile) {
    await page.evaluate(() => { window.pureTestDisk.picker = 'other'; });
    await button(page, 'フォルダを変更').click();
    await button(page, 'このフォルダを開く').click();
    await expect(page.locator('.home-empty')).toBeVisible();
    await page.reload();
    await expect(page.locator('.home-empty')).toBeVisible();
  } else {
    await button(page, '解除して端末内に戻す').click();
    await expect(page.locator('.note-title')).toHaveText('端末の記事');
    await page.reload();
    await expect(page.locator('.note-title')).toHaveText('端末の記事');
  }
  await settings(page);
  await page.locator('.folder-record summary').filter({ hasText: '以前の保存先' }).click();
  await button(page, '元のフォルダを開く').click();
  await button(page, '共有の記事').click();
  await expect(editor).toContainText('未反映の編集');
  const result = await disk(page);
  expect(Object.values(result.shared)[0]).toContain('共有の本文');
  expect(result.files[result.localArticle]).toContain('元の本文');
});

test('Mac の移行中断後は再試行、iPhone の旧版ファイルは明示操作で書き出す', async ({ page, isMobile }) => {
  await start(page, !!isMobile, 'enabled');
  if (isMobile) {
    await page.evaluate(() => {
      const d = window.pureTestDisk;
      d.files[d.localArticle] += '\n![](assets/sample.webp)';
      d.files['/sandbox/Documents/Notes/assets/sample.webp'] = 'image contents';
      localStorage.setItem('pure-recovery:/previous-sandbox/Documents/Notes:途中.md', '# 途中\n\n保存前の本文');
    });
    const before = await disk(page);
    await connectPhone(page);
    await settings(page);
    await expectFolderOnly(page);
    await page.getByText('旧版のファイルを書き出す').click();
    await button(page, before.localArticle.split('/').pop() + ' を書き出す').click();
    await expect.poll(async () => (await disk(page)).exported).toEqual({ name: before.localArticle.split('/').pop(), data: before.files[before.localArticle] });
    await button(page, 'assets/sample.webp を書き出す').click();
    await expect.poll(async () => (await disk(page)).exported).toEqual({ name: 'sample.webp', data: 'image contents' });
    await page.locator('.folder-record summary').filter({ hasText: '端末の下書き' }).click();
    await expect(page.locator('.folder-record pre')).toContainText('保存前の本文');
    await button(page, '書き出す').click();
    await expect.poll(async () => (await disk(page)).exported?.data).toContain('保存前の本文');
    expect(await page.evaluate(() => localStorage.getItem('pure-recovery:/previous-sandbox/Documents/Notes:途中.md'))).toContain('保存前の本文');
    const after = await disk(page);
    expect(after.directories?.some(dir => dir.startsWith('/sandbox/Documents/Notes'))).toBe(false);
    expect(after.files[before.localArticle]).toBe(before.files[before.localArticle]);
    expect(after.remoteOps).not.toContain('write');
    expect(after.shared).toEqual(before.shared);
    return;
  }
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
