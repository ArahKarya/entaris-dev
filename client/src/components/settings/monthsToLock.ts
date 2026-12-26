const MAX_MONTHS = 12;

const previousMonth = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

const monthEnd = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${new Date(Date.UTC(y, m, 0)).getUTCDate()}`;
};

/**
 * The part of `month` a lock moving from `current` to `target` does not touch: days after `openAfter` stay
 * open, days up to `lockedUpTo` were locked before. Null where the lock covers that end of the month.
 */
export function untouchedDays(month: string, current: string | null, target: string): { openAfter: string | null; lockedUpTo: string | null } {
  return {
    openAfter: target.startsWith(month) && target < monthEnd(month) ? target : null,
    lockedUpTo: current?.startsWith(month) ? current : null,
  };
}

/**
 * Months (YYYY-MM, newest first) that a lock moving from `current` to `target` closes, back to the start
 * of the fiscal year of `target`. The month holding `current` counts only when part of it was open.
 */
export function monthsToLock(current: string | null, target: string, yearStart: string): string[] {
  const months = [target.slice(0, 7)];
  for (let i = 1; i < MAX_MONTHS; i += 1) {
    const month = previousMonth(months[i - 1]);
    if (month < yearStart.slice(0, 7) || (current !== null && monthEnd(month) <= current)) break;
    months.push(month);
  }
  return months;
}
