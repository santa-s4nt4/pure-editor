import { invoke } from '@tauri-apps/api/core';
import { appDataDir, join } from '@tauri-apps/api/path';
import { open, save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { createBackend, ios, mobile, native, safeRelativePath, sha256, type LocalBackend, type LocalFile, type Settings } from './storage';

export type Folder = NonNullable<Settings['external']>;
export const canPickFolder = native && (!mobile || ios);
export const folderKey = (folder: Folder) => folder.id + (folder.identity ? ':' + folder.identity : '');
export const locationKey = (settings?: Settings | null) => settings?.external ? 'external:' + folderKey(settings.external) : settings?.folder || 'browser';

let picking = false;
export async function pickFolder(): Promise<Folder | null> {
  if (!canPickFolder) throw new Error('この環境ではフォルダを選択できません。');
  if (picking) return null;
  picking = true;
  try {
    let folder: Folder | null;
    if (ios) folder = await invoke<Folder | null>('folder_pick');
    else {
      const id = await open({ directory: true, multiple: false, recursive: true, title: 'pure — 外部フォルダを選ぶ' });
      folder = id ? { id, name: id.split('/').filter(Boolean).at(-1) || id } : null;
    }
    if (!folder) return null;
    const identity = await invoke<string>('folder_io', { root: folder.id, operation: 'identity', path: '' });
    if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error('保存先を識別できません。もう一度選択してください。');
    return { ...folder, identity };
  } finally { picking = false; }
}

export function folderPath(path: string) {
  const parts = safeRelativePath(path).split('/');
  if (parts.some(p => p.startsWith('.') || p.toLowerCase() === '_pure')
      || !(parts[0].toLowerCase() === 'assets' ? /^assets\/[^/]+\.webp$/i : /\.md$/i).test(path)) {
    throw new Error('記事または assets 内の画像を選択してください。');
  }
  return path;
}
function base64(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x4000) text += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
  return btoa(text);
}

// A suspended Files provider may never reply to an outstanding IPC request.
// Only reads are safe to abandon. A write must always return its real result.
async function readRequest<T>(request: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('PURE_DOWNLOAD')), 25_000);
  });
  try { return await Promise.race([request, timeout]); }
  finally { clearTimeout(timer); }
}

// Uint8Array.from(string, ...) allocates an intermediate array of characters.
// Decode into one buffer to keep peak memory bounded on iPhone.
function decodeFile(encoded: string) {
  const length = encoded.length * 3 / 4 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (let i = 0; i < encoded.length; i += 32768) {
    const chunk = atob(encoded.slice(i, i + 32768));
    for (let j = 0; j < chunk.length; j++) bytes[offset++] = chunk.charCodeAt(j);
  }
  return bytes;
}

export async function exportFile(path: string, bytes: Uint8Array) {
  const name = safeRelativePath(path).split('/').at(-1)!;
  if (ios) return invoke<boolean>('folder_export', { name, data: base64(bytes) });
  const target = await save({ defaultPath: name });
  if (!target) return false;
  await writeFile(target, bytes, { createNew: true });
  return true;
}

export interface CheckedBackend extends LocalBackend {
  scan?(): Promise<{ files: LocalFile[]; partial: boolean }>;
  writeChecked(path: string, bytes: Uint8Array, expected: string): Promise<void>;
  removeChecked(path: string, expected: string): Promise<void>;
}

// 外部フォルダは常に生のファイルを扱う。端末内の索引や資格情報を渡す経路を作らない。
export class FolderBackend implements CheckedBackend {
  readonly coordinationKey: string;
  constructor(readonly root: string, readonly identity?: string) {
    this.coordinationKey = 'pure-folder:' + root;
  }
  async list() {
    const rows = await invoke<LocalFile[]>('folder_io', { root: this.root, identity: this.identity, operation: 'list', path: '' });
    return rows.map(row => ({ ...row, path: folderPath(row.path) }));
  }
  async scan() {
    // A provider can deliver only some entries while it downloads a directory.
    // Copy and rename still use the strict listing and must fail on omissions.
    const result = await readRequest(invoke<{ files: LocalFile[]; partial: boolean }>('folder_io', {
      root: this.root, identity: this.identity, operation: 'refresh', path: '',
    }));
    return { files: result.files.map(row => ({ ...row, path: folderPath(row.path) })), partial: result.partial };
  }
  async read(path: string) {
    const encoded = await readRequest(invoke<string | null>('folder_io', { root: this.root, identity: this.identity, operation: 'read', path: folderPath(path) }));
    return encoded === null ? null : decodeFile(encoded);
  }
  writeChecked(path: string, bytes: Uint8Array, expected: string) {
    return invoke<void>('folder_io', { root: this.root, identity: this.identity, operation: 'write', path: folderPath(path), expected, data: base64(bytes) });
  }
  removeChecked(path: string, expected: string) {
    return invoke<void>('folder_io', { root: this.root, identity: this.identity, operation: 'remove', path: folderPath(path), expected });
  }
  write(path: string, bytes: Uint8Array) { return this.writeChecked(path, bytes, 'absent'); }
  async remove(_path: string): Promise<void> { throw new Error('削除前に元の記事を確認してください。'); }
}

export async function folderStateStore(folder: Folder) {
  const key = await sha256(new TextEncoder().encode(folderKey(folder)));
  const folderPath = await join(await appDataDir(), 'FolderState', key);
  return createBackend({ folder: folderPath, lastFile: '' });
}
