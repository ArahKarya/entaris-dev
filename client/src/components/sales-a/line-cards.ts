/**
 * Line tables of the sales forms: one table on a wide screen, one card per line where it does not fit, so
 * item, quantity and price stay in view together. The same elements are laid out by CSS alone; a card cell
 * takes its label from `data-label`. Class names must stay whole for Tailwind to find them.
 */
export const cardsBelowLg = {
  table: 'w-full text-sm max-lg:block',
  head: 'max-lg:hidden',
  body: 'max-lg:block',
  row: 'grid-cols-2 gap-3 sm:grid-cols-3 max-lg:relative max-lg:grid max-lg:p-3',
  number: 'max-lg:col-span-full max-lg:flex max-lg:min-h-9 max-lg:items-center max-lg:p-0 max-lg:before:content-["#"]',
  cell: 'max-lg:block max-lg:min-w-0 max-lg:p-0 max-lg:before:mb-1 max-lg:before:block max-lg:before:text-left max-lg:before:text-xs max-lg:before:text-muted-foreground max-lg:before:content-[attr(data-label)]',
  /** The item takes the room that is left: a long name is shortened instead of widening the table. */
  item: 'max-lg:col-span-full lg:w-full lg:max-w-0',
  total: 'max-lg:col-span-full max-lg:flex max-lg:items-baseline max-lg:justify-between max-lg:p-0 max-lg:before:text-xs max-lg:before:text-muted-foreground max-lg:before:content-[attr(data-label)]',
  remove: 'max-lg:absolute max-lg:right-1 max-lg:top-1 max-lg:p-0',
} as const;

/** For the Invoice, whose ten columns need more than a 1024 px screen gives. */
export const cardsBelowXl = {
  table: 'w-full text-sm max-xl:block',
  head: 'max-xl:hidden',
  body: 'max-xl:block',
  row: 'grid-cols-2 gap-3 sm:grid-cols-3 max-xl:relative max-xl:grid max-xl:p-3',
  number: 'max-xl:col-span-full max-xl:flex max-xl:min-h-9 max-xl:items-center max-xl:p-0 max-xl:before:content-["#"]',
  cell: 'max-xl:block max-xl:min-w-0 max-xl:p-0 max-xl:before:mb-1 max-xl:before:block max-xl:before:text-left max-xl:before:text-xs max-xl:before:text-muted-foreground max-xl:before:content-[attr(data-label)]',
  item: 'max-xl:col-span-full xl:w-full xl:max-w-0',
  total: 'max-xl:col-span-full max-xl:flex max-xl:items-baseline max-xl:justify-between max-xl:p-0 max-xl:before:text-xs max-xl:before:text-muted-foreground max-xl:before:content-[attr(data-label)]',
  remove: 'max-xl:absolute max-xl:right-1 max-xl:top-1 max-xl:p-0',
} as const;
