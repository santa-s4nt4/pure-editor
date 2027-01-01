import { expect, test, type Page } from '@playwright/test';

async function openNote(page: Page, body: string) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
    });
  });
  await page.goto('/');
  await expect(page.locator('.writing-surface')).toHaveAttribute('aria-busy', 'false');
  await page.keyboard.press('Meta+n');
  const editor = page.getByRole('textbox', { name: 'ノート本文' });
  await editor.fill('# サンプル\n\n' + body + '\n\n本文');
  await editor.press('Meta+ArrowDown');
  return editor;
}

test('Zsh と Python の言語名と配色が明暗両方で読め、コードだけをコピーできる', async ({ page, isMobile }) => {
  const python = 'def greet(name):\n    # 見出しではない\n    return "Hi" * 2  ';
  await openNote(page, ['```zsh', 'echo "$HOME"', '```', '', '~~~py', python, '~~~'].join('\n'));
  await expect(page.locator('.cm-language-label')).toHaveText(['Zsh', 'Python']);
  await expect(page.locator('.cm-heading-line')).toHaveCount(1);
  await expect(page.locator('.cm-syntax-function').first()).toHaveText('echo');
  await expect(page.locator('.cm-syntax-keyword')).toHaveText(['def', 'return']);
  await expect(page.locator('.cm-syntax-comment')).toHaveText('# 見出しではない');
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    const colors = await page.locator('.cm-code-body [class*="cm-syntax-"]').evaluateAll(nodes =>
      nodes.map(node => getComputedStyle(node).color));
    expect(new Set(colors).size).toBeGreaterThanOrEqual(6);
  }
  const copy = page.getByRole('button', { name: 'コードをコピー' }).last();
  if (isMobile) await copy.tap(); else await copy.click();
  await expect(page.locator('body')).toHaveAttribute('data-copied', python);
  await expect(page.getByRole('button', { name: 'コピーしました' })).toBeVisible();
});

test('言語名を押して種類だけを変更し、編集した最新の内容をコピーできる', async ({ page, isMobile }) => {
  await openNote(page, ['```mystery title=sample', 'return 42', '```', '', '```', 'x'.repeat(160), '```'].join('\n'));
  const labels = page.locator('.cm-language-label');
  await expect(labels).toHaveText(['mystery', 'Plain text']);
  await expect(page.locator('.cm-syntax-keyword')).toHaveCount(0);
  expect(await page.locator('.cm-scroller').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  if (isMobile) await labels.first().tap(); else await labels.first().click();
  await page.keyboard.insertText('python');
  await expect(page.locator('.cm-code-header').first()).toHaveText('```python title=sample');
  await page.keyboard.press('ArrowDown');
  await expect(labels.first()).toHaveText('Python');
  await expect(page.locator('.cm-syntax-keyword')).toHaveText('return');
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('3');
  await page.locator('.cm-copy-code').first().click();
  await expect(page.locator('body')).toHaveAttribute('data-copied', 'return 43');
  await labels.last().click();
  await page.keyboard.insertText('zsh');
  await page.keyboard.press('ArrowDown');
  await expect(labels.last()).toHaveText('Zsh');
});

test('コード中の入力や貼り付けをタグ、画像、動画、表に変換しない', async ({ page }) => {
  const editor = await openNote(page, ['```text', 'items', '![画像](a.png)', '|a|b|', '|---|---|', '|c|d|', '```'].join('\n'));
  const first = page.locator('.cm-code-body').first();
  await first.click();
  await page.keyboard.press('End');
  await page.keyboard.type('[');
  await expect(first).toHaveText('items[');
  await page.keyboard.press('Shift+ArrowLeft');
  await editor.evaluate(el => {
    const data = new DataTransfer();
    data.items.add(new File(['x'], 'img.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(first).toHaveText('items[');
  await page.keyboard.press('ArrowRight');
  await editor.evaluate(el => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://youtu.be/abcdefghijk');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(first).toHaveText('items[https://youtu.be/abcdefghijk');
  await expect(page.locator('.cm-embed-image, .cm-embed-video, .cm-table-preview, .tag-suggestions')).toHaveCount(0);
});
