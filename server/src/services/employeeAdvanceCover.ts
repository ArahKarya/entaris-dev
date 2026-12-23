/**
 * What the employee advance account holds beyond the registered advances, day by day (E8-R11, plan step
 * 10 PR-10.E2b). An opening balance per employee names part of that money without a journal of its own, so
 * it needs the money on every day from its own on: one day short, and a return through the cash book
 * could take the account below zero. employeeAdvanceOpening.ts reads it when an opening is registered;
 * assertOpeningsCovered refuses to take the money away afterwards (Journal menu cancel, opening balance of
 * the account).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { loadAdvanceOpenings } from './cashBookEmployee';
import { lockAccounts } from './coa/accountStructure';
import { advancesPerAccount, loadAdvanceFacts, type AdvanceFacts } from './employeeAdvanceLedger';
import { documentNetsByDay, type Day } from './ledger/ledgerQueries';
import { loadFormerRoleMoves } from './ledger/partyRules';
import { loadRoleTrail, openingHolding, type OpeningPosition, type RoleTrail } from './ledger/roleAccountTrail';
import { findFormerResidues, type FormerResidue } from './systemAccountRemap';

type Tx = Prisma.TransactionClient;

/** Error code: without this money the account would hold less than the registered advances, openings included. */
export const ADVANCE_OPENING_UNCOVERED = 'ADVANCE_OPENING_UNCOVERED';

/** After every ledger row, future-dated ones included. */
const END_OF_LEDGER: Day = '9998-12-31';

export interface AdvanceCover {
  facts: AdvanceFacts;
  trail: RoleTrail;
  /** The account mapped today; null while the role is not mapped. */
  currentId: string | null;
  /** What a sweep would still move onto the current account. */
  residues: readonly FormerResidue[];
}

const mappedAccounts = async (tx: Tx): Promise<string[]> =>
  (await tx.systemAccountMapping.findMany({ where: { role: 'EMPLOYEE_ADVANCE' }, select: { accountId: true } })).map((m) => m.accountId);

export async function loadAdvanceCover(tx: Tx): Promise<AdvanceCover> {
  const [currentId = null] = await mappedAccounts(tx);
  const facts = await loadAdvanceFacts(tx);
  const trail = await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE');
  const residues = (await findFormerResidues(tx, 'EMPLOYEE_ADVANCE')).filter((r) => r.toAccountId === currentId);
  return { facts, trail, currentId, residues };
}

/** `accountId` and every account a role move may have taken its balance to. */
function reachable(trail: RoleTrail, accountId: string): string[] {
  return trail.steps.reduce((ids, s) => (ids.includes(s.fromAccountId) && !ids.includes(s.toAccountId) ? [...ids, s.toAccountId] : ids), [accountId]);
}

/**
 * The residues that belong to `accountId` on `day`. A cancelled document from before a role move leaves a
 * pair of opposite amounts on both accounts from the day of the move until the sweep: neither is free
 * money. At the end of the ledger the sweep of an account left without a reclass counts too.
 */
function residueOn(cover: AdvanceCover, accountId: string, day: Day): Decimal {
  const moved = (from: string): boolean => cover.trail.steps.some((s) => s.fromAccountId === from && s.day <= day);
  return cover.residues
    .filter((r) => r.fromAccountId !== accountId && (moved(r.fromAccountId) || (day === END_OF_LEDGER && accountId === cover.currentId)))
    .reduce((sum, r) => sum.plus(r.amount), new Decimal(0));
}

export interface UnregisteredDay {
  day: Day;
  /** The account the money stands on that day. */
  accountId: string;
  /** Ledger less registered advances; negative when more is registered than there is. */
  amount: Decimal;
}

/**
 * The unregistered balance at the end of `from.day` and of every later day it can drop on, followed over
 * role moves from the account of `from`. It drops only on a day with a credit or a new opening: a
 * registered advance raises both sides on the day of its journal.
 */
export async function unregisteredByDay(tx: Tx, cover: AdvanceCover, from: OpeningPosition): Promise<UnregisteredDay[]> {
  const nets = new Map<string, Awaited<ReturnType<typeof documentNetsByDay>>>();
  for (const id of reachable(cover.trail, from.accountId)) nets.set(id, await documentNetsByDay(tx, {}, { accountIds: [id] }));
  const credited = [...nets.values()].flat().filter((n) => n.netCredit.gt(0)).map((n) => n.day);
  const days = [...new Set([from.day, ...credited, ...cover.facts.openings.map((o) => o.day), END_OF_LEDGER])].filter((d) => d >= from.day).sort();
  return days.map((day) => {
    const accountId = openingHolding(cover.trail, from, day);
    const held = (nets.get(accountId) ?? [])
      .filter((n) => n.day <= day)
      .reduce((sum, n) => sum.plus(n.netDebit.toString()).minus(n.netCredit.toString()), new Decimal(0));
    const registered = advancesPerAccount(cover.facts, cover.trail, day).get(accountId) ?? 0;
    return { day, accountId, amount: held.minus(registered).plus(residueOn(cover, accountId, day)) };
  });
}

interface CancelledJournal {
  id: string;
  date: Date;
  createdAt: Date;
  items: ReadonlyArray<{ accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal }>;
}

/**
 * Before the Journal menu reverses a journal: the advance accounts the cancel takes money from, for
 * assertOpeningsCovered afterwards. Locks them with the other accounts of the journal and the one mapped today,
 * which every opening locks too. A cash book advance is left out: the sub-ledger goes down with it.
 */
export async function lockLoweredAdvances(tx: Tx, journal: CancelledJournal): Promise<OpeningPosition[]> {
  const mapped = await mappedAccounts(tx);
  const former = (await loadFormerRoleMoves(tx)).filter((m) => m.role === 'EMPLOYEE_ADVANCE').map((m) => m.accountId);
  const lowered = [...new Set([...mapped, ...former])].filter((id) => journal.items
    .filter((i) => i.accountId === id)
    .reduce((net, i) => net.plus(i.debit.toString()).minus(i.credit.toString()), new Decimal(0)).gt(0));
  if (lowered.length === 0) return [];
  if (await tx.cashBookDraftRow.count({ where: { journalEntryId: journal.id, txnType: 'uang_muka' } }) > 0) return [];
  await lockAccounts(tx, [...journal.items.map((i) => i.accountId), ...mapped]);
  return lowered.map((accountId) => ({ accountId, day: businessDayOf(journal.date), createdAt: journal.createdAt }));
}

/**
 * Refuses a change that took money from `lowered` when an opening balance per employee needs it: on some
 * day from then on, the account an opening stands on holds less than the advances registered there.
 * Called after the change, with the accounts locked.
 */
export async function assertOpeningsCovered(tx: Tx, lowered: readonly OpeningPosition[]): Promise<void> {
  if (lowered.length === 0) return;
  const openings = await loadAdvanceOpenings(tx);
  if (openings.length === 0) return;
  const trail = await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE');
  const used = new Set(openings.flatMap((o) => reachable(trail, o.accountId)));
  const relevant = lowered.filter((l) => reachable(trail, l.accountId).some((id) => used.has(id)));
  if (relevant.length === 0) return;

  const cover = await loadAdvanceCover(tx);
  for (const from of relevant) {
    const short = (await unregisteredByDay(tx, cover, from))
      .filter((d) => d.amount.lt(0) && openings.some((o) => o.day <= d.day && openingHolding(trail, o, d.day) === d.accountId))
      .reduce<UnregisteredDay | null>((worst, d) => (worst && worst.amount.lte(d.amount) ? worst : d), null);
    if (!short) continue;
    const account = await tx.account.findUniqueOrThrow({ where: { id: short.accountId }, select: { accountNumber: true, name: true } });
    throw new BusinessError(
      `Tanpa jumlah ini saldo ${account.accountNumber} ${account.name} kurang Rp ${short.amount.abs().toFixed(2)} dari kasbon yang terdaftar per karyawan. Batalkan dulu saldo awal kasbon karyawan yang memakainya.`,
      ADVANCE_OPENING_UNCOVERED,
    );
  }
}
