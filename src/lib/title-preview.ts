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
  let fading: HTMLImageElement | undefined;
  const remove = (image: HTMLImageElement) => {
    image.remove(); image.removeAttribute('src');
    if (fading === image) fading = undefined;
  };
  const clear = () => { dismiss?.(); dismiss = undefined; };
  // 本文やダイアログへの切り替え時は、消えかけの画像もすぐ取り除く。
  const reset = () => { clear(); if (fading) remove(fading); };
  const enter = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || event.buttons || !(event.target instanceof Element)) return;
    const title = event.target.closest<HTMLElement>('.note-title[data-preview-path], .option-name[data-preview-path]');
    if (title && event.relatedTarget instanceof Node && title.contains(event.relatedTarget)) return;
    clear();
    const path = title?.dataset.previewPath;
    if (!title || !path) return;
    const controller = new AbortController();
    const { signal } = controller;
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
        if (signal.aborted || manager !== storage() || title.dataset.previewPath !== path || !title.isConnected || !title.matches(':hover')) return;
        if (fading) remove(fading);
        // モーダルは通常の本文より上の独立したレイヤーを持つ。
        (title.closest('.palette-inner') ?? root).append(image);
        // WebKit でも透明な初期状態から遷移するように、クラスを付ける前にスタイルを確定する。
        void getComputedStyle(image).opacity;
        image.classList.add('is-visible');
      } finally {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      }
    };
    // ほかのタイトルへ移動する途中はファイルを読まず、動画サービスにも接続しない。
    const timer = setTimeout(() => void load().catch(() => { /* 画像がない、またはオフライン */ }), 90);
    dismiss = () => {
      clearTimeout(timer); controller.abort();
      if (!image.isConnected) return remove(image);
      image.classList.remove('is-visible');
      const transition = image.getAnimations()[0];
      if (!transition) return remove(image); // 視差効果を減らす設定、または描画前の離脱
      fading = image;
      const finish = () => remove(image);
      void transition.finished.then(finish, finish);
    };
    title.addEventListener('pointerleave', clear, { signal });
  };
  root.addEventListener('pointerover', enter);
  root.addEventListener('pointerdown', reset, true);
  window.addEventListener('keydown', reset, true);
  window.addEventListener('blur', reset);
  return () => {
    reset();
    root.removeEventListener('pointerover', enter);
    root.removeEventListener('pointerdown', reset, true);
    window.removeEventListener('keydown', reset, true);
    window.removeEventListener('blur', reset);
  };
}
