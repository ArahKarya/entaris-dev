import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * Where focus should go back to. A dialog opened from a menu item captures the
 * item itself, which is gone once the menu closes; return to the menu's
 * trigger instead (Radix labels its menu content with the trigger id).
 */
function returnTarget(active: Element | null): HTMLElement | null {
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  const menu = active.closest('[role="menu"]');
  if (!menu) return active;
  // Submenus are labelled by their sub-trigger; walk up to the root menu.
  let root: Element = menu;
  for (let i = 0; i < 5; i++) {
    const labelledBy = root.getAttribute('aria-labelledby');
    const trigger = labelledBy ? document.getElementById(labelledBy) : null;
    const parentMenu = trigger?.closest('[role="menu"]');
    if (!trigger) return active;
    if (!parentMenu) return trigger;
    root = parentMenu;
  }
  return active;
}

/** The places an open overlay goes back to; an overlay opened from it goes there when it closes first. */
const placesOf = new WeakMap<Element, { current: HTMLElement[] }>();

function placesFrom(active: Element | null): HTMLElement[] {
  const target = returnTarget(active);
  if (!target) return [];
  const overlay = target.closest('[role="dialog"], [role="alertdialog"]');
  return [target, ...((overlay && placesOf.get(overlay)?.current) ?? [])];
}

function focusFirst(places: HTMLElement[]): boolean {
  return places.some((el) => {
    if (!el.isConnected) return false;
    el.focus({ preventScroll: true });
    return document.activeElement === el;
  });
}

/** What had focus when the page was hidden to fetch texts or code; the browser then moves focus to <body>. */
let heldPlaces: HTMLElement[] = [];

/**
 * For the fallback that takes the place of a page. A form that is opened for the first time may still need its
 * texts: the page is hidden meanwhile, so by the time the form is there, the button that opened it has lost focus.
 */
export function useHoldFocus(): void {
  useLayoutEffect(() => {
    heldPlaces = placesFrom(document.activeElement);
  }, []);
  // A passive cleanup runs after the layout effects of the page that comes back, where an overlay captures.
  useEffect(() => () => {
    heldPlaces = [];
  }, []);
}

/**
 * Focus return for Radix dialogs opened without a <Dialog.Trigger> (from state, a hotkey or another
 * menu). Radix only refocuses its own trigger, so without this focus would fall to <body> and the next
 * Tab would start at the top of the page. Every Dialog and Sheet has it (ui/overlay-root.tsx).
 */
export function useReturnFocus() {
  const places = useRef<HTMLElement[]>([]);
  return {
    /** Remembers what had focus; call before (or inside) your own open handler. */
    capture: () => {
      const now = placesFrom(document.activeElement);
      places.current = now.length > 0 ? now : heldPlaces;
    },
    /** Ties the overlay's element to its places, for overlays opened from it. */
    attach: (overlay: Element | null) => {
      if (overlay) placesOf.set(overlay, places);
    },
    onCloseAutoFocus: (event: Event) => {
      const wanted = places.current;
      places.current = [];
      if (wanted.length === 0) return;
      // The row or button is gone (deleted, or the list changed): the page content, not the top of the page.
      const main = document.getElementById('main-content');
      if (focusFirst(main ? [...wanted, main] : wanted)) event.preventDefault();
    },
  };
}
