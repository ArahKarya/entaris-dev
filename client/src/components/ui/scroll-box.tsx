import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useScrollEdges } from '@/hooks/useScrollEdges';
import { cn } from '@/lib/utils';

// Not on paper: the print styles open the scroll area, so nothing is hidden there.
const EDGE = 'print:hidden pointer-events-none absolute inset-y-0 rounded-[inherit] z-[calc(var(--z-sticky)+1)] w-4 from-black/15 to-transparent dark:from-black/60';

interface TableScrollProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Accessible name of the scroll area. */
  label?: string;
  /** Border and corners, on the box around the scroll area and its shadows. */
  frameClassName?: string;
  /** From sm up the last column stays at the right edge (`stickyEndCell`) and carries the shadow itself. */
  stickyEnd?: boolean;
  /** Only an area that scrolls is a region and a Tab stop. Default: always. */
  onlyWhenScrolling?: boolean;
}

/** Scroll area of a table: a shadow at each side that hides columns, and arrow keys scroll it. */
export function TableScroll({ label, stickyEnd = false, onlyWhenScrolling = false, frameClassName, className, children, ...props }: TableScrollProps) {
  const { t } = useTranslation('common');
  const [box, setBox] = React.useState<HTMLDivElement | null>(null);
  const { more, scrolls } = useScrollEdges(box);
  const region = !onlyWhenScrolling || scrolls;
  return (
    // isolate: the sticky cells and shadows stay below whatever lies over the page.
    <div className={cn('relative isolate min-w-0', frameClassName)}>
      <div
        ref={setBox}
        role={region ? 'region' : undefined}
        aria-label={region ? (label ?? (onlyWhenScrolling ? t('dataTable.scrollArea') : undefined)) : undefined}
        // Focusable so keyboard users can scroll overflowing columns.
        tabIndex={region ? 0 : undefined}
        data-more={more}
        className={cn('group/scroll relative overflow-auto rounded-[inherit]', className)}
        {...props}
      >
        {children}
      </div>
      {(more === 'start' || more === 'both') && <span aria-hidden className={cn(EDGE, 'left-0 bg-gradient-to-r')} />}
      {(more === 'end' || more === 'both') && <span aria-hidden className={cn(EDGE, 'right-0 bg-gradient-to-l', stickyEnd && 'sm:hidden')} />}
    </div>
  );
}

/**
 * Scrolling body of a panel, or a long list in it (`label`). Without anything to focus inside,
 * it is a Tab stop itself, so arrow keys scroll it.
 */
export function ScrollBody({ label, className, children, ...props }: React.HTMLAttributes<HTMLDivElement> & { label?: string }) {
  const { t } = useTranslation('common');
  const [box, setBox] = React.useState<HTMLDivElement | null>(null);
  const { scrolls, holdsFocus } = useScrollEdges(box);
  const alone = scrolls && !holdsFocus;
  return (
    <div
      ref={setBox}
      className={cn('min-h-0 flex-1 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring', className)}
      {...(alone ? { role: 'region', tabIndex: 0, 'aria-label': label ?? t('dataTable.panelBody') } : {})}
      {...props}
    >
      {children}
    </div>
  );
}
