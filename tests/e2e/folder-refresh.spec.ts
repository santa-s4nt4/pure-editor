import { expect, test, type Page } from '@playwright/test';
import { button, disk, settings, start } from './folder-fixture';

async function selectFolder(page: Page, mobile: boolean, shared: Record<string, string>) {
  await start(page, mobile, 'new');
  await page.evaluate(shared => {
    const state = window.pureTestDisk;
    state.picker = 'choose'; state.shared = shared;
    state.stamps = Object.fromEntries(Object.keys(shared).map(key => [key, 'original']));
  }, shared);
  if (!mobile) {
    await settings(page);
    await page.getByText('外部フォルダ', { exact: true }).click();
  }
  await button(page, 'フォルダを選ぶ').click();
  if (!mobile) await button(page, 'このフォルダを開く').click();
  await expect(button(page, 'フォルダを再読み込み')).toBeVisible();
}

test('古い一覧の後から届く更新と遅れた記事を、選び直さず表示する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '日記.md': '# 日記\n\n昨日' });
  await button(page, '日記').click();
  await expect(page.locator('.cm-content')).toContainText('昨日');
  await page.evaluate(() => {
    const state = window.pureTestDisk;
    state.shared['日記.md'] = '# 日記\n\n今日';
    window.dispatchEvent(new Event('online'));
  });
  await expect(page.locator('.cm-content')).toContainText('今日');
  await page.keyboard.press('Meta+Shift+ArrowLeft');
  await expect(button(page, '日記')).toBeVisible();
  await page.evaluate(() => {
    const state = window.pureTestDisk;
    state.shared['日記.md'] = '# 改題した日記\n\n[今日]';
    state.stamps!['日記.md'] = 'v2';
    state.shared['新着.md'] = '# 新着';
  });
  await page.clock.fastForward(11000);
  await expect(button(page, '新着')).toBeVisible();
  await expect(button(page, '改題した日記')).toBeVisible();
  await page.evaluate(() => {
    const state = window.pureTestDisk;
    state.partial = true; delete state.shared['日記.md'];
    state.shared['新着2.md'] = '# 新着2';
  });
  await button(page, 'フォルダを再読み込み').click();
  await expect(button(page, '新着2')).toBeVisible();
  await expect(button(page, '改題した日記')).toBeVisible();
  const state = await disk(page);
  expect(state.commands.filter(cmd => cmd === 'folder_pick' || cmd === 'plugin:dialog|open')).toHaveLength(1);
  expect(state.remoteOps).not.toContain('write');
});

test('クラウド画像が遅れて届いたら記事を開いたまま再取得でき、スクロール後も表示する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '写真.md': '# 写真\n\n![](assets/test.webp)\n\n' + '段落\n'.repeat(300), 'assets/test.webp': '' });
  await page.evaluate(() => { window.pureTestDisk.imageData = { 'assets/test.webp': '' }; });
  await button(page, '写真').click();
  await expect(button(page, '画像を再読み込み')).toBeVisible();
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 56; canvas.height = 30;
    window.pureTestDisk.imageData!['assets/test.webp'] = canvas.toDataURL('image/webp').split(',')[1];
  });
  await page.clock.fastForward(1600);
  const image = page.locator('.cm-embed-image img');
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(56);
  const scroller = page.locator('.cm-scroller');
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(image).toHaveCount(0);
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await expect(image).toBeVisible();
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 85; canvas.height = 30;
    const state = window.pureTestDisk;
    state.imageData!['assets/test.webp'] = canvas.toDataURL('image/webp').split(',')[1];
    state.stamps!['assets/test.webp'] = 'v2';
    window.dispatchEvent(new Event('online'));
  });
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(85);
});
