import { useRef } from 'react';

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
      places.current = placesFrom(document.activeElement);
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
