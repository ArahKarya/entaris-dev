import { useCallback, useSyncExternalStore } from 'react';

export interface ScrollEdges {
  /** Content is hidden past this side; undefined when every column is in view. */
  more: 'start' | 'end' | 'both' | undefined;
  /** The box scrolls, sideways or down. */
  scrolls: boolean;
  /** It holds something that takes the keyboard focus. */
  holdsFocus: boolean;
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Sub-pixel widths and collapsed borders make a table that fits measure a pixel too wide. */
const TOLERANCE_PX = 1;

function measure(el: Element | null): string {
  if (!el) return ',,';
  const hidden = el.scrollWidth - el.clientWidth;
  const start = hidden > TOLERANCE_PX && el.scrollLeft > TOLERANCE_PX;
  const end = hidden > TOLERANCE_PX && hidden - el.scrollLeft > TOLERANCE_PX;
  const scrolls = hidden > TOLERANCE_PX || el.scrollHeight - el.clientHeight > TOLERANCE_PX;
  return [start && end ? 'both' : start ? 'start' : end ? 'end' : '', scrolls ? 'scrolls' : '', scrolls && el.querySelector(FOCUSABLE) ? 'focus' : ''].join();
}

/** What a scroll container hides at the moment; it follows scrolling, resizing and changing content. */
export function useScrollEdges(el: Element | null): ScrollEdges {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!el) return () => {};
      el.addEventListener('scroll', notify, { passive: true });
      const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(notify);
      sizes?.observe(el);
      for (const child of el.children) sizes?.observe(child);
      return () => {
        el.removeEventListener('scroll', notify);
        sizes?.disconnect();
      };
    },
    [el],
  );
  const [more, scrolls, holdsFocus] = useSyncExternalStore(subscribe, () => measure(el)).split(',');
  return { more: (more || undefined) as ScrollEdges['more'], scrolls: scrolls !== '', holdsFocus: holdsFocus !== '' };
}
