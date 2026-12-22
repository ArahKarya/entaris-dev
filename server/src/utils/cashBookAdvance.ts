/**
 * Employee advances given and returned through the Buku Kas (E8-R11), pure rules: what an employee may
 * still return on a day, and the employee a description seems to name.
 */
import Decimal from 'decimal.js';
import { stripDiacritics } from './cashBookRules';

export interface AdvanceMovement {
  /** Business day of the journal, YYYY-MM-DD. */
  day: string;
  /** Positive for an advance (uang_muka), negative for a return (terima_kasbon). */
  amount: Decimal;
}

/** An uang_muka row raises what the employee owes, a terima_kasbon row lowers it. */
export const signedAdvance = (txnType: string, amount: Decimal.Value): Decimal =>
  txnType === 'uang_muka' ? new Decimal(amount) : new Decimal(amount).negated();

/**
 * What can still be returned (or taken away) on `day`: the lowest balance at the end of `day` or of any
 * later day. The balance of `day` alone is not enough: a back-dated return would take money that a
 * later return already gave back. Negative when the rows are already below zero (an advance cancelled
 * after its return).
 */
export function advanceRemainingOn(movements: readonly AdvanceMovement[], day: string): Decimal {
  const sorted = [...movements].sort((a, b) => a.day.localeCompare(b.day));
  const upToDay = sorted.filter((m) => m.day <= day).reduce((sum, m) => sum.plus(m.amount), new Decimal(0));
  const later = sorted.filter((m) => m.day > day);
  return later.reduce(
    ({ balance, lowest }, m, i) => {
      const next = balance.plus(m.amount);
      const endOfDay = later[i + 1]?.day !== m.day;
      return { balance: next, lowest: endOfDay ? Decimal.min(lowest, next) : lowest };
    },
    { balance: upToDay, lowest: upToDay },
  ).lowest;
}

export interface EmployeeName {
  id: string;
  fullName: string;
}

const MIN_NAME_TOKEN = 3;

const nameTokens = (s: string): string[] =>
  stripDiacritics(s).toLowerCase().split(/[^a-z]+/).filter((t) => t.length >= MIN_NAME_TOKEN);

/**
 * The employee whose name shares the most words with the description, or null when nobody does or two
 * employees tie. Only a suggestion for whoever reviews the row: it is never stored or posted.
 */
export function suggestEmployee<T extends EmployeeName>(description: string, employees: readonly T[]): T | null {
  const words = new Set(nameTokens(description));
  const scored = employees
    .map((employee) => ({ employee, score: [...new Set(nameTokens(employee.fullName))].filter((t) => words.has(t)).length }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.length > 0 && scored[0].score !== scored[1]?.score ? scored[0].employee : null;
}
