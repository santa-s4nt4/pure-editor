import { createSignal, onCleanup, onMount } from 'solid-js';
import { mobile, native } from '../lib/storage';
import { wheelDistance } from '../lib/gestures';

type Magnification = { delta: number; x: number; yFromBottom: number };

export default function ImageViewer(props: { image: HTMLImageElement; onDismiss: () => void }) {
  let dialog!: HTMLDialogElement;
  let button!: HTMLButtonElement;
  const [zoom, setZoom] = createSignal(1);
  const zoomed = () => zoom() > 1;
  let drag: { x: number; y: number; left: number; top: number } | undefined;
  let moved = false;

  function zoomAt(value: number, x: number, y: number, center = false) {
    const next = Math.max(1, Math.min(6, value));
    if (!Number.isFinite(next) || next === zoom()) return;
    const before = button.getBoundingClientRect();
    const frame = dialog.getBoundingClientRect();
    if (!before.width || !before.height) return;
    const factor = next / zoom();
    setZoom(next);
    // ピンチはポインター直下の点を固定し、クリックは選んだ点を中央に移す。
    dialog.scrollTo(
      (x - before.left) * factor - (center ? frame.width / 2 : x - frame.left),
      (y - before.top) * factor - (center ? frame.height / 2 : y - frame.top),
    );
  }

  onMount(() => {
    dialog.showModal();
    const controller = new AbortController();
    const options = { passive: false, signal: controller.signal };
    let unlisten: (() => void) | undefined;
    let gestureStart: number | undefined;
    if (native && !mobile) {
      void import('@tauri-apps/api/window').then(({ getCurrentWindow }) =>
        getCurrentWindow().listen<Magnification>('pure://trackpad-magnify', ({ payload }) => {
          if (dialog.open) zoomAt(zoom() * (1 + payload.delta), payload.x, innerHeight - payload.yFromBottom);
        })
      ).then(stop => {
        if (controller.signal.aborted) stop();
        else unlisten = stop;
      }).catch(() => { /* ネイティブ通知を使えない場合は WebKit のイベントを使う。 */ });
    }
    // WebKit の scale は操作開始時からの倍率。AppKit と同時に適用しない。
    const gesture = (event: Event) => {
      event.preventDefault();
      if (event.type === 'gesturestart') gestureStart = zoom();
      else if (event.type === 'gestureend') gestureStart = undefined;
      else if (!unlisten && gestureStart !== undefined) {
        const { scale, clientX, clientY } = event as MouseEvent & { scale: number };
        zoomAt(gestureStart * scale, clientX, clientY);
      }
    };
    for (const name of ['gesturestart', 'gesturechange', 'gestureend']) window.addEventListener(name, gesture, options);
    window.addEventListener('wheel', event => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (gestureStart !== undefined) return;
      const delta = wheelDistance(event.deltaY, event.deltaMode, 16, dialog.clientHeight);
      zoomAt(zoom() * Math.exp(-delta / 100), event.clientX, event.clientY);
    }, options);
    onCleanup(() => { controller.abort(); unlisten?.(); dialog.close(); });
  });

  function toggle(event: MouseEvent) {
    if (moved && event.detail) return;
    zoomAt(zoomed() ? 1 : 2, event.detail ? event.clientX : innerWidth / 2, event.detail ? event.clientY : innerHeight / 2, true);
  }

  return <dialog class="image-viewer" aria-label="画像の拡大表示" ref={dialog}
    onClose={props.onDismiss} onClick={event => { if (event.target === dialog) dialog.close(); }}>
    <button type="button" ref={button} class="image-zoom" classList={{ 'is-zoomed': zoomed() }}
      style={{ '--aspect': String(props.image.naturalWidth / props.image.naturalHeight), '--zoom': String(zoom()) }}
      aria-label={zoomed() ? '画像全体を表示' : 'さらに拡大'} onClick={toggle}
      onPointerDown={event => {
        moved = false;
        if (!zoomed() || event.pointerType !== 'mouse' || event.button !== 0) return;
        drag = { x: event.clientX, y: event.clientY, left: dialog.scrollLeft, top: dialog.scrollTop };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!drag) return;
        const dx = drag.x - event.clientX, dy = drag.y - event.clientY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        dialog.scrollTo(drag.left + dx, drag.top + dy);
      }}
      onLostPointerCapture={() => { drag = undefined; }}>
      <img src={props.image.src} alt={props.image.alt} draggable={false} />
    </button>
    <button type="button" class="image-close" aria-label="閉じる" onClick={() => dialog.close()}>×</button>
  </dialog>;
}
