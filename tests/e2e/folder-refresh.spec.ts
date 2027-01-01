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
  if (mobile) await page.waitForFunction(() => typeof window.resumePure === 'function');
}

async function reloadArticle(page: Page, mobile: boolean) {
  if (!mobile) return page.keyboard.press('Meta+r');
  await button(page, 'ノートを開く').click();
  await button(page, 'この記事を再読み込み').click();
  await expect(page.locator('.palette')).toBeHidden();
}

async function setImage(page: Page, width: number, stall = false) {
  await page.evaluate(({ width, stall }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = 30;
    window.pureTestDisk.imageData = { 'assets/test.webp': canvas.toDataURL('image/webp').split(',')[1] };
    window.pureTestDisk.stallImage = stall;
  }, { width, stall });
}

test('一覧の ⌘ R と iPhone の復帰で、日時が変わらない記事の改題と新着を検索中にも反映する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '記録.md': '# 記事の初版\n\n[初版]' });
  await button(page, 'フォルダを再読み込み').click();
  await expect(button(page, '記事の初版')).toBeVisible();
  const search = page.getByRole('searchbox', { name: '記事を探す' });
  await search.fill('記事');
  await page.evaluate(() => {
    const { shared } = window.pureTestDisk;
    shared['記録.md'] = '# 記事の改訂\n\n[改訂]';
    shared['新着記事.md'] = '# 新着記事';
  });
  if (isMobile) await page.evaluate(() => window.resumePure());
  else await page.keyboard.press('Meta+r');
  await expect(button(page, '記事の改訂')).toBeVisible();
  await expect(button(page, '新着記事')).toBeVisible();
  await expect(button(page, '記事の初版')).toHaveCount(0);
  await expect(search).toHaveValue('記事');
  const state = await disk(page);
  expect(state.commands.filter(cmd => cmd === 'folder_pick' || cmd === 'plugin:dialog|open')).toHaveLength(1);
  expect(state.remoteOps).not.toContain('write');
});

test('記事の ⌘ R と iPhone のメニューはフォルダを走査せず同じ日時の本文を読み直す', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '日記.md': '# 日記\n\n昨日' });
  await button(page, '日記').click();
  const editor = page.locator('.cm-content');
  await expect(editor).toContainText('昨日');
  if (isMobile) {
    await page.evaluate(() => {
      window.pureTestDisk.shared['日記.md'] = '# 日記\n\n今日';
      window.resumePure();
    });
    await expect(editor).toContainText('今日');
  }
  // Drain both scheduled folder scans before measuring the manual request.
  await page.clock.fastForward(11_000);
  await expect(page.locator('.folder-refresh')).toHaveAttribute('aria-busy', 'false');
  const before = (await disk(page)).remoteOps.length;
  await page.evaluate(() => { window.pureTestDisk.shared['日記.md'] = '# 日記\n\n明日'; });
  await reloadArticle(page, !!isMobile);
  await expect(editor).toContainText('明日');
  const requests = (await disk(page)).remoteOps.slice(before);
  expect(requests).toContain('read');
  expect(requests.filter(op => ['list', 'refresh', 'write', 'remove'].includes(op))).toEqual([]);
});

test('古い一覧の取得中に届いた複数の更新要求をまとめ、完了直後に最新の一覧を取得する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '日記.md': '# 日記' });
  // Scheduled retries must not mask a lost request while the provider is busy.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  const before = (await disk(page)).remoteOps.length;
  await page.evaluate(() => {
    window.pureTestDisk.stallRefresh = true;
    window.dispatchEvent(new Event('online'));
  });
  await expect.poll(() => page.evaluate(() => typeof window.finishRefresh)).toBe('function');
  await page.evaluate(() => { window.pureTestDisk.shared['遅れて届いた記事.md'] = '# 遅れて届いた記事'; });
  if (isMobile) await page.evaluate(() => { window.resumePure(); window.resumePure(); });
  else { await page.keyboard.press('Meta+r'); await page.keyboard.press('Meta+r'); }
  await expect(button(page, '遅れて届いた記事')).toHaveCount(0);
  await page.evaluate(() => window.finishRefresh());
  await expect(button(page, '遅れて届いた記事')).toBeVisible();
  await expect(page.locator('.folder-refresh')).toHaveAttribute('aria-busy', 'false');
  expect((await disk(page)).remoteOps.slice(before).filter(op => op === 'refresh')).toHaveLength(2);
});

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
  await setImage(page, 56);
  await page.clock.fastForward(1600);
  const image = page.locator('.cm-embed-image img');
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(56);
  const scroller = page.locator('.cm-scroller');
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(image).toHaveCount(0);
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await expect(image).toBeVisible();
  await setImage(page, 85);
  await page.evaluate(() => {
    window.pureTestDisk.stamps!['assets/test.webp'] = 'v2';
    window.dispatchEvent(new Event('online'));
  });
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(85);
});

test('画像の取得中に記事を更新すると、古い応答の後に同じ日時の新しい画像を取得する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '写真.md': '# 写真\n\n![](assets/test.webp)', 'assets/test.webp': '' });
  await setImage(page, 56, true);
  await button(page, '写真').click();
  await page.waitForFunction(() => typeof window.finishImage === 'function');
  await setImage(page, 85);
  const before = (await disk(page)).remoteOps.length;
  await reloadArticle(page, !!isMobile);
  await expect.poll(async () => (await disk(page)).remoteOps.slice(before)).toContain('read');
  await page.evaluate(() => window.finishImage());
  await expect(page.locator('.cm-embed-image img')).toHaveJSProperty('naturalWidth', 85);
  await expect(button(page, '画像を再読み込み')).toHaveCount(0);
});

test('応答しない画像を再試行でき、タイムアウト後の古い応答で表示を巻き戻さない', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '写真.md': '# 写真\n\n![](assets/test.webp)', 'assets/test.webp': '' });
  // Start between the periodic scans to isolate the provider read timeout.
  await page.clock.fastForward(31_000);
  await expect(page.locator('.folder-refresh')).toHaveAttribute('aria-busy', 'false');
  await setImage(page, 56, true);
  await button(page, '写真').click();
  await page.waitForFunction(() => typeof window.finishImage === 'function');
  await page.clock.fastForward(25_100);
  const retry = button(page, '画像を再読み込み');
  await expect(retry).toBeEnabled();
  await setImage(page, 85);
  await retry.click();
  const image = page.locator('.cm-embed-image img');
  await expect(image).toHaveJSProperty('naturalWidth', 85);
  await page.evaluate(() => window.finishImage());
  await page.clock.fastForward(1_500);
  await expect(image).toHaveJSProperty('naturalWidth', 85);
  await expect(retry).toHaveCount(0);
});

test('一覧の取得が失敗しても復帰時に表示中の記事を再取得する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '日記.md': '# 日記\n\n昨日' });
  await button(page, '日記').click();
  await expect(page.locator('.cm-content')).toContainText('昨日');
  await page.evaluate(() => {
    window.pureTestDisk.listingOffline = true;
    window.pureTestDisk.shared['日記.md'] = '# 日記\n\n今日';
    if (window.resumePure) window.resumePure();
    else window.dispatchEvent(new Event('online'));
  });
  await expect(page.locator('.cm-content')).toContainText('今日');
  expect((await disk(page)).remoteOps).not.toContain('write');
});

test('再取得を待っている間に入力した文章は古い応答で消さない', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '日記.md': '# 日記\n\n昨日' });
  await button(page, '日記').click();
  const editor = page.locator('.cm-content');
  await expect(editor).toContainText('昨日');
  await page.evaluate(() => {
    window.pureTestDisk.shared['日記.md'] = '# 日記\n\n別端末';
    window.pureTestDisk.stallNote = true;
  });
  await reloadArticle(page, !!isMobile);
  await page.waitForFunction(() => typeof window.finishNote === 'function');
  await editor.fill('# 日記\n\n入力中の下書き');
  await page.evaluate(() => window.finishNote());
  await expect(page.locator('.folder-refresh')).toHaveAttribute('aria-busy', 'false');
  await expect(editor).toContainText('入力中の下書き');
  expect((await disk(page)).shared['日記.md']).toContain('別端末');
});

test('競合後の手動再読み込みで共有先の本文に切り替え、記事を増やさず下書きを保護する', async ({ page, isMobile }) => {
  const path = '日記--' + 'a'.repeat(32) + '.md';
  const remote = '# 日記\n\n別端末で確定した本文';
  await selectFolder(page, !!isMobile, { [path]: '# 日記\n\n元の本文' });
  await button(page, '日記').click();
  const editor = page.locator('.cm-content');
  await expect(editor).toContainText('元の本文');
  await editor.fill('# 日記\n\nこの端末の下書き');
  await page.evaluate(({ path, remote }) => { window.pureTestDisk.shared[path] = remote; }, { path, remote });
  await editor.press('Meta+s');
  await settings(page);
  const conflict = page.locator('.folder-record summary').filter({ hasText: '競合' });
  await expect(conflict).toHaveCount(1);
  await button(page, '閉じる').click();
  await expect(editor).toContainText('この端末の下書き');

  await reloadArticle(page, !!isMobile);
  await expect(editor).toContainText('別端末で確定した本文');
  await expect(editor).not.toContainText('この端末の下書き');
  await page.reload();
  await expect(page.locator('.note-title')).toHaveText(['日記']);
  await button(page, '日記').click();
  await expect(editor).toContainText('別端末で確定した本文');
  await settings(page);
  await conflict.click();
  await expect(page.locator('.folder-record pre')).toContainText('この端末の下書き');
  const state = await disk(page);
  expect(state.shared).toEqual({ [path]: remote });
  expect(state.remoteOps.filter(op => op === 'write' || op === 'remove')).toEqual([]);
});

test('手動再読み込みの1秒後に届いた同じ更新日時の本文を8秒以内に自動で反映する', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, { '日記.md': '# 日記\n\n昨日' });
  await button(page, '日記').click();
  const editor = page.locator('.cm-content');
  await expect(editor).toContainText('昨日');
  // Isolate the manual request from the scans scheduled on opening the folder.
  await page.clock.fastForward(11_000);
  const refresh = page.locator('.folder-refresh');
  await expect(refresh).toHaveAttribute('aria-busy', 'false');
  const before = (await disk(page)).remoteOps.length;
  await reloadArticle(page, !!isMobile);
  await expect.poll(async () => (await disk(page)).remoteOps.slice(before)).toContain('read');
  await expect(refresh).toHaveAttribute('aria-busy', 'false');
  await expect(editor).toContainText('昨日');
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  await page.evaluate(() => { window.pureTestDisk.shared['日記.md'] = '# 日記\n\n今日'; });
  await page.clock.runFor(7000);
  await expect(editor).toContainText('今日');
  expect((await disk(page)).remoteOps).not.toContain('write');
});

test('1枚の画像が取得待ちでも他の画像を先に表示し、取得後に元の順序で並べる', async ({ page, isMobile }) => {
  await selectFolder(page, !!isMobile, {
    '写真.md': '# 写真\n\n![朝](assets/a.webp)\n\n![昼](assets/b.webp)\n\n![夜](assets/c.webp)',
    'assets/a.webp': '', 'assets/b.webp': '', 'assets/c.webp': '',
  });
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.height = 30;
    window.pureTestDisk.imageData = Object.fromEntries(['a', 'b', 'c'].map((name, index) => {
      canvas.width = 50 + index;
      return ['assets/' + name + '.webp', canvas.toDataURL('image/webp').split(',')[1]];
    }));
    window.pureTestDisk.stallImage = true;
  });
  await button(page, '写真').click();
  await page.waitForFunction(() => typeof window.finishImage === 'function');
  const images = page.locator('.cm-embed-image img');
  await expect(images).toHaveCount(2);
  await page.evaluate(() => window.finishImage());
  await expect.poll(() => images.evaluateAll(nodes => nodes.map(node => (node as HTMLImageElement).naturalWidth))).toEqual([50, 51, 52]);
  await expect(button(page, '画像を再読み込み')).toHaveCount(0);
});
