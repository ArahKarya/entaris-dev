/** Payment terms counted in days: 'Cash' or 'Net n'. Any other term is free text. */
const DAY_MS = 86_400_000;

export const isDayTerm = (term: string): boolean => /^(cash|net\s*\d+)$/i.test(term.trim());

/** The term of a due date chosen by hand, or null when it is no date or lies before the Invoice date. */
export function termForDueDate(invoiceDate: string, dueDate: string): string | null {
  const days = Math.round((Date.parse(dueDate) - Date.parse(invoiceDate)) / DAY_MS);
  if (!(days >= 0)) return null;
  return days === 0 ? 'Cash' : `Net ${days}`;
}
