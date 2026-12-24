// Writes the approved rows of the guarantee register repair (guaranteeRegister.ts) through the step-10 guarantee
// services and postRepairJournal, and takes a run back.
//
// Every row is measured by findGuaranteeRegisterDiffs before and after it is written, and rolls its batch back
// when an account it touches, the counter account included, would end further from its register, or when the
// services arrive elsewhere than the plan the accountant approved.
import type { RootType } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { cancelTrail } from '../../utils/cancelClaim';
import { businessDay, fiscalYearOn, type PeriodRef } from '../../utils/periodGuard';
import { registerExistingGuaranteeInTx } from '../guarantees/guaranteeOpening';
import { cancelGuaranteeInTx, recomputeGuaranteeStatusInTx } from '../guarantees/guaranteePosting';
import { storedCutoverDay } from '../ledger/openingBalance';
import { holdRemaps } from '../systemAccountRemap';
import { guaranteeInputOf, lineOf } from './guaranteeLines';
import {
  GL_KEY, GUARANTEE_SCRIPT, LINE_KEY, STATUS_KEY, accountDiffs, dec, impactOf, lineRows, money, restFingerprint, restLine, restNow, statusRows, worse,
} from './guaranteeRegister';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { loadRegisterBaseline } from './repairImpact';
import { checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import type { ImpactRow, Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

/** entityType of the guarantee rows in the audit trail, as the routes write it. */
const GUARANTEE_ENTITY = 'project-guarantees';

const idOf = ({ row }: ApprovedRow, prefix: string): string | null => (row.key.startsWith(prefix) ? row.key.slice(prefix.length) : null);
const idsOf = (items: readonly ApprovedRow[], prefix: string): string[] => items.flatMap((i) => idOf(i, prefix) ?? []).sort();

/** Noon of the posting day a row was planned on, for reading it again under the locks. */
const plannedNow = ({ row }: ApprovedRow): Date => new Date(startOfBusinessDay(String(row.detail.posting_day)).getTime() + 12 * 3_600_000);

/** The rows of a run go by key, so a `GL-` row is written while the registrations it leaves room for are still open. */
const restOf = (tx: Tx, { row }: ApprovedRow, accountId: string) =>
  restNow(tx, accountId, String(row.detail.posting_day), new Decimal(String(row.detail.registered_by_other_rows)));

async function current(tx: Tx, items: readonly ApprovedRow[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const guaranteeIds = idsOf(items, STATUS_KEY);
  if (guaranteeIds.length > 0) {
    for (const row of await statusRows(tx, {}, guaranteeIds)) found.set(row.key, row.fingerprint);
  }
  const named = items.filter((i) => idOf(i, LINE_KEY));
  if (named.length > 0) {
    for (const { row } of await lineRows(tx, named.map((i) => lineOf(i.row)), plannedNow(named[0]))) found.set(row.key, row.fingerprint);
  }
  for (const item of items) {
    const accountId = idOf(item, GL_KEY);
    if (!accountId) continue;
    const { rest, note } = await restOf(tx, item, accountId);
    found.set(item.row.key, restFingerprint(accountId, rest, note, item.row.detail, item.row.originFiscalYear, item.row.fiscalYear));
  }
  return found;
}

/** Runs one row and refuses it when an account it touches ends further from the register than before. */
async function measured<T>(tx: Tx, item: ApprovedRow, now: Date, run: () => Promise<T>): Promise<T> {
  const touched = new Set((item.row.impact ?? []).map((i) => i.key));
  const day = businessToday(now);
  const before = await accountDiffs(tx, day);
  const result = await run();
  for (const { accountId, accountNumber, difference } of (await accountDiffs(tx, day)).values()) {
    const was = dec(before.get(accountId)?.difference ?? 0);
    if (touched.has(accountId) && dec(difference).abs().greaterThan(was.abs().plus('0.01'))) {
      throw new Error(`${item.row.key} would move account ${accountNumber} away from the register: ${was.toFixed(2)} -> ${difference.toFixed(2)}`);
    }
  }
  return result;
}

/** The facts an undo compares: a settlement since the run, or a cancel, refuses it. */
async function guaranteeNow(tx: Tx, id: string): Promise<unknown> {
  return tx.projectGuarantee.findUnique({
    where: { id }, select: { status: true, amount: true, settlements: { where: { isCancelled: false }, select: { id: true }, orderBy: { id: 'asc' } } },
  });
}

async function applyReopen(tx: Tx, { row }: ApprovedRow, id: string, ctx: RepairRunContext): Promise<StepResult> {
  const before = await guaranteeNow(tx, id);
  const { status } = await recomputeGuaranteeStatusInTx(tx, id);
  if (status !== 'Disetor') throw new Error(`${row.key}: the guarantee is ${status} after its status was recomputed`);
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: GUARANTEE_ENTITY, entityId: id, before, after: await guaranteeNow(tx, id), undo: { kind: 'restore-columns', status: row.detail.status },
  });
  return {};
}

async function applyRegister(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const hadCutover = await storedCutoverDay(tx) !== null;
  const created = await registerExistingGuaranteeInTx(tx, guaranteeInputOf(lineOf(row), String(row.detail.party_id)), ctx.operatorId, ctx.now);
  const stored = [created.guaranteeAccountId, created.openingAsOf && businessDay(created.openingAsOf)].join(' from ');
  const approved = [row.detail.account_id, row.detail.counts_from].join(' from ');
  if (stored !== approved) throw new Error(`${row.key}: the service registered it on account ${stored}, the approved plan on ${approved}`);
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: GUARANTEE_ENTITY, entityId: created.id, before: null, after: await guaranteeNow(tx, created.id), undo: { kind: 'cancel-guarantee' },
  });
  if (!hadCutover) {
    // Other opening balances may rest on the date by the time of an undo, so the undo names it as left. It
    // belongs to no plan row: without an undo of its own it would keep the guarantee from being taken back.
    const cutoverDate = await storedCutoverDay(tx);
    await recordRepairItem(tx, { ...ctx, rowKey: undefined }, {
      action: 'store-cutover-date', entityType: 'CompanySettings', entityId: `cutover_date ${cutoverDate}`, before: { cutoverDate: null }, after: { cutoverDate }, undo: null,
    });
  }
  return {};
}

/** The counter account the accountant named, in the decision or in the column `counter`; null = the proposed one. */
function chosenCounter({ row, decision, counter }: ApprovedRow): string | null {
  if (!row.key.startsWith(GL_KEY)) {
    // A filled column must not pass unnoticed on a row that posts nothing.
    if (counter !== '') throw new Error(`${row.key}: only the ${GL_KEY} rows take a counter account`);
    return null;
  }
  const named = decision.startsWith('counter:') ? decision.slice('counter:'.length) : null;
  if (named !== null && counter !== '' && named !== counter) throw new Error(`${row.key}: the decision names the counter account ${named}, the column counter ${counter}`);
  return named ?? (counter || null);
}

/** The journal of a `GL-` row under its decision. */
async function restJournal(tx: Tx, item: ApprovedRow, accountId: string, now: Date) {
  const { row } = item;
  const chosen = chosenCounter(item);
  const number = chosen ?? String(row.detail.counter);
  const counter = await tx.account.findUnique({ where: { accountNumber: number }, select: { id: true } });
  if (!counter) throw new Error(`${row.key}: there is no account ${number}`);
  if (counter.id === accountId) throw new Error(`${row.key}: ${number} is the account itself`);
  const year = row.originFiscalYear ? await tx.fiscalYear.findUnique({ where: { name: row.originFiscalYear }, select: { id: true } }) : null;
  const own = restLine(accountId, dec(row.amount ?? 0));
  const input = {
    lines: [own, { accountId: counter.id, debit: own.credit, credit: own.debit }], allowRegister: true, plCounterApproved: chosen !== null, now,
    origin: year ? { fiscalYearId: year.id, closed: row.originClosed } : undefined,
  };
  const refusal = await checkRepairJournal(tx, input);
  if (refusal) throw new Error(`${row.key}: ${refusal.message}`);
  return input;
}

/**
 * The decisions dry run measured the counter account, but the fingerprint of the row does not hold its
 * register, and another row may have used the same counter since. Read after the posting, which holds both
 * accounts: the impact of taking the lines back, turned round, is what they did.
 */
async function assertRegistersKept(tx: Tx, key: string, lines: readonly RepairJournalLine[], now: Date): Promise<void> {
  const change = { lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })) };
  const back = impactOf(await loadRegisterBaseline(tx, [change], { now }), change);
  if (worse(back.map((i) => ({ ...i, before: i.after, after: i.before })))) {
    throw new Error(`${key}: the journal would move its counter account away from the register of that account, which changed since the dry run; make a new dry run`);
  }
}

async function applyRest(tx: Tx, item: ApprovedRow, accountId: string, ctx: RepairRunContext): Promise<StepResult> {
  const { row } = item;
  const journal = await restJournal(tx, item, accountId, ctx.now);
  const { journalId, entryNumber, created } = await postRepairJournal(tx, ctx, {
    ...journal, kind: 'register', id: `${accountId}-${businessToday(ctx.now)}`, createdBy: ctx.operatorId,
    narration: `penyesuaian akun ${row.detail.accounts} ke register uang jaminan (${ctx.approvalRef})`,
  });
  if (!created) throw new Error(`${row.key}: ${entryNumber} adjusted this account today already`);
  // The posting holds the account row now, as a registration does: what came in since the plan was read shows here.
  const { rest } = await restOf(tx, item, accountId);
  if (!rest.isZero()) throw new Error(`${row.key}: the difference changed while the run was writing, ${rest.toFixed(2)} would be left; make a new dry run`);
  await assertRegistersKept(tx, row.key, journal.lines, ctx.now);
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: 'JournalEntry', entityId: journalId, before: null, after: { status: 'Submitted' }, undo: { kind: 'void-journal' },
  });
  return { journalIds: [journalId] };
}

/** Role moves, then guarantees; the services take the fiscal year, the numbers and the accounts after them. */
async function lockGuarantees(tx: Tx, ids: readonly string[]): Promise<void> {
  await holdRemaps(tx);
  await tx.$queryRaw`SELECT id FROM project_guarantees WHERE id = ANY(${[...ids]}::text[]) ORDER BY id FOR UPDATE`;
}

export const guaranteeRegisterStep: RepairStep = {
  ledger: true,
  lock: (tx, items) => lockGuarantees(tx, idsOf(items, STATUS_KEY)),
  current,
  apply: (tx, item, ctx) => measured(tx, item, ctx.now, async () => {
    chosenCounter(item);
    const guaranteeId = idOf(item, STATUS_KEY);
    if (guaranteeId) return applyReopen(tx, item, guaranteeId, ctx);
    const accountId = idOf(item, GL_KEY);
    return accountId ? applyRest(tx, item, accountId, ctx) : applyRegister(tx, item, ctx);
  }),
};

/** The journal lines a row posts, for the effective CSV; only a `GL-` row has any. */
export async function previewGuaranteeRow(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  chosenCounter(item);
  const accountId = idOf(item, GL_KEY);
  if (!accountId) return [];
  const { lines } = await restJournal(tx, item, accountId, now);
  const fiscalYear = (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return lines.map((l) => {
    const a = accounts.get(l.accountId)!;
    return { accountNumber: a.accountNumber, accountName: a.name, rootType: a.rootType as RootType, debit: money(l.debit ?? 0), credit: money(l.credit ?? 0), fiscalYear };
  });
}

/** Impact of an approved row; the counter an accountant names for a `GL-` row may be a register account itself. */
export async function guaranteeImpact(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<ImpactRow[]> {
  const accountId = idOf(item, GL_KEY);
  if (!accountId) return item.row.impact ?? [];
  const { lines } = await restJournal(tx, item, accountId, now);
  const impact = impactOf(await loadRegisterBaseline(tx, [{ lines }], { now }), { lines });
  if (worse(impact)) throw new Error(`${item.row.key}: this counter account would move away from its own register`);
  return impact;
}

const undoTrail = ({ operatorId, approvalRef }: Pick<RepairRunContext, 'operatorId' | 'approvalRef'>) =>
  cancelTrail(operatorId, `Undo perbaikan data lama (${GUARANTEE_SCRIPT}, ${approvalRef})`);

/** The journal of a `GL-` row and its ledger rows: every period its void touches. */
async function journalPeriods(tx: Tx, id: string): Promise<PeriodRef[]> {
  const select = { date: true, fiscalYearId: true } as const;
  const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id }, select });
  return [journal, ...await tx.accountingLedgerEntry.findMany({ where: { referenceId: id, isCancelled: false }, select, orderBy: { id: 'asc' } })];
}

/** Listed in the order of the locks. The status and a registration are no posting, so they have no period of their own. */
export const guaranteeRegisterUndo: UndoHandlers = {
  'restore-columns': {
    periods: async () => [],
    lock: (tx, items) => lockGuarantees(tx, items.map((i) => i.entityId)),
    current: (tx, { entityId }) => guaranteeNow(tx, entityId),
    undo: async (tx, { entityId, undo }) => {
      await tx.projectGuarantee.update({ where: { id: entityId }, data: { status: String(undo?.status) } });
    },
  },
  'cancel-guarantee': {
    // Its date lies before the cut-over; cancelGuaranteeInTx checks the year it was registered in.
    periods: async () => [],
    lock: (tx, items) => lockGuarantees(tx, items.map((i) => i.entityId)),
    current: (tx, { entityId }) => guaranteeNow(tx, entityId),
    undo: (tx, { entityId }, ctx) => cancelGuaranteeInTx(tx, entityId, undoTrail(ctx)),
  },
  'void-journal': {
    periods: (tx, { entityId }) => journalPeriods(tx, entityId),
    current: (tx, { entityId }) => tx.journalEntry.findUnique({ where: { id: entityId }, select: { status: true } }),
    undo: async (tx, { entityId }, ctx) => { await voidRepairJournal(tx, entityId, undoTrail(ctx)); },
  },
};
