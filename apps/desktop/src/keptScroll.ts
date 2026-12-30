import { useCallback, type RefObject } from 'react';

/** Where positions are kept: for good, as a document's are, or until River Pilot restarts. */
type Keeper = 'localStorage' | 'sessionStorage';

/** The position kept under `key` for a document the user left, or 0. */
export function keptScroll(key: string, keeper: Keeper = 'localStorage'): number {
  try {
    return Math.max(0, Number(window[keeper].getItem(key)) || 0);
  } catch {
    return 0;
  }
}

export function rememberScroll(key: string, top: number, keeper: Keeper = 'localStorage'): void {
  try {
    window[keeper].setItem(key, String(top));
  } catch (error) {
    console.debug('Keeping a scroll position', error);
  }
}

/**
 * Returns `scroller` to the position kept under `key`, and keeps it from then
 * on. A document can be hidden, or still short of that position while it
 * renders, so it goes as far as the content reaches and on as that grows,
 * until the user scrolls. Only a position the user chose is kept, never how
 * far a short document let it go. `page_preview.rs` does the same inside a
 * preview frame.
 */
function keepScroll(scroller: HTMLElement, key: string, keeper?: Keeper): () => void {
  let target: number | null = keptScroll(key, keeper);
  let placed = 0;
  const place = () => {
    if (target === null) return;
    scroller.scrollTop = target;
    placed = scroller.scrollTop;
    if (Math.abs(placed - target) <= 1) target = null;
  };
  const scrolled = () => {
    if (target !== null && Math.abs(scroller.scrollTop - placed) <= 1) return;
    target = null;
    rememberScroll(key, scroller.scrollTop, keeper);
  };
  place();
  scroller.addEventListener('scroll', scrolled, { passive: true });
  const observer = new ResizeObserver(place);
  observer.observe(scroller);
  // A page's rows come once they are loaded.
  const watch = () => {
    for (const content of scroller.children) observer.observe(content);
  };
  watch();
  const added = new MutationObserver(watch);
  added.observe(scroller, { childList: true });
  return () => {
    observer.disconnect();
    added.disconnect();
    scroller.removeEventListener('scroll', scrolled);
  };
}

/** A ref for a document's scroller that also sets `scrollerRef` and keeps its position under `key`. */
export function useKeptScroll<T extends HTMLElement>(
  scrollerRef: RefObject<T | null>,
  key: string,
  keeper?: Keeper,
) {
  return useCallback(
    (element: T) => {
      scrollerRef.current = element;
      const stop = keepScroll(element, key, keeper);
      return () => {
        stop();
        scrollerRef.current = null;
      };
    },
    [scrollerRef, key, keeper],
  );
}
