// The time in which clients may register, opened by a super-admin. Kept in memory: Entaris runs as one
// process, and a restart closes it, which is the safe side.

import { REGISTRATION_WINDOW_MS, REGISTRATIONS_PER_WINDOW } from './constants';

let current: { id: symbol; until: number; left: number } | null = null;

export function openWindow(now: Date): { until: Date } {
  const until = now.getTime() + REGISTRATION_WINDOW_MS;
  current = { id: Symbol('window'), until, left: REGISTRATIONS_PER_WINDOW };
  return { until: new Date(until) };
}

export function closeWindow(): void {
  current = null;
}

export type Slot = { ok: true; giveBack: () => void } | { ok: false; reason: 'closed' | 'full' };

/** Takes one registration before the row is written, so requests side by side cannot pass the limit. */
export function takeSlot(now: Date): Slot {
  if (!current || now.getTime() >= current.until) return { ok: false, reason: 'closed' };
  if (current.left === 0) return { ok: false, reason: 'full' };
  const { id } = current;
  current = { ...current, left: current.left - 1 };
  return { ok: true, giveBack: () => { if (current?.id === id) current = { ...current, left: current.left + 1 }; } };
}
