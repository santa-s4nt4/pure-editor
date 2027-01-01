// Exercise the real app with only in-memory IPC data. Persist the fake disk in
// sessionStorage to test relaunch without touching a machine's Tauri sandbox.
export type Start = 'new' | 'enabled' | 'disabled';
interface Fixture {
  files: Record<string, string>;
  commands: string[];
  directories?: string[];
  shared: Record<string, string>;
  stamps?: Record<string, string>;
  imageData?: Record<string, string>;
  partial?: boolean;
  stallImage?: boolean;
  stallRefresh?: boolean;
  listingOffline?: boolean;
  stallNote?: boolean;
  binary?: Record<string, number[]>;
  remoteOps: string[];
  picker: 'cancel' | 'choose' | 'other';
  inaccessible?: boolean;
  copyMode?: 'interrupt' | 'resume';
  revoked: boolean;
  localArticle: string;
  exported?: { name: string; data: string };
}
declare global {
  interface Window {
    pureTestDisk: Fixture;
    resumePure(): void;
    finishImage(): void;
    finishRefresh(): void;
    finishNote(): void;
  }
}

export function installProvider({ mobile, initial }: { mobile: boolean; initial: Start }) {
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
  const callbacks = new Map<number, (event: unknown) => void>();
  function transformCallback(callback: (event: unknown) => void) {
    const id = callbacks.size + 1;
    callbacks.set(id, callback);
    return id;
  }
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
        return disk.binary?.[path] ? new Uint8Array(disk.binary[path]) : encode(disk.files[path]);
      case 'plugin:fs|write_file': {
        const key = decodeURIComponent(options.headers.path);
        (disk.binary ??= {})[key] = Array.from(args);
        disk.files[key] = new TextDecoder().decode(args);
        return;
      }
      case 'plugin:fs|write_text_file':
        disk.files[decodeURIComponent(options.headers.path)] = new TextDecoder().decode(args); return;
      case 'plugin:fs|rename':
        if (disk.binary?.[args.oldPath]) {
          disk.binary[args.newPath] = disk.binary[args.oldPath];
          delete disk.binary[args.oldPath];
        }
        disk.files[args.newPath] = disk.files[args.oldPath]; delete disk.files[args.oldPath]; return;
      case 'plugin:fs|remove': delete disk.files[path]; delete disk.binary?.[path]; return;
      case 'read_paper_auth': return '';
      case 'read_github_token': return 'fake-token';
      case 'double_click_interval': return 50;
      case 'plugin:event|listen':
        if (args.event === 'tauri://resumed') {
          window.resumePure = () => callbacks.get(args.handler)?.({ event: args.event, payload: null, id: 1 });
        }
        return 1;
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
          if (disk.listingOffline) throw new Error('PURE_DOWNLOAD');
          const files = Object.keys(other ? {} : disk.shared).map(path => ({ path, updatedAt: 1700000000123, stamp: disk.stamps?.[path] }));
          if (disk.stallRefresh && args.operation === 'refresh') {
            disk.stallRefresh = false;
            await new Promise<void>(resolve => { window.finishRefresh = resolve; });
          }
          return args.operation === 'refresh' ? { files, partial: !!disk.partial } : files;
        }
        if (args.operation === 'read' && disk.imageData && path in disk.imageData) {
          const image = disk.imageData[path];
          if (disk.stallImage) {
            disk.stallImage = false;
            await new Promise<void>(resolve => { window.finishImage = resolve; });
          }
          if (!image) throw new Error('PURE_DOWNLOAD');
          return image;
        }
        if (args.operation === 'read' && disk.stallNote) {
          disk.stallNote = false;
          await new Promise<void>(resolve => { window.finishNote = resolve; });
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
    __TAURI_INTERNALS__: { invoke, metadata: { currentWindow: { label: 'main' } }, transformCallback },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
  });
}
