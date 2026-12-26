/** The link between OverlayRoot (ui/overlay-root.tsx) and the Radix Content inside it. */
import * as React from 'react';
import type * as DialogPrimitive from '@radix-ui/react-dialog';

export interface OverlayState {
  attach: (el: HTMLDivElement | null) => void;
  onEvent: (event: React.SyntheticEvent) => void;
  onCloseAutoFocus: (event: Event) => void;
}

export const OverlayContext = React.createContext<OverlayState | null>(null);

const EVENTS = ['onFocusCapture', 'onPointerDownCapture', 'onPointerUpCapture', 'onKeyDownCapture', 'onClickCapture', 'onInputCapture', 'onChangeCapture', 'onDropCapture'] as const;

function assignRef<T>(ref: React.ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

type ContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>;

/** Props for the Radix Content of an overlay under OverlayRoot. */
export function useOverlayContent(
  { onCloseAutoFocus, ...props }: ContentProps,
  forwardedRef: React.ForwardedRef<HTMLDivElement>,
): ContentProps & React.RefAttributes<HTMLDivElement> {
  const overlay = React.useContext(OverlayContext);
  const ref = React.useCallback(
    (el: HTMLDivElement | null) => {
      overlay?.attach(el);
      assignRef(forwardedRef, el);
    },
    [overlay, forwardedRef],
  );
  const watched = Object.fromEntries(
    EVENTS.map((name) => [
      name,
      (event: React.SyntheticEvent) => {
        overlay?.onEvent(event);
        (props[name] as ((e: React.SyntheticEvent) => void) | undefined)?.(event);
      },
    ]),
  );
  return {
    ...props,
    ...watched,
    ref,
    onCloseAutoFocus: (event) => {
      onCloseAutoFocus?.(event);
      if (!event.defaultPrevented) overlay?.onCloseAutoFocus(event);
    },
  };
}
