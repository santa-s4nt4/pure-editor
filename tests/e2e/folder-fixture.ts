import { expect, type Page } from '@playwright/test';

// Exercise the real app with only in-memory IPC data. Persist the fake disk in
// sessionStorage to test relaunch without touching a machine's Tauri sandbox.
type Start = 'new' | 'enabled' | 'disabled';
interface Fixture {
  files: Record<string, string>;
  commands: string[];
  directories?: string[];
  shared: Record<string, string>;
  stamps?: Record<string, string>;
  imageData?: Record<string, string>;
  partial?: boolean;
  remoteOps: string[];
  picker: 'cancel' | 'choose' | 'other';
  inaccessible?: boolean;
  copyMode?: 'interrupt' | 'resume';
  revoked: boolean;
  localArticle: string;
  exported?: { name: string; data: string };
}
declare global { interface Window { pureTestDisk: Fixture } }

export async function start(page: Page, mobile: boolean, initial: Start) {
  await page.clock.install();
  await page.route('**/*', route => {
    if (new URL(route.request().url()).hostname === '127.0.0.1') return route.continue();
    throw new Error('A native fixture attempted a network request');
  });
  await page.addInitScript(({ mobile, initial }) => {
    const local = mobile || initial === 'new' ? '/sandbox/Documents/Notes' : '/Mac/Notes';
    const localArticle = local + '/端末の記事--' + '1'.repeat(32) + '.md';
    const files: Record<string, string> = mobile && initial === 'new' ? {} : { [localArticle]: '# 端末の記事\n\n元の本文' };
    if (initial !== 'new') files['/config/settings.json'] = JSON.stringify({
      folder: '/Mac/Notes', imagesFolder: '/Mac/Pictures', lastFile: localArticle.split('/').pop(),
      theme: 'dark', githubRepository: 'test/posts', githubBranch: 'main',
      syncEnabled: initial === 'enabled', endpoint: 'https://example.r2.cloudflarestorage.com',
      bucket: 'test', accessKeyId: 'test-id', secretAccessKey: 'test-secret',
    });
    const publication = { repository: 'test/posts', branch: 'main', visibility: 'public', revision: '11111111-1111-4111-8111-111111111111', parent: null };
    const shared = { ['共有の記事--' + '2'.repeat(32) + '.md']: '<!-- pure:publication ' + JSON.stringify(publication) + ' -->\n\n# 共有の記事\n\n共有の本文' };
    const disk: Fixture = JSON.parse(sessionStorage.getItem('fake-device') || 'null')
      ?? { files, shared, commands: [], remoteOps: [], picker: 'cancel', revoked: false, localArticle };
    window.pureTestDisk = disk;
    const persist = () => sessionStorage.setItem('fake-device', JSON.stringify(disk));
    window.addEventListener('pagehide', persist);
    const encode = (text: string) => new TextEncoder().encode(text);
    const root = mobile ? 'bookmark-test' : '/Dropbox/Notes';
    async function invoke(cmd: string, args: any, options?: any) {
      disk.commands.push(cmd);
      const path = args?.path;
      switch (cmd) {
        case 'plugin:path|resolve_directory': return args.directory === 13 ? '/config' : '/sandbox';
        case 'plugin:path|join': return args.paths.join('/');
        case 'plugin:fs|mkdir': (disk.directories ??= []).push(path); return;
        case 'plugin:fs|exists': return path in disk.files || Object.keys(disk.files).some(name => name.startsWith(path + '/'));
        case 'plugin:fs|read_dir': return Object.keys(disk.files)
          .filter(name => name.startsWith(path + '/') && !name.slice(path.length + 1).includes('/'))
          .map(name => ({ name: name.slice(path.length + 1), isFile: true }));
        case 'plugin:fs|stat':
          if (!(path in disk.files)) throw new Error('missing');
          return { size: disk.files[path].length, mtime: 1700000000000, ino: 1 };
        case 'plugin:fs|read_file':
        case 'plugin:fs|read_text_file':
          if (!(path in disk.files)) throw new Error('missing');
          return encode(disk.files[path]);
        case 'plugin:fs|write_file':
        case 'plugin:fs|write_text_file':
          disk.files[decodeURIComponent(options.headers.path)] = new TextDecoder().decode(args); return;
        case 'plugin:fs|rename':
          disk.files[args.newPath] = disk.files[args.oldPath]; delete disk.files[args.oldPath]; return;
        case 'plugin:fs|remove': delete disk.files[path]; return;
        case 'read_paper_auth': return '';
        case 'read_github_token': return 'fake-token';
        case 'double_click_interval': return 50;
        case 'plugin:event|listen': return 1;
        case 'plugin:event|unlisten':
        case 'plugin:window|set_theme':
        case 'plugin:window|set_title': return;
        case 'folder_export':
          if (!mobile) throw new Error('Unexpected export');
          disk.exported = { name: args.name, data: new TextDecoder().decode(Uint8Array.from(atob(args.data), c => c.charCodeAt(0))) };
          return true;
        case 'folder_pick':
        case 'plugin:dialog|open':
          if (disk.picker === 'cancel') return null;
          if (disk.picker === 'other') return { id: 'bookmark-other', name: 'Other' };
          return mobile ? { id: root, name: 'Notes' } : root;
        case 'validate_copy_roots':
          if (!disk.copyMode || mobile || args.notes !== local || args.images !== '/Mac/Pictures' || args.target !== root) throw new Error('Unexpected copy roots');
          return;
        case 'folder_io':
          disk.remoteOps.push(args.operation);
          const other = mobile && args.root === 'bookmark-other';
          if (disk.revoked || (args.root !== root && !other)) throw new Error('PURE_RECONNECT');
          if (args.operation === 'identity') return (other ? 'b' : 'a').repeat(64);
          if (disk.inaccessible) throw new Error('PURE_RECONNECT');
          if (args.operation === 'list' || args.operation === 'refresh') {
            const files = Object.keys(other ? {} : disk.shared).map(path => ({ path, updatedAt: 1700000000123, stamp: disk.stamps?.[path] }));
            return args.operation === 'refresh' ? { files, partial: !!disk.partial } : files;
          }
          if (args.operation === 'read' && disk.imageData && path in disk.imageData) {
            if (!disk.imageData[path]) throw new Error('PURE_DOWNLOAD');
            return disk.imageData[path];
          }
          if (args.operation === 'read') return path in disk.shared ? btoa(String.fromCharCode(...encode(disk.shared[path]))) : null;
          if (args.operation === 'write' && disk.copyMode) {
            if (path in disk.shared || args.expected !== 'absent') throw new Error('Unexpected overwrite');
            if (disk.copyMode === 'interrupt' && path.endsWith('.md')) throw new Error('Copy interrupted');
            disk.shared[path] = new TextDecoder().decode(Uint8Array.from(atob(args.data), c => c.charCodeAt(0)));
            return;
          }
          throw new Error('Read-only provider');
        default: throw new Error('Unexpected IPC ' + cmd);
      }
    }
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke, metadata: { currentWindow: { label: 'main' } }, transformCallback: () => 1 },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  }, { mobile, initial });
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
