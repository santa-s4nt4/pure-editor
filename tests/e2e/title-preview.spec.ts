import { expect, test, type Page } from '@playwright/test';

async function seed(page: Page) {
  await page.goto('/');
  await expect(page.locator('.writing-surface')).toHaveAttribute('aria-busy', 'false');
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('pure-notes');
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    });
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#346597'; ctx.fillRect(0, 0, 640, 360);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), 'image/webp'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      const store = tx.objectStore('files');
      store.put({ path: 'assets/test.webp', bytes, updatedAt: Date.now() });
      for (const [title, content] of [
        ['写真', '- ![](assets/test.webp)\n\n![](assets/none.webp)'],
        ['文章だけ', '写真はありません。'],
        ['映像', '[https://vimeo.com/123456]\n![](assets/test.webp)'],
        ['動画', 'https://youtu.be/M7lc1UVf-VE\n![](assets/test.webp)'],
      ]) {
        const path = title + '--' + crypto.randomUUID().replaceAll('-', '') + '.md';
        const body = '# ' + title + '\n\n[作品]\n\n' + content;
        store.put({ path, bytes: new TextEncoder().encode(body), updatedAt: Date.now() });
      }
    });
    db.close();
  });
  await page.reload();
  await expect(page.locator('.note-title').filter({ hasText: '写真' })).toBeVisible();
}

async function checkPreview(page: Page) {
  const preview = page.locator('.title-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toHaveCSS('opacity', '0.36');
  await expect(preview).toHaveCSS('pointer-events', 'none');
  await expect(preview).toHaveCSS('z-index', '-1');
  await expect.poll(() => preview.evaluate(element => {
    const box = element.getBoundingClientRect();
    return Math.max(Math.abs(box.x + box.width / 2 - innerWidth / 2), Math.abs(box.y + box.height / 2 - innerHeight / 2));
  })).toBeLessThan(1);
}

test('一覧、タグ、パレットの背面にプレビューを表示し、本文と目次では表示しない', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hover 操作');
  await seed(page);
  const preview = page.locator('.title-preview');
  const title = page.getByRole('button', { name: '写真', exact: true });
  await title.hover();
  await checkPreview(page);
  await expect(preview).toHaveJSProperty('naturalWidth', 640);
  await page.getByRole('button', { name: '文章だけ', exact: true }).hover();
  await expect(preview).toHaveCount(0);
  await page.locator('.note-tags button').first().click();
  await expect(page.locator('.home-heading h1')).toHaveText('作品');
  await title.hover(); await checkPreview(page);
  await page.keyboard.press('Meta+l');
  await expect(preview).toHaveCount(0);
  await page.locator('.option-name').filter({ hasText: /^写真$/ }).hover();
  await checkPreview(page);
  await expect(page.locator('dialog .title-preview')).toHaveCount(1);
  await page.locator('.option-name').filter({ hasText: /^写真$/ }).click();
  await expect(preview).toHaveCount(0);
  await page.locator('.cm-article-title .cm-heading-1').first().hover();
  await page.waitForTimeout(250); // Wait beyond the hover delay for both non-preview targets.
  await expect(preview).toHaveCount(0);
  await page.locator('.outline-trigger').hover({ position: { x: 2, y: 15 } });
  await page.locator('.outline-heading').filter({ hasText: '写真' }).hover();
  await page.waitForTimeout(250);
  await expect(preview).toHaveCount(0);
});

test('一覧の画像がフェードイン・アウトし、視差効果を減らす設定では即時に切り替わる', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hover 操作');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await seed(page);
  await page.evaluate(() => {
    document.addEventListener('transitionrun', event => {
      const image = event.target;
      if (event.propertyName === 'opacity' && image instanceof HTMLImageElement && image.matches('.title-preview')) {
        document.body.dataset.previewFade = image.classList.contains('is-visible') ? 'in' : 'out';
      }
    });
  });
  const title = page.getByRole('button', { name: '写真', exact: true });
  const preview = page.locator('.title-preview');
  await title.hover();
  await checkPreview(page);
  await expect(page.locator('body')).toHaveAttribute('data-preview-fade', 'in');
  await page.mouse.move(10, 10);
  await expect(page.locator('body')).toHaveAttribute('data-preview-fade', 'out');
  await expect(preview).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await title.hover();
  await checkPreview(page);
  await expect(preview).toHaveCSS('transition-duration', '0s');
  await page.mouse.move(10, 10);
  await expect(preview).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-preview-fade', 'out');
});

test('動画のサムネイルだけを出し、遅れた Vimeo 応答で別記事の表示を上書きしない', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hover 操作');
  const source = 'https://i.vimeocdn.com/video/test.jpg';
  await page.route('https://i.vimeocdn.com/**', route => route.fulfill({ path: 'public/pure.png' }));
  await page.route('https://i.ytimg.com/**', route => route.fulfill({ path: 'public/pure.png' }));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route('https://vimeo.com/api/oembed.json*', async route => {
    if (++requests === 1) await pending;
    await route.fulfill({ json: { thumbnail_url: source }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await seed(page);
  expect(requests).toBe(0);
  const preview = page.locator('.title-preview');
  const vimeo = page.getByRole('button', { name: '映像', exact: true });
  await vimeo.hover();
  await expect.poll(() => requests).toBe(1);
  await page.getByRole('button', { name: '動画', exact: true }).hover();
  await checkPreview(page);
  release();
  await expect(preview).toHaveAttribute('src', 'https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg');
  await vimeo.hover();
  await expect(preview).toHaveAttribute('src', source);
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('記事の画像を拡大し、画像の外や Esc で閉じても記事の内容や位置を維持する', async ({ page, isMobile }) => {
  await seed(page);
  await page.getByRole('button', { name: '写真', exact: true }).click();
  const original = page.locator('.cm-embed-image img');
  await expect(original).toBeVisible();
  const scroller = page.locator('.cm-scroller');
  const position = await scroller.evaluate(el => el.scrollTop);
  const width = (await original.boundingBox())!.width;
  const viewer = page.getByRole('dialog', { name: '画像の拡大表示' });
  const photo = viewer.locator('img');
  if (isMobile) await original.tap(); else await original.click();
  await expect(viewer).toBeVisible();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    const [red, green, blue, alpha] = await viewer.evaluate(el => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.fillStyle = getComputedStyle(el, '::backdrop').backgroundColor;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    });
    const paper = colorScheme === 'light' ? [255, 255, 255] : [70, 71, 75];
    [red, green, blue].forEach((channel, i) => expect(Math.abs(channel - paper[i])).toBeLessThanOrEqual(2));
    expect(alpha / 255).toBeCloseTo(0.68, 2);
  }
  await expect(photo).toHaveJSProperty('naturalWidth', 640);
  const fit = (await photo.boundingBox())!;
  expect(fit.width).toBeGreaterThan(width);
  expect(fit.width / fit.height).toBeCloseTo(16 / 9, 2);
  if (isMobile) await photo.tap(); else await photo.click();
  await expect.poll(async () => (await photo.boundingBox())!.width).toBeGreaterThan(fit.width * 1.9);
  if (!isMobile) {
    const left = await viewer.evaluate(el => el.scrollLeft);
    await page.mouse.move(600, 450); await page.mouse.down();
    await page.mouse.move(500, 450, { steps: 5 }); await page.mouse.up();
    expect(await viewer.evaluate(el => el.scrollLeft)).toBeGreaterThan(left);
  }
  await page.mouse.click(8, 8);
  await expect(viewer).toHaveCount(0);
  await expect(page.locator('.cm-content')).not.toContainText('![]');
  expect(await scroller.evaluate(el => el.scrollTop)).toBe(position);
  await original.click();
  await expect(viewer).toBeVisible();
  expect((await photo.boundingBox())!.width).toBeCloseTo(fit.width);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(original).toBeVisible();
});

test('ピンチの中心を保って画像だけを拡大縮小し、閉じると操作を解放する', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Mac のトラックパッド操作');
  await seed(page);
  await page.getByRole('button', { name: '写真', exact: true }).click();
  const original = page.locator('.cm-embed-image img');
  await expect(original).toHaveJSProperty('naturalWidth', 640);
  const width = (await original.boundingBox())!.width;
  await original.click();
  const photo = page.locator('.image-viewer img');
  await expect(photo).toBeVisible();
  const fit = (await photo.boundingBox())!;
  const point = { clientX: fit.x + fit.width * 0.35, clientY: fit.y + fit.height * 0.45 };
  const gesture = (type: string, scale: number) => photo.evaluate((el, params) => {
    const event = new Event(params.type, { cancelable: true, bubbles: true });
    return !el.dispatchEvent(Object.assign(event, params.point, { scale: params.scale }));
  }, { type, scale, point });
  const wheel = (deltaY: number) => page.evaluate(({ deltaY, point }) => !window.dispatchEvent(
    new WheelEvent('wheel', { ...point, deltaY, ctrlKey: true, cancelable: true })
  ), { deltaY, point });
  expect(await gesture('gesturestart', 1)).toBe(true);
  expect(await gesture('gesturechange', 1.5)).toBe(true);
  expect(await gesture('gesturechange', 2.25)).toBe(true);
  expect(await gesture('gestureend', 2.25)).toBe(true);
  const zoomed = (await photo.boundingBox())!;
  expect(zoomed.width / fit.width).toBeCloseTo(2.25, 2);
  expect((point.clientX - zoomed.x) / zoomed.width).toBeCloseTo(0.35, 2);
  expect((point.clientY - zoomed.y) / zoomed.height).toBeCloseTo(0.45, 2);
  await gesture('gesturestart', 1);
  await gesture('gesturechange', 0.8);
  await gesture('gestureend', 0.8);
  expect((await photo.boundingBox())!.width / fit.width).toBeCloseTo(1.8, 2);
  expect(await wheel(-500)).toBe(true);
  expect((await photo.boundingBox())!.width / fit.width).toBeCloseTo(6, 2);
  expect(await wheel(500)).toBe(true);
  expect((await photo.boundingBox())!.width / fit.width).toBeCloseTo(1, 2);
  await page.keyboard.press('Escape');
  await expect(photo).toHaveCount(0);
  expect(await wheel(-50)).toBe(false);
  expect((await original.boundingBox())!.width).toBeCloseTo(width);
});
