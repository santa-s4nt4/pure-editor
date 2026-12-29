/** 常にレイアウト幅を変えず、スクロール中だけ細いインジケーターを重ねる。 */
export function scrollIndicator(scroller: HTMLElement, parent: HTMLElement): () => void {
  const track = document.createElement('div');
  const thumb = document.createElement('div');
  track.className = 'scroll-indicator'; thumb.className = 'scroll-indicator-thumb';
  track.setAttribute('aria-hidden', 'true'); track.append(thumb); parent.append(track);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  const update = () => {
    frame = 0;
    const total = scroller.scrollHeight;
    const visible = scroller.clientHeight;
    const offset = scroller.scrollTop;
    track.hidden = total <= visible + 1;
    if (track.hidden) return;
    const height = Math.max(24, visible * visible / total);
    thumb.style.blockSize = `${height}px`;
    thumb.style.transform = `translateY(${(visible - height) * offset / Math.max(1, total - visible)}px)`;
  };
  // Don't force layout on every editor mutation while the indicator is invisible.
  const schedule = () => {
    if (!frame && track.classList.contains('is-scrolling')) frame = requestAnimationFrame(update);
  };
  const scroll = () => {
    track.classList.add('is-scrolling'); schedule(); clearTimeout(timer);
    timer = setTimeout(() => track.classList.remove('is-scrolling'), 650);
  };
  const observer = new ResizeObserver(schedule); observer.observe(scroller);
  const mutation = new MutationObserver(schedule); mutation.observe(scroller, { childList: true, subtree: true });
  scroller.addEventListener('scroll', scroll, { passive: true });
  return () => { cancelAnimationFrame(frame); clearTimeout(timer); observer.disconnect(); mutation.disconnect(); scroller.removeEventListener('scroll', scroll); track.remove(); };
}
