import { createSignal, onCleanup, onMount } from 'solid-js';

export default function ImageViewer(props: { image: HTMLImageElement; onDismiss: () => void }) {
  let dialog!: HTMLDialogElement;
  const [zoomed, setZoomed] = createSignal(false);
  let drag: { x: number; y: number; left: number; top: number } | undefined;
  let moved = false;

  onMount(() => {
    dialog.showModal();
    onCleanup(() => dialog.close());
  });

  function toggle(event: MouseEvent) {
    if (moved && event.detail) return;
    const button = event.currentTarget as HTMLButtonElement;
    const before = button.getBoundingClientRect();
    const x = event.detail ? (event.clientX - before.left) / before.width : 0.5;
    const y = event.detail ? (event.clientY - before.top) / before.height : 0.5;
    setZoomed(value => !value);
    // 拡大後はクリックした箇所を中心にする。縮小時には全体が収まる。
    dialog.scrollLeft = button.offsetWidth * x - dialog.clientWidth / 2;
    dialog.scrollTop = button.offsetHeight * y - dialog.clientHeight / 2;
  }

  return <dialog class="image-viewer" aria-label="画像の拡大表示" ref={dialog}
    onClose={props.onDismiss} onClick={event => { if (event.target === dialog) dialog.close(); }}>
    <button type="button" class="image-zoom" classList={{ 'is-zoomed': zoomed() }}
      style={{ '--aspect': String(props.image.naturalWidth / props.image.naturalHeight) }}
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
