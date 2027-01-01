import type { StorageManager } from './storage';
import { firstPreviewMedia } from './transformer';

export async function previewUrl(text: string, storage: Pick<StorageManager, 'imageUrl'>, signal: AbortSignal) {
  const media = firstPreviewMedia(text);
  if (!media) return null;
  if (media.provider === 'local') return storage.imageUrl(media.path);
  if (media.provider === 'youtube') return `https://i.ytimg.com/vi/${media.id}/hqdefault.jpg`;

  const video = `https://vimeo.com/${media.id}${media.hash ? '/' + media.hash : ''}`;
  const endpoint = new URL('https://vimeo.com/api/oembed.json');
  endpoint.searchParams.set('url', video);
  endpoint.searchParams.set('width', '800');
  const response = await fetch(endpoint, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok) return null;
  const { thumbnail_url } = await response.json();
  return typeof thumbnail_url === 'string' && thumbnail_url.startsWith('https://i.vimeocdn.com/video/') ? thumbnail_url : null;
}

// ウィンドウごとに一つ。hover を抜けた後に届いた画像も必ず破棄する。
export function titlePreview(root: HTMLElement, storage: () => StorageManager, currentText: (path: string) => string | undefined) {
  let dismiss: (() => void) | undefined;
  const clear = () => { dismiss?.(); dismiss = undefined; };
  const enter = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || event.buttons || !(event.target instanceof Element)) return;
    const title = event.target.closest<HTMLElement>('[data-preview-path], .cm-article-title .cm-heading-1');
    if (title && event.relatedTarget instanceof Node && title.contains(event.relatedTarget)) return;
    clear();
    if (!title) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = title.dataset.previewPath ?? '';
    const image = new Image();
    image.className = 'title-preview';
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.draggable = false;
    const load = async () => {
      const manager = storage();
      const text = currentText(path) ?? await manager.previewNote(path);
      if (!text || signal.aborted) return;
      const url = await previewUrl(text, manager, signal);
      if (!url) return;
      try {
        if (signal.aborted) return;
        image.src = url;
        await image.decode();
        // モーダルは通常の本文より上の独立したレイヤーを持つ。
        if (!signal.aborted && title.isConnected && title.matches(':hover')) (title.closest('.palette-inner') ?? root).append(image);
      } finally {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      }
    };
    // ほかのタイトルへ移動する途中はファイルを読まず、動画サービスにも接続しない。
    const timer = setTimeout(() => void load().catch(() => { /* 画像がない、またはオフライン */ }), 90);
    dismiss = () => { clearTimeout(timer); controller.abort(); image.remove(); image.removeAttribute('src'); };
    title.addEventListener('pointerleave', clear, { signal });
  };
  root.addEventListener('pointerover', enter);
  root.addEventListener('pointerdown', clear, true);
  window.addEventListener('keydown', clear, true);
  window.addEventListener('blur', clear);
  return () => {
    clear();
    root.removeEventListener('pointerover', enter);
    root.removeEventListener('pointerdown', clear, true);
    window.removeEventListener('keydown', clear, true);
    window.removeEventListener('blur', clear);
  };
}
