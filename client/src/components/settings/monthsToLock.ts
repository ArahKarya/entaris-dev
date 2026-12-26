const MAX_MONTHS = 12;

const previousMonth = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

/**
 * Months (YYYY-MM, newest first) that a lock moving from `current` to `target` closes, back to the start
 * of the fiscal year of `target`. The month holding `current` counts only when part of it was open.
 */
export function monthsToLock(current: string | null, target: string, yearStart: string): string[] {
  const months = [target.slice(0, 7)];
  for (let i = 1; i < MAX_MONTHS; i += 1) {
    const month = previousMonth(months[i - 1]);
    const [y, m] = month.split('-').map(Number);
    const lastDay = `${month}-${new Date(Date.UTC(y, m, 0)).getUTCDate()}`;
    if (month < yearStart.slice(0, 7) || (current !== null && lastDay <= current)) break;
    months.push(month);
  }
  return months;
}
