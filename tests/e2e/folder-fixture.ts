import { expect, type Page } from '@playwright/test';
import { installProvider, type Start } from '../ios/provider';

export async function start(page: Page, mobile: boolean, initial: Start) {
  await page.clock.install();
  await page.route('**/*', route => {
    if (new URL(route.request().url()).hostname === '127.0.0.1') return route.continue();
    throw new Error('A native fixture attempted a network request');
  });
  await page.addInitScript(installProvider, { mobile, initial });
  await page.goto('/');
  if (mobile) await expect(button(page, 'フォルダを選ぶ')).toBeVisible();
  else await expect(page.locator('.note-title')).toHaveText('端末の記事');
}

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const disk = (page: Page) => page.evaluate(() => window.pureTestDisk);
export async function settings(page: Page) {
  await page.keyboard.press('Meta+,');
  await expect(page.locator('form.settings')).toBeVisible();
  await expect(page.locator('form.settings')).not.toContainText(/Cloudflare|R2|Access Key|Bucket Name|Endpoint URL/);
}
