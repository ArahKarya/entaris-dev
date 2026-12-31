import { Suspense, useLayoutEffect, useRef, type MutableRefObject, type ReactNode } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import i18n from '@/i18n';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Notes that the content is still loading. Until the content's own title arrives the overlay has a hidden one, so it
 * is named for screen readers and Radix does not warn that it has none (screen check L8). The common texts are
 * always loaded, so this part never waits itself.
 */
function Loading({ loadingRef }: { loadingRef: MutableRefObject<boolean> }) {
  useLayoutEffect(() => { loadingRef.current = true; }, [loadingRef]);
  const text = i18n.t('common:states.loading');
  return (
    <>
      <DialogPrimitive.Title className="sr-only">{text}</DialogPrimitive.Title>
      <DialogPrimitive.Description className="sr-only">{text}</DialogPrimitive.Description>
    </>
  );
}

/** The overlay whose close button has the focus, or the top one when nothing has it. */
function overlayWithoutFocus(): HTMLElement | null {
  const active = document.activeElement;
  if (active?.hasAttribute('data-overlay-close')) return active.closest<HTMLElement>('[role="dialog"]');
  return active === document.body ? [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1) ?? null : null;
}

/** Gives content that arrived late the focus the overlay could not give it when it opened. */
function Arrived({ loadingRef }: { loadingRef: MutableRefObject<boolean> }) {
  useLayoutEffect(() => {
    if (!loadingRef.current) return;
    loadingRef.current = false;
    overlayWithoutFocus()?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });
  }, [loadingRef]);
  return null;
}

/**
 * Content of a Dialog or Sheet, with its own Suspense boundary. A part inside that still loads (a lazy
 * part, a translation file) would otherwise suspend up to the page: React then takes the overlay's
 * element away and gives it back, Radix registers its focus trap twice and drops it from its list, and
 * a dialog opened above the overlay can never be typed in, because every click sends the focus back.
 */
export function OverlayChildren({ children }: { children: ReactNode }) {
  const loadingRef = useRef(false);
  return (
    <Suspense fallback={<Loading loadingRef={loadingRef} />}>
      {children}
      <Arrived loadingRef={loadingRef} />
    </Suspense>
  );
}
