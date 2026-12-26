// Stock grouped by the item's `category` field. That field is free text: the known categories come first,
// in a fixed order, then the company's own by name, then "Lainnya" for items without one.
// A category is data, not UI text: show it with categoryDisplayName() so the known ones follow the
// user's language.

import i18n from '@/i18n';

export const OTHER_LABEL = 'Lainnya';

const DISPLAY_KEY = {
  'Bahan Baku': 'stockCategories.rawMaterial',
  'Barang Setengah Jadi': 'stockCategories.semiFinished',
  'Produk Jadi': 'stockCategories.finishedGoods',
  'Produk Samping': 'stockCategories.byProduct',
  'Barang Dagang': 'stockCategories.tradingGoods',
  Kemasan: 'stockCategories.packaging',
  Perlengkapan: 'stockCategories.supplies',
  [OTHER_LABEL]: 'stockCategories.other',
} as const;

/** Known categories in display order, "Lainnya" last. */
export const KNOWN_CATEGORIES: readonly string[] = Object.keys(DISPLAY_KEY);
const KNOWN_BY_LOWER = new Map(KNOWN_CATEGORIES.map((c) => [c.toLowerCase(), c]));

/** Name of a category (from categoryGroupLabel) in the user's language; the company's own as typed. */
export function categoryDisplayName(label: string): string {
  const key = DISPLAY_KEY[label as keyof typeof DISPLAY_KEY];
  return key ? i18n.t(key, { ns: 'inventory' }) : label;
}

export function categoryGroupLabel(cat?: string | null): string {
  const c = (cat ?? '').trim();
  return KNOWN_BY_LOWER.get(c.toLowerCase()) ?? (c || OTHER_LABEL);
}

const rank = (label: string): number => {
  if (label === OTHER_LABEL) return Infinity;
  const i = KNOWN_CATEGORIES.indexOf(label);
  return i === -1 ? KNOWN_CATEGORIES.length : i;
};

export function compareCategories(a: string, b: string): number {
  const [ra, rb] = [rank(a), rank(b)];
  return ra === rb ? a.localeCompare(b) : ra < rb ? -1 : 1;
}

/** Distinct categories in display order. */
export const sortCategories = (labels: Iterable<string>): string[] => [...new Set(labels)].sort(compareCategories);

export interface CategoryGroup<T> {
  label: string;
  rows: T[];
}

/** Rows grouped by category, in display order. */
export function groupByCategory<T>(
  rows: T[],
  getCategory: (row: T) => string | null | undefined,
): CategoryGroup<T>[] {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const label = categoryGroupLabel(getCategory(row));
    map.set(label, [...(map.get(label) ?? []), row]);
  }
  return sortCategories(map.keys()).map((label) => ({ label, rows: map.get(label)! }));
}
