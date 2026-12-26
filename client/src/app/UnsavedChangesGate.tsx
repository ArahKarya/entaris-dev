/**
 * Asks "Buang perubahan?" before typed input is lost: for the form dialogs (ui/overlay-root.tsx), and when a
 * link, the browser's Back button or closing the tab leaves a page with unsaved input. The app uses
 * BrowserRouter, whose router has no blocker, so the navigator given to links and useNavigate is wrapped here.
 * A navigation from code, such as after a save, never asks.
 */
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BrowserRouter, UNSAFE_NavigationContext as NavigationContext, useLocation, type To } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { askToDiscard, hasUnsavedChanges, useDiscardQuestion } from '@/lib/unsavedChanges';

const BY_HAND = new Set([
  'click', 'keydown', 'keyup', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchend', 'submit', 'change',
  // The command palette (cmdk) and the menus (Radix) run a choice inside an event of their own.
  'cmdk-item-select', 'menu.itemSelect',
]);

/** The person's own click or key is being handled now (not the answer of a request). */
const isByHand = (): boolean => BY_HAND.has(window.event?.type ?? '');

const pathOf = (to: To): string => (typeof to === 'string' ? new URL(to, window.location.href).pathname : (to.pathname ?? window.location.pathname));

const historyIndex = (): number | null => (window.history.state as { idx?: number } | null)?.idx ?? null;

/** Lets the next popstate through: the person agreed, or the app itself goes back. */
function createPass() {
  let open = false;
  return {
    set: (value: boolean) => {
      open = value;
    },
    take: () => {
      const was = open;
      open = false;
      return was;
    },
  };
}

export function UnsavedChangesGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation('common');
  const { question, close } = useDiscardQuestion();
  const context = useContext(NavigationContext);
  const location = useLocation();
  const { navigator } = context;
  const index = useRef<number | null>(null);
  const pathname = useRef(location.pathname);
  const [pass] = useState(createPass);

  useLayoutEffect(() => {
    index.current = historyIndex();
    pathname.current = location.pathname;
  }, [location]);

  const guarded = useMemo(() => {
    const leave = (to: To, go: () => void) => {
      if (isByHand() && hasUnsavedChanges(pathOf(to) === window.location.pathname)) askToDiscard(go);
      else go();
    };
    const wrapped: typeof navigator = Object.create(navigator, {
      push: { value: (to: To, state?: unknown, options?: never) => leave(to, () => navigator.push(to, state, options)) },
      replace: { value: (to: To, state?: unknown, options?: never) => leave(to, () => navigator.replace(to, state, options)) },
      go: {
        value: (delta: number) => {
          pass.set(!isByHand());
          navigator.go(delta);
        },
      },
    });
    return { ...context, navigator: wrapped };
  }, [context, navigator, pass]);

  // Runs before the router's own listener: the address has changed already, so go back first, then ask.
  useLayoutEffect(() => {
    let returning = false;
    const onPop = (event: PopStateEvent) => {
      if (returning) {
        returning = false;
        event.stopImmediatePropagation();
        return;
      }
      if (pass.take()) return;
      const to = historyIndex();
      const samePath = window.location.pathname === pathname.current;
      if (to === null || index.current === null || to === index.current || !hasUnsavedChanges(samePath)) return;
      const delta = to - index.current;
      event.stopImmediatePropagation();
      returning = true;
      window.history.go(-delta);
      askToDiscard(() => {
        pass.set(true);
        window.history.go(delta);
      });
    };
    window.addEventListener('popstate', onPop, true);
    return () => window.removeEventListener('popstate', onPop, true);
  }, [pass]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (hasUnsavedChanges()) event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  return (
    <NavigationContext.Provider value={guarded}>
      {children}
      <ConfirmDialog
        open={question !== null}
        onOpenChange={(open) => !open && close()}
        tone="danger"
        title={t('unsavedChanges.title')}
        description={t('unsavedChanges.description')}
        confirmLabel={t('unsavedChanges.discard')}
        cancelLabel={t('unsavedChanges.keep')}
        onConfirm={() => question?.discard()}
      />
    </NavigationContext.Provider>
  );
}

/** The app's router: BrowserRouter with the question above. */
export function AppRouter({ children }: { children: ReactNode }) {
  return (
    <BrowserRouter>
      <UnsavedChangesGate>{children}</UnsavedChangesGate>
    </BrowserRouter>
  );
}
