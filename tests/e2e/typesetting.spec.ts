import { expect, test } from '@playwright/test';

test('混植のアキは表示だけに適用し、コードとコピー・保存する Markdown を保つ', async ({ page }) => {
  const title = '風景とWebの手ざわり <b>記録</b>';
  const text = ['# ' + title, '', '和Web文と東京・京都。', '', '~~~zsh', 'echo "和Web文"', '~~~', '', '続き'].join('\n');
  await page.goto('/');
  await expect(page.locator('.writing-surface')).toHaveAttribute('aria-busy', 'false');
  await page.keyboard.press('Meta+n');
  const editor = page.getByRole('textbox', { name: 'ノート本文' });
  await editor.fill(text);
  await editor.press('Meta+ArrowDown');
  await expect(page.locator('.cm-article-title')).toHaveText(title);
  const body = page.locator('.cm-line').filter({ hasText: '東京・京都' });
  await expect(body.locator('.palt-latin')).toHaveText('Web');
  const margins = await body.locator('[class*="palt-"]').evaluateAll(elements =>
    elements.map(el => parseFloat(getComputedStyle(el).marginInlineEnd)));
  expect(margins[0]).toBeGreaterThan(0);
  expect(margins).toEqual([margins[0], margins[0], margins[0] / 2, margins[0] / 2]);
  await expect(page.locator('.cm-code-body [class*="palt-"]')).toHaveCount(0);
  await editor.press('Meta+a');
  const copied = await editor.evaluate(el => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData('text/plain');
  });
  expect(copied).toBe(text);

  await page.keyboard.press('Meta+s');
  await expect(page.getByText('保存しました。', { exact: true })).toBeVisible();
  await page.reload();
  const button = page.getByRole('button', { name: title, exact: true });
  await expect(button.locator('.palt-latin').first()).toHaveText('Web');
  await expect(button.locator('b')).toHaveCount(0);
  await button.click();
  await expect(body).toHaveText('和Web文と東京・京都。');
});
