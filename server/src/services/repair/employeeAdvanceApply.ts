// Writes the approved rows of the employee advance repair (employeeAdvance.ts) through the step-10 services and
// postRepairJournal, and takes a run back.
//
// The rows are written in key order (employeeAdvanceAnswers.ts), also over batches, so a return finds the
// advance and the opening it needs. Lock order: role moves, cash book rows, requests, their closing journals,
// fiscal years, employees; the services take account rows last.
import type { RootType } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, businessDayOf, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { cancelTrail } from '../../utils/cancelClaim';
import { fiscalYearOn, holdFiscalYear, type PeriodRef } from '../../utils/periodGuard';
import { assertAdvanceNotReturned, assignCashBookRowEmployeeInTx, lockEmployees } from '../cashBookEmployee';
import { lockAccounts } from '../coa/accountStructure';
import { assertOpeningsCovered, lockLoweredAdvances } from '../employeeAdvanceCover';
import { cancelAdvanceOpeningInTx, registerAdvanceOpeningInTx } from '../employeeAdvanceOpening';
import { lockRequestJournals, recordRequestJournalInTx } from '../paymentRequestJournals';
import { lockRemaps } from '../systemAccountRemap';
import { mappedAccount } from '../systemAccounts';
import { ADVANCE_KEY, OPENING_KEY, REQUEST_KEY, REST_KEY, RETURN_KEY, answersOfRows } from './employeeAdvanceAnswers';
import { EMPLOYEE_ADVANCE_SCRIPT, LINK, dec, differenceOn, impactOf, money, planEmployeeAdvance, registerChange, restLine, type AdvanceRepairScope } from './employeeAdvance';
import { linkFits } from './employeeAdvanceClosing';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { loadRegisterBaseline, worsens, type RegisterChange } from './repairImpact';
import { checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import type { ImpactRow, RepairPlanRow, Tx } from './repairPlan';
import type { UndoContext, UndoHandlers } from './repairUndo';

const utcDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const idOf = (row: Pick<RepairPlanRow, 'key'>, ...prefixes: string[]): string[] => prefixes.flatMap((p) => (row.key.startsWith(p) ? [row.key.slice(p.length)] : []));
const idsOf = (items: readonly ApprovedRow[], ...prefixes: string[]): string[] => items.flatMap((i) => idOf(i.row, ...prefixes));
const linkedNumber = ({ decision }: Pick<ApprovedRow, 'decision'>): string | null => (decision.startsWith(LINK) ? decision.slice(LINK.length) : null);

const CASH_ROW = 'CashBookDraftRow';
const REQUEST = 'payment-requests';

// ---- facts an undo compares ----

async function cashRowState(tx: Tx, id: string) {
  const row = await tx.cashBookDraftRow.findUnique({ where: { id }, select: { employeeId: true, journalEntryId: true } });
  const journal = row?.journalEntryId ? await tx.journalEntry.findUnique({ where: { id: row.journalEntryId }, select: { status: true } }) : null;
  return row && { ...row, journalStatus: journal?.status ?? null };
}

/** What the repair writes, and what anyone going on with the settlement would change. */
async function requestState(tx: Tx, id: string) {
  const request = await tx.paymentRequest.findUnique({
    where: { id },
    select: {
      status: true, journalEntryId: true, settlementStatus: true, settlementJournalId: true, settlementDate: true, settlementNote: true, settlementDeadline: true,
      journals: { select: { journalEntryId: true, kind: true, advanceAmount: true, journalEntry: { select: { status: true } } }, orderBy: { journalEntryId: 'asc' } },
      _count: { select: { settlementLines: true } },
    },
  });
  return request && { ...request, journals: request.journals.map((j) => ({ ...j, advanceAmount: j.advanceAmount.toFixed(2) })) };
}

const openingState = (tx: Tx, id: string) =>
  tx.employeeAdvanceOpening.findUnique({ where: { id }, select: { employeeId: true, accountId: true, amount: true, asOf: true, cancelledAt: true } });

// ---- apply ----

async function applyName(tx: Tx, { row }: ApprovedRow, id: string, ctx: RepairRunContext): Promise<void> {
  const before = await cashRowState(tx, id);
  await assignCashBookRowEmployeeInTx(tx, id, (await tx.user.findUniqueOrThrow({ where: { username: String(row.detail.employee) } })).id);
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: CASH_ROW, entityId: id, before, after: await cashRowState(tx, id), undo: { kind: 'restore-columns', day: row.detail.date },
  });
}

async function applyOpening(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<void> {
  const employee = await tx.user.findUniqueOrThrow({ where: { username: String(row.detail.employee) } });
  const opening = await registerAdvanceOpeningInTx(tx, {
    employeeId: employee.id, amount: row.amount!.toNumber(), asOf: String(row.detail.date),
    notes: String(row.detail.notes ?? `Perbaikan data lama (${ctx.script}, ${ctx.approvalRef})`),
  }, ctx.operatorId, ctx.now);
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: 'EmployeeAdvanceOpening', entityId: opening.id, before: null, after: await openingState(tx, opening.id), undo: { kind: 'cancel-advance-opening' },
  });
}

/** Opens the settlement, or records the journal that closed the advance as its settlement; no journal or ledger row changes. */
async function applyRequest(tx: Tx, item: ApprovedRow, id: string, ctx: RepairRunContext): Promise<void> {
  const { row } = item;
  const before = await requestState(tx, id);
  const number = linkedNumber(item);
  const journal = number === null ? null : await tx.journalEntry.findFirstOrThrow({ where: { entryNumber: number, status: 'Submitted' }, select: { id: true, date: true } });
  const day = journal && businessDayOf(journal.date);
  if (journal && day) {
    await recordRequestJournalInTx(tx, { paymentRequestId: id, journalEntryId: journal.id, kind: 'SETTLEMENT', originDay: utcDay(day), advanceAmount: dec(row.amount!) });
  }
  const { count } = await tx.paymentRequest.updateMany({
    where: { id, status: 'PAID', settlementStatus: null },
    data: journal && day ? { settlementStatus: 'SETTLED', settlementJournalId: journal.id, settlementDate: utcDay(day) } : { settlementStatus: 'OPEN' },
  });
  if (count !== 1) throw new Error(`${String(row.detail.document)} is no longer a paid request without a settlement`);
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: REQUEST, entityId: id, before, after: await requestState(tx, id),
    undo: journal ? { kind: 'unlink-request-journal', journalId: journal.id } : { kind: 'restore-columns' },
  });
}

/** The journal of a REST- row under its decision: `apply` puts it on retained earnings, `counter:<account>` or the column counter elsewhere. */
async function restJournal(tx: Tx, { row, decision, counter }: ApprovedRow, now: Date) {
  const [accountId] = idOf(row, REST_KEY);
  const named = decision.startsWith('counter:') ? decision.slice('counter:'.length) : null;
  if (named !== null && counter !== '' && named !== counter) throw new Error(`${row.key}: the decision names the counter account ${named}, the column counter ${counter}`);
  const chosen = named ?? (counter || null);
  const other = chosen === null ? await mappedAccount(tx, 'RETAINED_EARNINGS') : await tx.account.findUnique({ where: { accountNumber: chosen }, select: { id: true } });
  if (!other) throw new Error(`${row.key}: there is no account ${chosen}`);
  const own = restLine(accountId, dec(row.amount!));
  const year = await tx.fiscalYear.findUnique({ where: { name: row.originFiscalYear ?? '' }, select: { id: true } });
  const input = {
    lines: [own, { accountId: other.id, debit: own.credit, credit: own.debit }], allowRegister: true, plCounterApproved: chosen !== null, now,
    origin: year ? { fiscalYearId: year.id, closed: row.originClosed } : undefined,
  };
  const refusal = await checkRepairJournal(tx, input);
  if (refusal) throw new Error(`${row.key}: ${refusal.message}`);
  return { accountId, input };
}

async function applyRest(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const { accountId, input } = await restJournal(tx, item, ctx.now);
  const today = businessToday(ctx.now);
  const { journalId, entryNumber, created } = await postRepairJournal(tx, ctx, {
    ...input, kind: 'register', id: `${accountId}-${today}`, createdBy: ctx.operatorId, narration: `penyesuaian akun ${String(item.row.detail.accounts)} ke buku pembantu uang muka karyawan (${ctx.approvalRef})`,
  });
  if (!created) throw new Error(`${item.row.key}: ${entryNumber} adjusted this account today already`);
  // The posting holds the account row now: what came in since the plan was read shows here.
  const left = await differenceOn(tx, accountId, today);
  if (!left.isZero()) throw new Error(`${item.row.key}: the difference changed while the run was writing, ${left.toFixed(2)} would be left; make a new dry run`);
  await recordRepairItem(tx, ctx, {
    action: item.row.action, entityType: 'JournalEntry', entityId: journalId, before: null, after: { status: 'Submitted' }, undo: { kind: 'void-journal' },
  });
  return { journalIds: [journalId] };
}

const lockRows = (tx: Tx, table: 'cash_book_draft_rows' | 'payment_requests', ids: readonly string[]) => (table === 'payment_requests'
  ? tx.$queryRaw`SELECT id FROM payment_requests WHERE id = ANY(${[...ids]}::text[]) ORDER BY id FOR UPDATE`
  : tx.$queryRaw`SELECT id FROM cash_book_draft_rows WHERE id = ANY(${[...ids]}::text[]) ORDER BY id FOR UPDATE`);

async function lock(tx: Tx, items: readonly ApprovedRow[]): Promise<void> {
  const openings = items.filter((i) => i.row.key.startsWith(OPENING_KEY));
  if (openings.length > 0) await lockRemaps(tx);
  await lockRows(tx, 'cash_book_draft_rows', idsOf(items, ADVANCE_KEY, RETURN_KEY));
  await lockRows(tx, 'payment_requests', idsOf(items, REQUEST_KEY));
  await lockRequestJournals(tx, await tx.journalEntry.findMany({ where: { entryNumber: { in: items.flatMap((i) => linkedNumber(i) ?? []) } }, select: { id: true } }));
  for (const day of [...new Set(openings.map((i) => String(i.row.detail.date)))].sort()) {
    const year = await fiscalYearOn(tx, startOfBusinessDay(day));
    if (year) await holdFiscalYear(tx, year.id, 'uang muka');
  }
  const usernames = items.flatMap((i) => (i.row.key.startsWith(REQUEST_KEY) ? [] : i.row.detail.employee ?? [])).map(String);
  await lockEmployees(tx, (await tx.user.findMany({ where: { username: { in: usernames } }, select: { id: true } })).map((u) => u.id));
}

export const employeeAdvanceStep = (scope: AdvanceRepairScope): RepairStep => ({
  ledger: true,
  lock,
  // Planned again from the answers of the batch: what an earlier batch wrote is stored by now.
  current: async (tx, items) => {
    const now = new Date(startOfBusinessDay(String(items[0].row.detail.as_of)).getTime() + 12 * 3_600_000);
    return new Map((await planEmployeeAdvance(tx, answersOfRows(items.map((i) => i.row)), now, scope)).map((r) => [r.key, r.fingerprint]));
  },
  apply: async (tx, item, ctx) => {
    const [cashRow] = idOf(item.row, ADVANCE_KEY, RETURN_KEY);
    const [request] = idOf(item.row, REQUEST_KEY);
    if (item.row.key.startsWith(REST_KEY)) return applyRest(tx, item, ctx);
    return cashRow ? applyName(tx, item, cashRow, ctx) : request ? applyRequest(tx, item, request, ctx) : applyOpening(tx, item, ctx);
  },
});

// ---- dry run with decisions ----

/** The journal lines a row posts; only a REST- row has any. */
export async function previewEmployeeAdvanceRow(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  if (!item.row.key.startsWith(REST_KEY)) return [];
  const { input } = await restJournal(tx, item, now);
  const fiscalYear = (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: input.lines.map((l) => l.accountId) } }, select: { id: true, accountNumber: true, name: true, rootType: true } })).map((a) => [a.id, a]));
  return input.lines.map(({ accountId, debit, credit }) => {
    const a = accounts.get(accountId)!;
    return { accountNumber: a.accountNumber, accountName: a.name, rootType: a.rootType as RootType, debit: money(debit ?? 0), credit: money(credit ?? 0), fiscalYear };
  });
}

/** Register differences a row moves under its decision, on its own. */
async function ownImpact(tx: Tx, item: ApprovedRow, now: Date): Promise<ImpactRow[]> {
  const { row } = item;
  if (row.key.startsWith(REST_KEY)) {
    const { accountId, input } = await restJournal(tx, item, now);
    // Named for its own sake: a former account of the role has no mapping to find it by.
    const change: RegisterChange = { ...registerChange(accountId, new Decimal(0)), lines: input.lines };
    const impact = impactOf(await loadRegisterBaseline(tx, [change], { now }), change);
    if (worsens(impact.map((i) => ({ ...i, before: dec(i.before), after: dec(i.after) })))) throw new Error(`${row.key}: this counter account would move away from its own register`);
    return impact;
  }
  // The plan shows what linking does; an opened request stays registered in full.
  return (row.impact ?? []).map((i) => (row.key.startsWith(REQUEST_KEY) && linkedNumber(item) === null ? { ...i, after: i.before } : i));
}

/**
 * Impact of the approved rows one after the other, as they are written. Refuses decisions that hold one by one
 * and not together: a journal linked to two requests, or two journals of which something already took one back.
 */
export async function employeeAdvanceImpacts(tx: Tx, items: readonly ApprovedRow[], { now }: { now: Date }): Promise<Map<string, ImpactRow[]>> {
  const out = new Map<string, ImpactRow[]>();
  const reached = new Map<string, ImpactRow['after']>();
  const links: { number: string; document: string; day: string; amount: Decimal }[] = [];
  for (const item of items) {
    // A filled column must not pass unnoticed.
    if (item.counter !== '' && !item.row.key.startsWith(REST_KEY)) throw new Error(`${item.row.key}: only the ${REST_KEY} rows take a counter account`);
    const impact = (await ownImpact(tx, item, now)).map((i): ImpactRow => {
      const before = reached.get(`${i.role} ${i.key}`) ?? i.before;
      return { ...i, before, after: before.plus(i.after.minus(i.before)) };
    });
    const number = linkedNumber(item);
    if (number !== null) {
      const document = String(item.row.detail.document);
      const other = links.find((l) => l.number === number);
      if (other) throw new Error(`${number} is named as the closing journal of ${other.document} and ${document}; it can settle only one request`);
      const day = businessDayOf((await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: number }, select: { date: true } })).date);
      const amount = dec(item.row.amount!);
      const linkedBefore = links.filter((l) => l.day < day).reduce((sum, l) => sum.plus(l.amount), new Decimal(0));
      const { key, before } = impact.find((i) => i.role === 'EMPLOYEE_ADVANCE')!;
      if (!linkFits(dec(before), amount, (await differenceOn(tx, key, addDays(day, -1))).plus(linkedBefore))) {
        throw new Error(`${number} (${document}) does not fit next to ${links.map((l) => l.number).join(', ')}: the ledger holds more for these requests than their closing journals took off`);
      }
      links.push({ number, document, day, amount });
    }
    for (const i of impact) reached.set(`${i.role} ${i.key}`, i.after);
    out.set(item.row.key, impact);
  }
  return out;
}

// ---- undo ----

const trailOf = (ctx: UndoContext) => cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${EMPLOYEE_ADVANCE_SCRIPT}, ${ctx.approvalRef})`);
const idsWithType = (items: readonly RepairItemRecord[], type: string): string[] => items.filter((i) => i.entityType === type).map((i) => i.entityId);
const NO_PERIOD = async (): Promise<PeriodRef[]> => [];

/** Takes the name off again. The service cannot leave a row without an employee, so its checks are made here. */
async function restoreName(tx: Tx, item: RepairItemRecord): Promise<void> {
  const row = await tx.cashBookDraftRow.findUniqueOrThrow({ where: { id: item.entityId }, select: { employeeId: true, txnType: true } });
  const employee = await tx.user.findUniqueOrThrow({ where: { id: row.employeeId ?? '' }, select: { id: true, fullName: true } });
  await lockEmployees(tx, [employee.id]);
  if (row.txnType === 'uang_muka') await assertAdvanceNotReturned(tx, { id: item.entityId, employeeId: employee.id }, String(item.undo?.day), employee.fullName);
  await tx.cashBookDraftRow.update({ where: { id: item.entityId }, data: { employeeId: (item.before as { employeeId: string | null }).employeeId } });
}

export const employeeAdvanceUndo: UndoHandlers = {
  'restore-columns': {
    periods: NO_PERIOD,
    lock: async (tx, items) => {
      await lockRows(tx, 'cash_book_draft_rows', idsWithType(items, CASH_ROW));
      await lockRows(tx, 'payment_requests', idsWithType(items, REQUEST));
    },
    current: (tx, item) => (item.entityType === CASH_ROW ? cashRowState(tx, item.entityId) : requestState(tx, item.entityId)),
    undo: async (tx, item) => {
      if (item.entityType === CASH_ROW) await restoreName(tx, item);
      else await tx.paymentRequest.update({ where: { id: item.entityId }, data: { settlementStatus: null } });
    },
  },
  'unlink-request-journal': {
    periods: NO_PERIOD,
    lock: async (tx, items) => { await lockRows(tx, 'payment_requests', items.map((i) => i.entityId)); },
    current: (tx, item) => requestState(tx, item.entityId),
    undo: async (tx, item) => {
      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: String(item.undo?.journalId) }, include: { items: { where: { credit: { gt: 0 } } } } });
      const mapped = await tx.systemAccountMapping.findMany({ where: { role: 'EMPLOYEE_ADVANCE' }, select: { accountId: true } });
      await lockAccounts(tx, [...journal.items, ...mapped].map((i) => i.accountId));
      await tx.paymentRequestJournal.delete({ where: { journalEntryId: journal.id } });
      await tx.paymentRequest.update({ where: { id: item.entityId }, data: { settlementStatus: null, settlementJournalId: null, settlementDate: null } });
      // The advance counts again from that day on: an opening registered since may have taken the money for it.
      await assertOpeningsCovered(tx, journal.items.map((i) => ({ accountId: i.accountId, day: businessDayOf(journal.date), createdAt: journal.createdAt })));
    },
  },
  // Refuses a closed year and an opening that was returned.
  'cancel-advance-opening': {
    periods: NO_PERIOD,
    lock: async (tx, items) => { await tx.$queryRaw`SELECT id FROM employee_advance_openings WHERE id = ANY(${items.map((i) => i.entityId)}::text[]) ORDER BY id FOR UPDATE`; },
    current: (tx, item) => openingState(tx, item.entityId),
    undo: async (tx, item, ctx) => { await cancelAdvanceOpeningInTx(tx, item.entityId, trailOf(ctx), ctx.now); },
  },
  'void-journal': {
    periods: (tx, item) => tx.journalEntry.findMany({ where: { id: item.entityId }, select: { date: true, fiscalYearId: true } }),
    current: (tx, item) => tx.journalEntry.findUnique({ where: { id: item.entityId }, select: { status: true } }),
    undo: async (tx, item, ctx) => {
      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: item.entityId }, include: { items: true } });
      const lowered = await lockLoweredAdvances(tx, journal);
      await voidRepairJournal(tx, journal.id, trailOf(ctx));
      await assertOpeningsCovered(tx, lowered);
    },
  },
};
