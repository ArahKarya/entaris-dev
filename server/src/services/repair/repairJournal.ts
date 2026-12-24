// The one way a repair script (plan step 11 §2.3) posts to the ledger, and takes such a journal back.
// It goes through postJournal with DOCUMENT_RULE, which lets a journal onto any account, so everything
// a correction must not touch is refused here with a code of its own: cash, stock value without its
// value row, register accounts, a subledger account without a party, and income or expense for an
// error that comes from a closed year (the year's result already sits in retained earnings).
//
// Dated the business day of the apply, never moved to another period: a closed or locked day is
// refused by the period guard. sourceKeys.repair names the finding, so posting it again returns the
// journal that is there.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { recalcPartyOutstanding } from '../../utils/accountBalance';
import { businessToday } from '../../utils/businessDate';
import type { SystemAccountRole } from '../../types/systemAccounts';
import type { CancelTrail } from '../../utils/cancelClaim';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { assertJournalLines, type NormalizedJournalLine } from '../../utils/journalLineRules';
import {
  PERIOD_CLOSED, PERIOD_LOCKED, assertPeriodOpen, assertPeriodsOpen, businessDay, holdFiscalYear,
} from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import {
  DOCUMENT_RULE, INVENTORY_ITEM, REGISTER_ACCOUNT_ROLES, assertPostableAccounts, findAccountProblems, loadControlAccountMap,
  type PostableRule, type RestrictedKind,
} from '../ledger/accountGuard';
import { cancelJournalsInTx, type JournalWithItems } from '../ledger/cancelJournals';
import { isRepairSourceKey, sourceKeys } from '../ledger/journalSource';
import { partyBalancesAsOf } from '../ledger/ledgerQueries';
import { lockArAccounts, postJournal } from '../ledger/postJournal';
import { systemAccounts } from '../systemAccounts';
import { assertRepairParties, loadRepairPartyRoles, type RepairPartyRole } from './repairParties';

type Tx = Prisma.TransactionClient;

export const REPAIR_CASH_ACCOUNT = 'REPAIR_CASH_ACCOUNT';
export const REPAIR_INVENTORY_ACCOUNT = 'REPAIR_INVENTORY_ACCOUNT';
export const REPAIR_REGISTER_ACCOUNT = 'REPAIR_REGISTER_ACCOUNT';
export const REPAIR_PARTY_REQUIRED = 'REPAIR_PARTY_REQUIRED';
export const REPAIR_FROM_EXCEEDS_BALANCE = 'REPAIR_FROM_EXCEEDS_BALANCE';
export const REPAIR_CLOSED_YEAR_PL = 'REPAIR_CLOSED_YEAR_PL';
export const REPAIR_ORIGIN_NOT_FOUND = 'REPAIR_ORIGIN_NOT_FOUND';
export const REPAIR_UNDO_PERIOD_CLOSED = 'REPAIR_UNDO_PERIOD_CLOSED';
export const REPAIR_JOURNAL_NOT_FOUND = 'REPAIR_JOURNAL_NOT_FOUND';

export interface RepairContext {
  /** Script name, e.g. 'e11-correction-journals'. */
  script: string;
  runId?: string;
}

/** The year an error comes from, which is not the year its correction is posted in. */
export interface RepairOrigin {
  fiscalYearId: string;
  /** As the plan row read it. The year may have been closed since, so originClosed asks the year as well. */
  closed: boolean;
}

export interface RepairJournalLine {
  accountId: string;
  debit?: Decimal.Value;
  credit?: Decimal.Value;
  partyId?: string | null;
  /**
   * The line only takes off what the account holds (REPAIR_FROM_EXCEEDS_BALANCE), which opens two
   * accounts closed to other lines: a subledger account without a party, and a group or inactive one.
   * An income or expense account holds only what its open years booked (LedgerFilter.openYearsOnly).
   */
  from?: boolean;
  memo?: string;
}

export interface RepairJournalInput {
  /** With `id`, the finding: sourceKeys.repair(script, kind, id). */
  kind: string;
  id: string;
  /** Default: the business day of `now`. */
  date?: Date;
  /** Prefixed with 'Perbaikan data lama (<script>): '. */
  narration: string;
  origin?: RepairOrigin;
  /** The accountant chose this income or expense account for an error from a closed year (counter:<account>). */
  plCounterApproved?: boolean;
  /** Counts as a manual party adjustment (partyAdjustments.ts). Only the correction journals (11.G1). */
  partyAdjust?: boolean;
  lines: readonly RepairJournalLine[];
  /** value-book: posted with the value row of the same amount (repairRevaluation.ts); align: the ledger follows the value book. */
  allowInventory?: 'value-book' | 'align';
  /** Only the register scripts (11.A1-11.A3) and 11.G1. */
  allowRegister?: boolean;
  /** User id of --operator-user. */
  createdBy: string;
  now?: Date;
}

export interface PostedRepairJournal {
  journalId: string;
  entryNumber: string;
  /** false: the finding was corrected before, by the journal returned. */
  created: boolean;
}

/** A group that holds one of these as well is no inventory group: its other accounts may be anything. */
export const MIXED_GROUP_ROLES = ['CASH', 'EMPLOYEE_ADVANCE'] as const satisfies readonly SystemAccountRole[];

/**
 * Not a stock account by role, but in the group of one: findInventoryGlDiffs compares those too. The
 * group is skipped when it also holds cash or employee advances, as in cashBookRule.
 */
const OUTSIDE_INVENTORY_RULE: PostableRule = {
  ...DOCUMENT_RULE,
  allowGroupOrInactive: true,
  outsideGroupOf: { role: 'INVENTORY', code: REPAIR_INVENTORY_ACCOUNT, unlessHolds: MIXED_GROUP_ROLES },
};

/** For an account whose every line takes its balance off (RepairJournalLine.from). */
const FROM_RULE: PostableRule = { ...DOCUMENT_RULE, allowGroupOrInactive: true };

const INVENTORY_KINDS: readonly RestrictedKind[] = ['INVENTORY', INVENTORY_ITEM];

type Line = NormalizedJournalLine & { from: boolean };

interface AccountFacts {
  accountNumber: string;
  name: string;
  rootType: string;
  /** A group or inactive account: only `from` lines may post to it. */
  retired: boolean;
}

/** The business day a repair is dated, as the UTC midnight documents are stored at. */
export function repairDate(input: { date?: Date; now?: Date }): Date {
  return new Date(`${input.date ? businessDay(input.date) : businessToday(input.now)}T00:00:00.000Z`);
}

/**
 * Takes the finding's key until the transaction ends and returns its journal in force, or null. A
 * voided journal does not count: the finding can be corrected again after an undo.
 */
export async function claimRepairKey(tx: Tx, sourceKey: string): Promise<PostedRepairJournal | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${sourceKey}))`;
  const journal = await tx.journalEntry.findFirst({
    where: { sourceKey, status: 'Submitted' }, select: { id: true, entryNumber: true },
  });
  return journal && { journalId: journal.id, entryNumber: journal.entryNumber, created: false };
}

const amountOf = (v: Decimal.Value | undefined): string => new Decimal(v ?? 0).toFixed();

function normalizeLines(lines: readonly RepairJournalLine[]): Line[] {
  const checked = assertJournalLines(lines.map((l) => ({
    accountId: l.accountId, debit: amountOf(l.debit), credit: amountOf(l.credit), partyId: l.partyId, description: l.memo,
  })));
  return checked.map((l, i) => ({ ...l, from: lines[i].from === true }));
}

/** The accounts among `ids` that hold stock value: by role, as an item's account, or in the inventory group. */
export async function inventoryAccountsAmong(tx: Tx, ids: readonly string[]): Promise<ReadonlySet<string>> {
  const control = await loadControlAccountMap(tx);
  const inGroup = await findAccountProblems(tx, ids, OUTSIDE_INVENTORY_RULE);
  return new Set(ids.filter((id) => control.get(id)?.some((k) => INVENTORY_KINDS.includes(k))
    || inGroup.get(id)?.code === REPAIR_INVENTORY_ACCOUNT));
}

export function inventoryRefusal(label: string): BusinessError {
  return new BusinessError(`Akun ${label} adalah akun persediaan; koreksinya harus bersama buku nilai stok.`, REPAIR_INVENTORY_ACCOUNT);
}

/** Whether the error comes from a closed year, by the plan row or by the year itself. */
export async function originClosed(tx: Tx, origin: RepairOrigin | undefined): Promise<boolean> {
  if (!origin) return false;
  const year = await tx.fiscalYear.findUnique({ where: { id: origin.fiscalYearId }, select: { isClosed: true } });
  if (!year) throw new BusinessError('Tahun buku asal kesalahan tidak ditemukan.', REPAIR_ORIGIN_NOT_FOUND);
  return origin.closed || year.isClosed;
}

/** What decides whether a repair journal may be posted, apart from its period and its key. */
export type RepairJournalShape = Pick<
  RepairJournalInput, 'lines' | 'date' | 'now' | 'origin' | 'plCounterApproved' | 'allowInventory' | 'allowRegister'
>;

interface PreparedJournal {
  lines: readonly Line[];
  ids: readonly string[];
  accounts: ReadonlyMap<string, AccountFacts>;
  roles: ReadonlyMap<string, RepairPartyRole>;
  lineRules: ReadonlyMap<string, PostableRule>;
}

/** Reads the accounts of the lines and refuses what assertRepairLines refuses. Takes no lock. */
async function prepareJournal(tx: Tx, input: RepairJournalShape): Promise<PreparedJournal> {
  const lines = normalizeLines(input.lines);
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const rows = await tx.account.findMany({
    where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true, rootType: true, isGroup: true, isActive: true },
  });
  const accounts = new Map<string, AccountFacts>(rows.map((a) => [a.id, { ...a, retired: a.isGroup || !a.isActive }]));
  const roles = await loadRepairPartyRoles(tx, ids);
  await assertRepairLines(tx, lines, { ...input, closedOrigin: await originClosed(tx, input.origin) }, accounts, roles);
  const emptied = ids.filter((id) => accounts.get(id)?.retired && lines.every((l) => l.accountId !== id || l.from));
  return { lines, ids, accounts, roles, lineRules: new Map(emptied.map((id) => [id, FROM_RULE])) };
}

/** Refuses the first line on an account a repair journal may not touch, or not in this way. */
async function assertRepairLines(
  tx: Tx,
  lines: readonly Line[],
  input: RepairJournalShape & { closedOrigin: boolean },
  accounts: ReadonlyMap<string, AccountFacts>,
  roles: ReadonlyMap<string, RepairPartyRole>,
): Promise<void> {
  const ids = [...accounts.keys()];
  const cash = new Set(await systemAccounts.getCashAccountIds(tx));
  const inventory = input.allowInventory ? new Set<string>() : await inventoryAccountsAmong(tx, ids);
  const control = input.allowRegister ? new Map<string, readonly RestrictedKind[]>() : await loadControlAccountMap(tx, REGISTER_ACCOUNT_ROLES);
  for (const line of lines) {
    const id = line.accountId;
    const acc = accounts.get(id);
    if (!acc) continue; // postJournal names a missing account.
    const label = `${acc.accountNumber} ${acc.name}`;
    if (cash.has(id)) {
      throw new BusinessError(`Akun ${label} adalah akun kas atau bank; jurnal perbaikan tidak boleh mengubahnya. Catat uangnya lewat dokumennya.`, REPAIR_CASH_ACCOUNT);
    }
    if (inventory.has(id)) throw inventoryRefusal(label);
    if (control.get(id)?.some((k) => (REGISTER_ACCOUNT_ROLES as readonly RestrictedKind[]).includes(k))) {
      throw new BusinessError(`Akun ${label} harus sama dengan registernya (aset tetap, uang jaminan, atau uang karyawan); koreksinya lewat skrip register itu.`, REPAIR_REGISTER_ACCOUNT);
    }
    if (roles.has(id) && !line.partyId && !line.from) {
      throw new BusinessError(`Baris ke akun ${label} wajib menyebut pihaknya.`, REPAIR_PARTY_REQUIRED);
    }
    if (input.closedOrigin && !input.plCounterApproved && (acc.rootType === 'REVENUE' || acc.rootType === 'EXPENSE')) {
      throw new BusinessError(`Kesalahan ini berasal dari tahun buku tertutup, jadi akun ${label} (laba rugi) tidak dipakai. Lawannya Laba Ditahan, kecuali akuntan memilih akun ini per baris.`, REPAIR_CLOSED_YEAR_PL);
    }
  }
}

/**
 * What an account holds as debit - credit: of one party (null = the rows without one) on a subledger
 * account, of all rows elsewhere; on an income or expense account, of its open years only.
 */
async function heldOn(tx: Tx, day: string, accountId: string, facts: AccountFacts, party: string | null | undefined): Promise<Decimal> {
  const openYearsOnly = facts.rootType === 'REVENUE' || facts.rootType === 'EXPENSE';
  const balances = await partyBalancesAsOf(tx, day, [accountId], { openYearsOnly });
  const held = party === undefined
    ? [...balances.values()].reduce((sum, b) => sum.add(b.toString()), new Decimal(0))
    : new Decimal(balances.get(party)?.toString() ?? 0);
  return facts.rootType === 'ASSET' || facts.rootType === 'EXPENSE' ? held : held.neg();
}

/** What is left of a balance once the `pending` lines on it are posted; lines that would add to it do not count. */
function heldAfter(held: Decimal, pending: readonly RepairJournalLine[], accountId: string, party: string | null | undefined): Decimal {
  const own = pending.filter((l) => l.accountId === accountId && (party === undefined || (l.partyId ?? null) === party));
  const taken = own.reduce((sum, l) => sum.add((held.isNeg() ? l.debit : l.credit) ?? 0), new Decimal(0));
  return held.isNeg() ? Decimal.min(held.add(taken), 0) : Decimal.max(held.minus(taken), 0);
}

/**
 * The `from` lines may only bring what the account holds closer to zero, on the day of the journal and
 * today. Lines on the same balance count together. A posting holds the account rows.
 */
async function assertFromBalances(
  tx: Tx, input: Pick<RepairJournalInput, 'date' | 'now'>, { lines, accounts, roles }: PreparedJournal, pending: readonly RepairJournalLine[] = [],
): Promise<void> {
  const days = new Set([businessDay(repairDate(input)), businessToday(input.now)]);
  const taken = new Map<string, { accountId: string; party: string | null | undefined; debit: Decimal; credit: Decimal }>();
  for (const l of lines.filter((line) => line.from)) {
    const party = roles.has(l.accountId) ? l.partyId : undefined;
    const key = `${l.accountId}|${party ?? ''}`;
    const sum = taken.get(key) ?? { accountId: l.accountId, party, debit: new Decimal(0), credit: new Decimal(0) };
    taken.set(key, { ...sum, debit: sum.debit.add(l.debit.toString()), credit: sum.credit.add(l.credit.toString()) });
  }
  for (const { accountId, party, debit, credit } of taken.values()) {
    const facts = accounts.get(accountId);
    if (!facts) continue;
    for (const day of days) {
      const held = heldAfter(await heldOn(tx, day, accountId, facts, party), pending, accountId, party);
      if (credit.lte(Decimal.max(held, 0)) && debit.lte(Decimal.max(held.neg(), 0))) continue;
      throw new BusinessError(
        `Akun ${facts.accountNumber} ${facts.name} hanya memegang ${held.toFixed(2)} (debit - kredit) per ${day}; baris asal tidak boleh mengambil debit ${debit.toFixed(2)} dan kredit ${credit.toFixed(2)}.`,
        REPAIR_FROM_EXCEEDS_BALANCE,
      );
    }
  }
}

/** The journal number taken under the locks postJournal takes, in its order, so the balances read next stay as they are. */
async function numberUnderAccountLocks(tx: Tx, date: Date, accountIds: readonly string[]): Promise<string> {
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'jurnal');
  await lockArAccounts(tx, accountIds);
  const entryNumber = await generateDocumentNumber(tx, 'JV', date, fiscalYear.id);
  await lockAccounts(tx, accountIds);
  return entryNumber;
}

/**
 * Why postRepairJournal would refuse these lines now, or null: the dry-run's side of the same checks.
 * It takes no lock, so it runs in a READ ONLY transaction, and leaves out the period, which a dry-run
 * reads without locks as well. `pending`: lines of the journals the same run posts before this one, so
 * that two of them do not take the same balance.
 */
export async function checkRepairJournal(
  tx: Tx, input: RepairJournalShape & { pending?: readonly RepairJournalLine[] },
): Promise<BusinessError | null> {
  try {
    const prepared = await prepareJournal(tx, input);
    await assertPostableAccounts(tx, prepared.ids, DOCUMENT_RULE, { lineRules: prepared.lineRules });
    await assertRepairParties(tx, prepared.lines, prepared.roles);
    await assertFromBalances(tx, input, prepared, input.pending);
    return null;
  } catch (err) {
    if (err instanceof BusinessError) return err;
    throw err;
  }
}

/**
 * Posts the correction of one finding, or returns the journal that already corrects it. Refused with
 * the REPAIR_* codes above, PERIOD_CLOSED / PERIOD_LOCKED, the ACCOUNT_* and PARTY_* codes of
 * postJournal, and JOURNAL_UNBALANCED.
 *
 * SYSTEM_DOC, so the party subledgers do not follow it: only the ledger side of a party moves. With
 * partyAdjust it is MANUAL, both sides move, and the parties' outstanding is recalculated.
 */
export async function postRepairJournal(tx: Tx, ctx: RepairContext, input: RepairJournalInput): Promise<PostedRepairJournal> {
  const sourceKey = sourceKeys.repair(ctx.script, input.kind, input.id);
  const existing = await claimRepairKey(tx, sourceKey);
  if (existing) return existing;

  // A close of the origin year either waits for this journal or is seen by it.
  if (input.origin) await holdFiscalYear(tx, input.origin.fiscalYearId, 'jurnal');
  const prepared = await prepareJournal(tx, input);
  const { lines, ids, roles } = prepared;
  const date = repairDate(input);

  // postJournal knows no party on Hutang Belum Ditagih, so a journal with one has its parties checked here.
  const accrued = lines.some((l) => l.partyId && roles.get(l.accountId) === 'ACCRUED_PAYABLE');
  let entryNumber: string | undefined;
  if (accrued || lines.some((l) => l.from)) {
    entryNumber = await numberUnderAccountLocks(tx, date, ids);
    await assertFromBalances(tx, input, prepared);
  }
  if (accrued) await assertRepairParties(tx, lines, roles, { lock: true });
  const prefix = `Perbaikan data lama (${ctx.script}): `;

  const { journal } = await postJournal(tx, {
    date,
    narration: input.narration.startsWith(prefix) ? input.narration : `${prefix}${input.narration}`,
    lines,
    sourceType: input.partyAdjust ? 'MANUAL' : 'SYSTEM_DOC',
    sourceKey,
    createdBy: input.createdBy,
    entryNumber,
    accountRule: DOCUMENT_RULE,
    lineRules: prepared.lineRules,
    // The only lines without a party on a subledger account left here are `from` lines.
    partyRule: accrued ? 'off' : lines.some((l) => roles.has(l.accountId) && !l.partyId) ? 'allowedOnly' : 'strict',
    partyEffect: input.partyAdjust ? 'recalc' : 'none',
    now: input.now,
  });
  return { journalId: journal.id, entryNumber: journal.entryNumber, created: true };
}

/** REPAIR_UNDO_PERIOD_CLOSED unless every period the journal touches is open: its own and those of its ledger rows. */
async function assertUndoPeriodsOpen(tx: Tx, journal: JournalWithItems): Promise<void> {
  const rows = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journal.id }, select: { date: true, fiscalYearId: true },
  });
  const refs = [journal, ...rows].flatMap(({ date, fiscalYearId }) => [{ date }, { date, fiscalYearId }]);
  try {
    await assertPeriodsOpen(tx, refs, 'jurnal');
  } catch (err) {
    if (!(err instanceof BusinessError) || (err.code !== PERIOD_CLOSED && err.code !== PERIOD_LOCKED)) throw err;
    throw new BusinessError(
      `Jurnal perbaikan ${journal.entryNumber} ada di periode yang sudah ditutup atau dikunci, jadi tidak bisa di-undo. Buat jurnal koreksi baru di periode berjalan.`,
      REPAIR_UNDO_PERIOD_CLOSED,
    );
  }
}

/**
 * Voids the journal of a repair for the undo of its run; false when it was voided before. The parties
 * of a party adjustment are recalculated here, because cancelJournalsInTx leaves that to its caller.
 * A journal linked to a value row (repairRevaluation.ts) needs reverseMovement first, or the value
 * book keeps what the ledger gave back.
 */
export async function voidRepairJournal(tx: Tx, journalId: string, trail?: CancelTrail): Promise<boolean> {
  const journal = await tx.journalEntry.findUnique({ where: { id: journalId }, include: { items: true } });
  if (!journal || !isRepairSourceKey(journal.sourceKey)) {
    throw new BusinessError('Jurnal perbaikan data tidak ditemukan.', REPAIR_JOURNAL_NOT_FOUND);
  }
  await assertUndoPeriodsOpen(tx, journal);
  const voided = await cancelJournalsInTx(tx, [journal], { label: 'jurnal', trail });
  if (voided.length === 0) return false;
  if (journal.sourceType === 'MANUAL') {
    const partyIds = [...new Set(journal.items.flatMap((i) => (i.partyId ? [i.partyId] : [])))].sort();
    for (const partyId of partyIds) await recalcPartyOutstanding(tx, partyId);
  }
  return true;
}
