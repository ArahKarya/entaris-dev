/**
 * Shared class strings for the ui primitives. Kept in a .ts module so the
 * component files only export components (react-refresh/only-export-components).
 */

/** Shared focus treatment: 2px ring + 2px offset in the canvas colour. */
export const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';

/**
 * Control chrome shared by Input, Textarea and SelectTrigger.
 * 16px text below md prevents iOS Safari from zooming on focus; desktop uses 14px.
 */
export const controlBase = [
  'w-full min-w-0 rounded-md border border-input bg-card text-base text-foreground md:text-sm',
  'transition-[color,box-shadow,border-color] placeholder:text-muted-foreground',
  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
  'disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60',
  'aria-invalid:border-danger aria-invalid:focus-visible:ring-danger',
].join(' ');

/** Single scrim used by every overlay (Dialog, Sheet). */
export const overlayClass =
  'fixed inset-0 z-[var(--z-overlay)] bg-overlay data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0';

/** Close (X) button shared by Dialog and Sheet. */
export const closeButtonClass =
  'absolute right-3 top-3 inline-flex size-11 sm:size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card';

/**
 * Last column of a table in <TableScroll stickyEnd>: from sm up it stays in view while the rest scrolls. The row gives the
 * background, so it has to be opaque. The cell lies over the row's focus outline, so it draws that again.
 * On paper it is an ordinary cell: the whole table shows there, and a sticky one would cover amounts.
 */
export const stickyEndCell = [
  'sm:sticky sm:right-0',
  'sm:before:pointer-events-none sm:before:absolute sm:before:inset-y-0 sm:before:-left-4 sm:before:w-4',
  'sm:group-data-[more=end]/scroll:before:bg-gradient-to-l sm:group-data-[more=both]/scroll:before:bg-gradient-to-l',
  'before:from-black/15 before:to-transparent dark:before:from-black/60',
  'print:static print:before:hidden',
].join(' ');

export const stickyEndBodyCell = [
  stickyEndCell,
  'sm:z-[1] sm:bg-inherit',
  'sm:[tr:focus-visible>&]:shadow-[inset_-2px_0_0_var(--ring),inset_0_2px_0_var(--ring),inset_0_-2px_0_var(--ring)]',
].join(' ');
