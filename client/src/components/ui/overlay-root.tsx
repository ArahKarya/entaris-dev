/**
 * What every Dialog and Sheet shares: focus goes back to where it was when the overlay closes (audit 35),
 * and a form asks before it throws typed input away on Esc, the close button, a click outside or a
 * Cancel button wrapped in DialogClose / SheetClose (audit 25). Closing from code, as after a save, never asks.
 */
import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useReturnFocus } from '@/hooks/useReturnFocus';
import { createFormWatch } from '@/lib/formChanges';
import { askToDiscard, registerUnsaved } from '@/lib/unsavedChanges';
import { OverlayContext, type OverlayState } from './overlay-content';

export interface OverlayRootProps extends DialogPrimitive.DialogProps {
  /** Ask before typed input is thrown away. Off while there is nothing to lose, such as on a result step. */
  guardUnsaved?: boolean;
  /** The form knows itself whether something was typed: for one whose fields fold away. */
  unsaved?: boolean;
}

export function OverlayRoot({ open, onOpenChange, guardUnsaved = true, unsaved, ...props }: OverlayRootProps) {
  const content = React.useRef<HTMLElement | null>(null);
  const [watch] = React.useState(createFormWatch);
  const { capture, attach, onCloseAutoFocus } = useReturnFocus();
  const guard = React.useRef(guardUnsaved);
  const known = React.useRef(unsaved);

  // Before the content is on the screen (its portal mounts one render later), so this is what opened it.
  React.useLayoutEffect(() => {
    if (open) capture();
    watch.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when it opens or closes
  }, [open]);
  React.useLayoutEffect(() => {
    if (!guardUnsaved) watch.reset();
    guard.current = guardUnsaved;
  }, [guardUnsaved, watch]);

  React.useLayoutEffect(() => {
    known.current = unsaved;
  }, [unsaved]);

  const isDirty = React.useCallback(() => {
    const el = content.current;
    // While a save runs the form decides itself whether it may close.
    return guard.current && !el?.querySelector('button[aria-busy="true"]') && (known.current ?? watch.isDirty(el));
  }, [watch]);
  // The part that holds this form may live in the query (?vehicle=), so another query asks too, unless the
  // form changes it itself.
  const inQuery = React.useCallback(() => {
    const target = window.event?.target;
    return !(target instanceof Node && content.current?.contains(target));
  }, []);
  React.useEffect(() => (open ? registerUnsaved({ isDirty, inQuery }) : undefined), [open, isDirty, inQuery]);

  const state: OverlayState = {
    attach: (el) => {
      content.current = el;
      attach(el);
    },
    onEvent: (event) => {
      if (guard.current) watch.onEvent(content.current, event.nativeEvent);
    },
    onCloseAutoFocus,
  };
  const latest = React.useRef(state);
  React.useLayoutEffect(() => {
    latest.current = state;
  });
  const [stable] = React.useState<OverlayState>(() => ({
    attach: (el) => latest.current.attach(el),
    onEvent: (event) => latest.current.onEvent(event),
    onCloseAutoFocus: (event) => latest.current.onCloseAutoFocus(event),
  }));

  const change = (next: boolean) => {
    if (!next && isDirty()) askToDiscard(() => onOpenChange?.(false));
    else onOpenChange?.(next);
  };
  return (
    <OverlayContext.Provider value={stable}>
      <DialogPrimitive.Root open={open} onOpenChange={change} {...props} />
    </OverlayContext.Provider>
  );
}
