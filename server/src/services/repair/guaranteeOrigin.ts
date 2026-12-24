// When what is left of a guarantee account arose (plan step 11 PR-11.A2), and the counter account that
// follows from it (question #17). It reads the rest backwards over the days on which a period ended: the
// ends of the fiscal years, and the cut-over day as a period of its own. The periods in which it changed
// since it was last zero are where it comes from; when they differ in kind, or cannot be told apart, no
// counter is proposed.
import Decimal from 'decimal.js';
import { addDays } from '../../utils/businessDate';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import { registerPerAccount, type GuaranteeFacts } from '../guarantees/guaranteeAsOf';
import { accountBalancesAsOf } from '../ledger/ledgerQueries';
import { findActiveOpeningJournals, peekCutoverDate } from '../ledger/openingBalance';
import { openingHolding, type RoleTrail } from '../ledger/roleAccountTrail';
import { handMadeOnFormerAccounts } from '../systemAccountRemap';
import { mappedAccount } from '../systemAccounts';
import type { Tx } from './repairPlan';

const ZERO = new Decimal(0);
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

export interface RegisterState {
  facts: readonly GuaranteeFacts[];
  /** The registrations this plan makes. */
  pending: readonly GuaranteeFacts[];
  trail: RoleTrail;
  /** Accounts another role maps: their balance also holds the amounts of that role. */
  shared: ReadonlySet<string>;
}

/** Guarantees that count from a day after `day` only and stand on the account now: the ledger may hold them on `day` already. */
export const opensLater = (facts: readonly GuaranteeFacts[], trail: RoleTrail, accountId: string, day: string): Decimal => facts
  .filter((g) => g.isOpening && !g.deposit.isCancelled && g.deposit.day > day && g.guaranteeAccountId !== null
    && openingHolding(trail, { accountId: g.guaranteeAccountId, day: g.deposit.day, createdAt: g.deposit.writtenAt }) === accountId)
  .reduce((sum, g) => sum.plus(g.deposit.amount), ZERO);

/** The account and those a role move emptied since: whose balance at the end of `day` is on `accountId` now. */
const carriedInto = (trail: RoleTrail, accountId: string, day: string): string[] =>
  [...new Set([accountId, ...trail.steps.map((s) => s.fromAccountId)])].filter((id) => openingHolding(trail, { accountId: id, day }) === accountId);

/**
 * The rest of the account as it stood at the end of a past day, on whichever accounts held it then. Null when
 * the ledger of that day does not show it: an account of another role held it, or only part of a guarantee
 * that counts from later on was there, so the balance may be that guarantee or the rest.
 */
async function restAt(tx: Tx, { facts, pending, trail, shared }: RegisterState, accountId: string, day: string): Promise<Decimal | null> {
  const all = [...facts, ...pending];
  const sources = carriedInto(trail, accountId, day);
  if (sources.some((id) => id !== accountId && shared.has(id))) return null;
  const ledger = await accountBalancesAsOf(tx, day, { accountIds: sources });
  const registered = registerPerAccount(all, trail, day);
  // A sweep leaves what a person wrote on a former account where it is.
  const written = await handMadeOnFormerAccounts(tx, 'PROJECT_GUARANTEE', day);
  const stayed = (id: string): Decimal => dec(written.get(id) ?? 0);
  const unnamed = sources.reduce((sum, id) => sum.plus(dec(ledger.get(id)?.balance ?? 0))
    .minus(registered.get(id)?.register ?? 0).minus(registered.get(id)?.residue ?? 0)
    .minus(id === accountId ? 0 : stayed(id)), sources.includes(accountId) ? ZERO : stayed(accountId));
  const later = opensLater(all, trail, accountId, day);
  if (unnamed.lte(0) || later.isZero()) return unnamed;
  return unnamed.gte(later) ? unnamed.minus(later) : null;
}

type Kind = 'opening' | 'closed-year' | 'open-year';

interface Period {
  /** Its last day, or today. */
  day: string;
  kind: Kind;
  year: string | null;
  closed: boolean;
}

export interface Origin {
  from: Kind | 'several-periods' | 'unknown';
  year: string | null;
  closed: boolean;
  /** Account number; null = none proposed. */
  counter: string | null;
}

async function periodsUntil(tx: Tx, today: string): Promise<Period[]> {
  const cutover = (await peekCutoverDate(tx)).day;
  const years = (await tx.fiscalYear.findMany()).map((y) => ({ name: y.name, closed: y.isClosed, ...fiscalYearRange(y) }));
  const ends = [...years.map((y) => y.endDay), addDays(cutover, -1), cutover].filter((day) => day < today);
  return [...new Set(ends)].sort().concat(today).map((day) => {
    const year = years.find((y) => y.startDay <= day && day <= y.endDay);
    const closed = year?.closed ?? false;
    return { day, closed, year: year?.name ?? null, kind: day === cutover ? 'opening' : closed ? 'closed-year' : 'open-year' };
  });
}

/** What opening journals from before the cut-over day left on the account beyond the opening guarantees, with the day of the last one. */
async function openingLeft(tx: Tx, { facts, pending, trail }: RegisterState, accountId: string): Promise<{ amount: Decimal; day: string | null }> {
  const cutover = (await peekCutoverDate(tx)).day;
  const found: { day: string; amount: Decimal }[] = [];
  for (const id of new Set([accountId, ...trail.steps.map((s) => s.fromAccountId)])) {
    const { keyed, legacy } = await findActiveOpeningJournals(tx, { kind: 'ACCOUNT', accountId: id });
    for (const j of [...keyed, ...legacy]) {
      const day = businessDay(j.date);
      if (day >= cutover || openingHolding(trail, { accountId: id, day }) !== accountId) continue;
      found.push({ day, amount: j.items.filter((i) => i.accountId === id).reduce((sum, i) => sum.plus(dec(i.debit)).minus(dec(i.credit)), ZERO) });
    }
  }
  const booked = found.reduce((sum, f) => sum.plus(f.amount), ZERO);
  const named = opensLater([...facts, ...pending], trail, accountId, '');
  return { amount: booked.isPositive() ? Decimal.max(booked.minus(named), 0) : booked, day: found.map((f) => f.day).sort().at(-1) ?? null };
}

const NOT_KNOWN: Origin = { from: 'unknown', year: null, closed: false, counter: null };

/**
 * Where `rest` comes from: opening equity when it came with the opening balance, retained earnings when it
 * arose in closed years, before the cut-over date or after it. None is proposed for the open years, where the
 * wrong journal can still be cancelled, when it arose in periods of several kinds, or when that is not known.
 */
export async function originOf(tx: Tx, state: RegisterState, accountId: string, rest: Decimal, today: string): Promise<Origin> {
  const periods = await periodsUntil(tx, today);
  const parts: Period[] = [];
  let isKnown = true;
  let after = rest;
  for (let i = periods.length - 1; i >= 0 && !after.isZero(); i -= 1) {
    const before = i === 0 ? ZERO : await restAt(tx, state, accountId, periods[i - 1].day);
    if (before === null) {
      // Any period up to this one may be part of it.
      parts.push(...periods.slice(0, i + 1).reverse());
      isKnown = false;
      break;
    }
    if (!before.equals(after)) parts.push(periods[i]);
    after = before;
  }
  const { kind, year, closed } = parts[0];
  if (parts.some((p) => p.kind !== kind)) return isKnown ? { ...NOT_KNOWN, from: 'several-periods' } : NOT_KNOWN;
  const equity = async () => (await mappedAccount(tx, 'OPENING_EQUITY')).accountNumber;
  if (kind === 'opening') return { from: kind, year, closed, counter: await equity() };
  if (kind === 'open-year') return { from: kind, year, closed, counter: null };
  // A closed year may also hold the opening balance itself, entered before there was a cut-over date.
  const opening = await openingLeft(tx, state, accountId);
  if (opening.amount.isZero()) return { from: kind, year, closed, counter: (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber };
  if (!opening.amount.equals(rest)) return NOT_KNOWN;
  const openedIn = periods.find((p) => p.day >= opening.day!);
  return { from: 'opening', year: openedIn?.year ?? year, closed: openedIn?.closed ?? closed, counter: await equity() };
}
