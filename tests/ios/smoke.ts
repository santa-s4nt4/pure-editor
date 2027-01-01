import { installProvider } from './provider';

// Run inside an iPhone WKWebView with the exact frontend destined for the IPA.
// The test never accesses a real account, app container or external folder.
const first = 'UklGRkwAAABXRUJQVlA4IEAAAACQAwCdASo0ACIAPm02mEkkIyKhIqgAgA2JZwB2AAAqNMY4fBmAAP75Hdv//kB//kB//kB//ID//iF3sgMAAAAA';
const second = 'UklGRlAAAABXRUJQVlA4IEQAAADwAwCdASpRACIAPm02mEkkIyKhIcgAgA2JaQB2AAAd4L8VWNB7suAAAP75Hdv//kB//kB//kB//ID//iF3sgMAAAAAAA==';
const element = (selector: string) => document.querySelector<HTMLElement>(selector);
async function until(label: string, check: () => unknown) {
  const deadline = performance.now() + 15_000;
  while (!check()) {
    if (performance.now() > deadline) {
      const alert = element('[role="alert"]')?.textContent;
      throw new Error(label + ' timed out. ' + (alert || window.pureTestDisk.remoteOps.slice(-8).join(', ')));
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
async function click(selector: string) {
  await until(selector, () => element(selector + ':enabled'));
  element(selector)!.click();
}
async function test() {
  installProvider({ mobile: true, initial: 'new' });
  const disk = window.pureTestDisk;
  const article = '日記.md', photo = 'assets/test.webp';
  const note = (text: string) => '# 日記\n\n' + text + '\n\n![](' + photo + ')';
  disk.picker = 'choose';
  disk.shared = { [article]: note('昨日'), [photo]: '' };
  disk.imageData = { [photo]: '' };
  const width = () => document.querySelector<HTMLImageElement>('.cm-embed-image img')?.naturalWidth;
  const body = () => element('.cm-content')?.textContent;
  await click('.folder-start button');
  await until('iOS resume listener', () => window.resumePure);
  await click('.note-title');
  await until('pending download', () => body()?.includes('昨日') && element('.image-retry:enabled'));
  disk.imageData[photo] = first;
  await until('WebP retry', () => width() === 52);
  disk.shared[article] = note('今日');
  disk.imageData[photo] = second;
  window.resumePure();
  await until('article and image with unchanged timestamps', () => body()?.includes('今日') && width() === 81);
  disk.shared[article] = note('明日');
  await click('.palette-trigger');
  await click('.article-reload');
  await until('manual refresh', () => body()?.includes('明日'));
  // Files may return the previous revision once before making the images
  // and the changed body available. No new resume event or picker is needed.
  const reads = disk.remoteOps.length;
  await click('.palette-trigger');
  await click('.article-reload');
  await until('previous revision', () => disk.remoteOps.slice(reads).includes('read') &&
    element('.folder-refresh')?.getAttribute('aria-busy') === 'false');
  const photos = Array.from({ length: 5 }, (_, i) => 'assets/photo' + i + '.webp');
  photos.forEach((name, i) => { disk.imageData![name] = i % 2 ? second : first; });
  disk.shared[article] = '# 日記\n\n追記\n\n' + photos.map(name => '![](' + name + ')').join('\n\n');
  await until('delayed revision and five images', () => body()?.includes('追記') &&
    Array.from(document.querySelectorAll<HTMLImageElement>('.cm-embed-image img'), img => img.naturalWidth)
      .join(',') === '52,81,52,81,52');
  await click('.palette-trigger');
  await click('.palette-home');
  await until('home', () => element('.note-title'));
  disk.shared['新着.md'] = '# 新着';
  window.resumePure();
  await until('new article', () => document.querySelectorAll('.note-title').length === 2);
  if (disk.commands.filter(command => command === 'folder_pick').length !== 1 ||
      disk.remoteOps.some(operation => ['write', 'remove'].includes(operation))) {
    throw new Error('Unexpected folder selection or write during refresh');
  }
}

const finish = (message: string) => (window as any).webkit.messageHandlers.smoke.postMessage(message);
void test().then(() => finish('ok'), error => finish(String(error)));
