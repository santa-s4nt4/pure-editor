import { expect, test } from '@playwright/test';

test('iPhone では記事一覧を分割表示し、未表示のノートも検索・履歴移動できる', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'iPhone の記事一覧');
  await page.goto('/');
  await expect(page.locator('.writing-surface')).toHaveAttribute('aria-busy', 'false');
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('pure-notes');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      const store = tx.objectStore('files'), now = Date.now() + 1000;
      for (let i = 0; i < 160; i++) {
        const title = '日記' + String(i).padStart(3, '0');
        const path = title + '--' + crypto.randomUUID().replaceAll('-', '') + '.md';
        store.put({ path, bytes: new TextEncoder().encode('# ' + title + '\n\n[メモ]'), updatedAt: now - i });
      }
    });
    db.close();
  });
  await page.reload();
  const cards = page.locator('.note-card');
  await expect(cards.first()).toContainText('日記000');
  const initial = await cards.count();
  expect(initial).toBeLessThan(160);
  const options = page.locator('.palette-option');
  await expect(options).toHaveCount(0);
  const search = page.getByRole('searchbox');
  await search.fill('日記159');
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('日記159');
  await search.fill('');
  const home = page.locator('.home-scroll');
  await home.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => cards.count()).toBeGreaterThan(initial);
  const later = cards.nth(initial).locator('.note-title');
  await later.scrollIntoViewIfNeeded();
  const scroll = await home.evaluate(el => el.scrollTop);
  await later.tap();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.keyboard.press('Meta+Shift+ArrowLeft');
  await expect(later).toBeInViewport();
  await expect.poll(() => home.evaluate(el => el.scrollTop)).toBeCloseTo(scroll, 0);

  await page.getByRole('button', { name: 'ノートを開く', exact: true }).tap();
  const input = page.getByRole('combobox');
  await expect(input).toBeVisible();
  expect(await options.count()).toBeLessThan(160);
  await page.locator('.palette-results').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => options.count()).toBeGreaterThan(initial);
  await input.fill('日記159');
  await input.press('Enter');
  await expect(page).toHaveTitle('日記159 — pure');
  await expect(options).toHaveCount(0);
});
