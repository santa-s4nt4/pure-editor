import { expect, test } from '@playwright/test';

test('空の箇条書き・本文・折り返し・見出しでカーソルを文字と同じ高さにそろえる', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.writing-surface')).toHaveAttribute('aria-busy', 'false');
  await page.keyboard.press('Meta+n');
  const editor = page.getByRole('textbox', { name: 'ノート本文' });
  const wrapped = '- ' + '折り返しを確認する。'.repeat(12);
  for (const text of ['# 見出し', '## 小見出し', '### 節', '本文', '', '  - ', '- [ ] ', wrapped]) {
    await editor.fill('# カーソル\n\n' + text);
    await editor.press('Meta+ArrowDown');
    await expect.poll(() => page.locator('.cm-cursor-primary').evaluate(cursor => {
      const line = document.querySelector('.cm-line:last-child')!;
      const box = line.getBoundingClientRect(), rect = cursor.getBoundingClientRect();
      const style = getComputedStyle(line), ink = getComputedStyle(cursor, '::before');
      const lineHeight = parseFloat(style.lineHeight), height = parseFloat(ink.height);
      const center = rect.top + parseFloat(ink.top) + new DOMMatrix(ink.transform).m42 + height / 2;
      return {
        visible: parseFloat(ink.borderLeftWidth) > 0 && getComputedStyle(cursor).borderLeftWidth === '0px',
        sized: Math.abs(height - parseFloat(style.fontSize)) < 0.1,
        centered: Math.abs(center - (box.bottom - lineHeight / 2)) < 1.5,
        wrapped: box.height > lineHeight * 1.5,
      };
    }), { message: text }).toEqual({ visible: true, sized: true, centered: true, wrapped: text === wrapped });
  }
});
