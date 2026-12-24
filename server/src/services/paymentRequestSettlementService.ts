/**
 * Pertanggungjawaban uang muka / perjalanan dinas — transactional operations
 * (stage 2), in the same style as paymentRequestService: load → check with the
 * pure rules → optimistic claim (`updateMany where settlementStatus IN (...)`,
 * a concurrent decision makes count 0 → STALE_STATUS_ERROR) → history row →
 * notification events returned for the route to dispatch after commit.
 *
 * Posting (finance step) writes one balanced journal per day the expenses belong to
 * (paymentRequest/expensePeriods.ts), each dated by postingDayFor and with its own
 * payment_request_journals row. When the advance role moved to another account since the payment,
 * a journal per move corrects what the settlement dates before it (paymentRequest/advanceHolding.ts).
 * Cancelling the posting voids all of them, or none when one sits in a closed period, and keeps the
 * rows as history.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { businessToday } from '../utils/businessDate';
import { cancelTrail } from '../utils/cancelClaim';
import { reserveDocumentNumbers } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { PERIOD_LOCKED, assertPeriodsOpen, businessDay } from '../utils/periodGuard';
import { BusinessError } from '../utils/errors';
import type { PaymentRequestSettlementDraftSchema } from '../utils/schemas';
import { lockAccounts } from './coa/accountStructure';
import { EMPLOYEE_REGISTER_RULE } from './ledger/accountGuard';
import { cancelJournalsInTx } from './ledger/cancelJournals';
import { sourceKeys } from './ledger/journalSource';
import { movedNarration, postingDayFor, type PostingDay } from './ledger/postingDay';
import { advanceHeldOn, advanceMoves, formerAdvanceAccounts, loadAdvanceHolding, sameHolding } from './paymentRequest/advanceHolding';
import {
  assertCashAccount,
  assertExpenseAccount,
  assertExpenseDates,
  addHistory,
  eventOf,
  loadRequest,
  lockRequest,
  postJournalInTx,
  resolveLineAccounts,
  resolveReimburseAccountId,
  type PrEvent,
} from './paymentRequestService';
import { activeSettlementJournals, advanceCredited, lockRequestJournals, recordRequestJournalInTx } from './paymentRequestJournals';
import {
  advanceMoveLines,
  buildSettlementJournals,
  checkCancelSettlementPosting,
  checkSettlementDecide,
  checkSettlementEditable,
  checkSettlementSubmittable,
  previewSettlementJournal,
  toJournalLine,
  type SettlementPreview,
  type SettlementPreviewJournal,
  type SettlementPreviewLine,
} from './paymentRequestSettlementRules';
import { STALE_STATUS_ERROR, checkReason, computeTotal, resolveSubmitStatus, type Actor, type Check } from './paymentRequestRules';
import { assertPersonDecidesMoney } from './serviceAccount';
import { REMAP_SOURCE_RULE } from './systemAccountRemap';

type Tx = Prisma.TransactionClient;
export type SettlementDraftInput = z.infer<typeof PaymentRequestSettlementDraftSchema>;
type LineAccounts = ReadonlyArray<{ id: string; expenseAccountId: string | null }>;

const assertOk = (check: Check): void => {
  if (!check.ok) throw new BusinessError(check.error);
};

const utcDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const toDay = (d: string | null | undefined): Date | null => (d ? utcDay(d) : null);

/** Claim the settlement status of a PAID request; a concurrent change → stale error. */
async function claimSettlement(tx: Tx, id: string, from: readonly string[], data: Prisma.PaymentRequestUncheckedUpdateManyInput) {
  const res = await tx.paymentRequest.updateMany({ where: { id, status: 'PAID', settlementStatus: { in: [...from] } }, data });
  if (res.count !== 1) throw new BusinessError(STALE_STATUS_ERROR);
}

const settlementEvent = (
  pr: Parameters<typeof eventOf>[0] & { settlementSupervisorId: string | null; settlementRealized?: Decimal.Value | { toString(): string } | null },
  kind: PrEvent['kind'],
  actorId: string,
  note?: string | null,
): PrEvent => {
  const realized = pr.settlementRealized ? new Decimal(pr.settlementRealized.toString()).toNumber() : undefined;
  return { ...eventOf(pr, kind, actorId, note, realized), supervisorId: pr.settlementSupervisorId };
};

// Requester: save draft / submit

export async function saveSettlementDraftInTx(tx: Tx, id: string, actor: Actor, input: SettlementDraftInput) {
  const pr = await loadRequest(tx, id);
  assertOk(checkSettlementEditable(pr, actor.id));
  const planned = await tx.paymentRequestLine.findMany({ where: { paymentRequestId: id }, select: { id: true, expenseAccountId: true } });
  const plannedById = new Map(planned.map((p) => [p.id, p]));
  for (const [i, l] of input.lines.entries()) {
    if (l.plannedLineId && !plannedById.has(l.plannedLineId)) throw new BusinessError(`Baris realisasi ${i + 1}: baris rencana tidak ditemukan.`);
  }
  // Default account of a line: the planned line's, else the type default. The advance is already paid,
  // so an account on its plan or on the saved draft is never the requester's to correct.
  const stored = await tx.paymentRequestSettlementLine.findMany({ where: { paymentRequestId: id }, select: { expenseAccountId: true } });
  const accountIds = await resolveLineAccounts(
    tx,
    input.lines.map((l) => ({
      sent: l.expenseAccountId,
      defaults: [l.plannedLineId ? plannedById.get(l.plannedLineId)?.expenseAccountId : null, pr.type.defaultExpenseAccountId],
    })),
    [...planned, ...stored].map((l) => l.expenseAccountId),
  );
  const deadline = toDay(input.deadline);
  if (deadline && pr.paymentDate && deadline < pr.paymentDate) throw new BusinessError('Batas waktu tidak boleh sebelum tanggal pembayaran uang muka.');

  await claimSettlement(tx, id, [pr.settlementStatus as string], {
    settlementNote: input.note?.trim() || null,
    settlementDeadline: deadline,
  });
  await tx.paymentRequestSettlementLine.deleteMany({ where: { paymentRequestId: id } });
  await tx.paymentRequestSettlementLine.createMany({
    data: input.lines.map((l, i) => ({
      paymentRequestId: id,
      lineNo: i + 1,
      description: l.description.trim(),
      expenseDate: toDay(l.expenseDate),
      amount: new Decimal(l.amount).toFixed(2),
      category: l.category ?? null,
      plannedLineId: l.plannedLineId ?? null,
      expenseAccountId: accountIds[i],
    })),
  });
  return tx.paymentRequest.findUniqueOrThrow({ where: { id } });
}

export async function submitSettlementInTx(tx: Tx, id: string, actor: Actor) {
  const pr = await loadRequest(tx, id);
  const [lines, requester] = await Promise.all([
    tx.paymentRequestSettlementLine.findMany({ where: { paymentRequestId: id }, orderBy: { lineNo: 'asc' }, select: { amount: true, expenseDate: true } }),
    tx.user.findUnique({ where: { id: pr.requesterId }, select: { supervisor: { select: { id: true, isActive: true } } } }),
  ]);
  const realized = computeTotal(lines.map((l) => ({ amount: l.amount.toString() })));
  assertOk(checkSettlementSubmittable(pr, actor.id, { lineCount: lines.length, totalAmount: realized.toNumber() }));
  assertExpenseDates(lines);

  const target = resolveSubmitStatus(pr.requesterId, requester?.supervisor ?? null);
  await claimSettlement(tx, id, [pr.settlementStatus as string], {
    settlementStatus: target.status,
    settlementSupervisorId: target.supervisorId,
    settlementSubmittedAt: new Date(),
    settlementSupervisorApprovedAt: null,
    settlementLastNote: null,
    settlementRealized: realized.toFixed(2),
  });
  await addHistory(tx, { requestId: id, action: 'SETTLE_SUBMIT', actorId: actor.id, fromStatus: pr.settlementStatus, toStatus: target.status });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  const kind = target.status === 'SUBMITTED' ? 'settlement_pending_supervisor' : 'settlement_pending_finance';
  return { request: updated, events: [settlementEvent(updated, kind, actor.id)] };
}

// Supervisor / finance: approve, return

/** Supervisor step: approve → Finance. (Finance uses postSettlementInTx.) */
export async function approveSettlementInTx(tx: Tx, id: string, actor: Actor, note?: string | null) {
  await assertPersonDecidesMoney(actor.id, tx);
  const pr = await loadRequest(tx, id);
  const decide = checkSettlementDecide(pr, actor);
  if (!decide.ok) throw new BusinessError(decide.error);
  if (decide.step !== 'SUPERVISOR') throw new BusinessError('Tahap Keuangan diselesaikan dengan memposting pertanggungjawaban.');
  await claimSettlement(tx, id, ['SUBMITTED'], {
    settlementStatus: 'PENDING_FINANCE',
    settlementSupervisorApprovedAt: new Date(),
    settlementLastNote: note?.trim() || null,
  });
  await addHistory(tx, { requestId: id, action: 'SETTLE_APPROVE', actorId: actor.id, fromStatus: 'SUBMITTED', toStatus: 'PENDING_FINANCE', note });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return { request: updated, events: [settlementEvent(updated, 'settlement_pending_finance', actor.id, note)] };
}

/** Return for revision (supervisor or finance): requester edits & resubmits. */
export async function returnSettlementInTx(tx: Tx, id: string, actor: Actor, reason: string) {
  await assertPersonDecidesMoney(actor.id, tx);
  assertOk(checkReason(reason));
  const pr = await loadRequest(tx, id);
  const decide = checkSettlementDecide(pr, actor);
  if (!decide.ok) throw new BusinessError(decide.error);
  await claimSettlement(tx, id, [pr.settlementStatus as string], { settlementStatus: 'REVISION', settlementLastNote: reason.trim() });
  await addHistory(tx, { requestId: id, action: 'SETTLE_RETURN', actorId: actor.id, fromStatus: pr.settlementStatus, toStatus: 'REVISION', note: reason.trim() });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return { request: updated, events: [settlementEvent(updated, 'settlement_revision', actor.id, reason.trim())] };
}

// Finance: preview, post, cancel posting

type RequestRow = Awaited<ReturnType<typeof loadRequest>>;
interface PostingChoices {
  lineAccounts?: LineAccounts;
  cashAccountId?: string | null;
}

async function journalInputOf(tx: Tx, pr: RequestRow, settlementDay: string, input: PostingChoices) {
  const rows = await tx.paymentRequestSettlementLine.findMany({ where: { paymentRequestId: pr.id }, orderBy: { lineNo: 'asc' } });
  const overrides = new Map((input.lineAccounts ?? []).map((la) => [la.id, la.expenseAccountId]));
  for (const la of input.lineAccounts ?? []) {
    if (!rows.some((r) => r.id === la.id)) throw new BusinessError('Baris realisasi tidak ditemukan pada pengajuan ini.');
    if (la.expenseAccountId) await assertExpenseAccount(tx, la.expenseAccountId, 'Akun biaya');
  }
  const holding = await loadAdvanceHolding(tx, pr.journalEntryId);
  const accountOf = (r: (typeof rows)[number]) => (overrides.has(r.id) ? (overrides.get(r.id) as string | null) : r.expenseAccountId);
  const assetAccounts = await tx.systemAccountMapping.findMany({
    where: { role: 'FIXED_ASSET', accountId: { in: rows.flatMap((r) => accountOf(r) ?? []) } }, select: { accountId: true },
  });
  return {
    holding,
    lines: rows.map((r) => ({
      id: r.id,
      description: r.description,
      amount: r.amount.toString(),
      expenseAccountId: accountOf(r),
      expenseDay: r.expenseDate ? businessDay(r.expenseDate) : null,
      isFixedAsset: assetAccounts.some((a) => a.accountId === accountOf(r)),
    })),
    advanceAmount: pr.totalAmount.toString(),
    advanceAccountId: holding && advanceHeldOn(holding),
    formerAdvanceAccountIds: holding ? formerAdvanceAccounts(holding) : [],
    reimburseAccountId: await resolveReimburseAccountId(tx),
    cashAccountId: input.cashAccountId ?? null,
    narration: `Pertanggungjawaban ${pr.number}: ${pr.purpose}`.slice(0, 250),
    paymentDay: pr.paymentDate ? businessDay(pr.paymentDate) : settlementDay,
    settlementDay,
  };
}

type JournalInput = Awaited<ReturnType<typeof journalInputOf>>;

const SETTLEMENT_BEFORE_PAYMENT = 'Tanggal pertanggungjawaban tidak boleh sebelum tanggal pembayaran uang muka.';

/**
 * The settlement date is stored even when no journal falls on it (everything spent in earlier months,
 * nothing left over), so postingDayFor alone does not refuse a day still to come.
 */
function futureDateProblem(settlementDay: string, now: Date): string | null {
  const today = businessToday(now);
  return settlementDay > today ? `Tanggal pertanggungjawaban ${settlementDay} tidak boleh sesudah hari ini (${today}).` : null;
}

interface PlacedDay {
  /** Null while the journal cannot be posted; `problem` says why. */
  posting: PostingDay | null;
  problem: string | null;
}

interface PlacedJournal extends PlacedDay {
  kind: 'SETTLEMENT' | 'ADVANCE_MOVE';
  originDay: string;
  lines: SettlementPreviewLine[];
  /** Taken off the advance. */
  advance: Decimal;
}

const placedOn = (j: PlacedJournal): string => j.posting?.day ?? j.originDay;

/** Dates the journals, credits the advance on the account holding it that day, and adds the advance moves; oldest first. */
async function placeJournals(
  journals: readonly SettlementPreviewJournal[],
  input: JournalInput,
  dayOf: (originDay: string) => Promise<PlacedDay>,
): Promise<PlacedJournal[]> {
  const { holding, advanceAccountId } = input;
  const settled: PlacedJournal[] = [];
  for (const j of journals) {
    const placed = await dayOf(j.originDay);
    const heldBy = holding && advanceHeldOn(holding, placed.posting?.day ?? j.originDay);
    settled.push({
      ...placed,
      kind: 'SETTLEMENT',
      originDay: j.originDay,
      lines: j.lines.map((l) => (l.accountId !== null && l.accountId === advanceAccountId ? { ...l, accountId: heldBy } : l)),
      advance: advanceCredited(j.lines.map(toJournalLine), advanceAccountId),
    });
  }
  const moves: PlacedJournal[] = [];
  for (const m of holding ? advanceMoves(holding, settled.map((j) => ({ day: placedOn(j), amount: j.advance }))) : []) {
    moves.push({
      ...(await dayOf(m.day)), kind: 'ADVANCE_MOVE', originDay: m.day, lines: advanceMoveLines(m, input.narration), advance: new Decimal(0),
    });
  }
  return [...settled, ...moves].sort((a, b) => placedOn(a).localeCompare(placedOn(b)));
}

type LabelledLine = SettlementPreviewLine & { accountLabel: string | null };

export interface SettlementPreviewResult extends Omit<SettlementPreview, 'lines' | 'journals'> {
  settlementDay: string;
  lines: LabelledLine[];
  /** Advance moves included. `day` is the journal's own date; null when it cannot be posted yet (see problems). */
  journals: Array<{ originDay: string; day: string | null; moved: boolean; crossesOpenYear: boolean; lines: LabelledLine[] }>;
}

function movedWarning(p: PostingDay): string[] {
  if (!p.moved) return [];
  return [
    p.crossesOpenYear
      ? `Jurnal tanggal ${p.originDay} dibukukan pada ${p.day}, di tahun buku berikutnya, karena periodenya dikunci. Mundurkan kunci periode bila bebannya harus masuk tahun asal.`
      : `Jurnal tanggal ${p.originDay} dibukukan pada ${p.day} karena periodenya sudah dikunci atau ditutup.`,
  ];
}

/** Posting day of a preview journal; what blocks it becomes a problem instead of an error. */
async function previewDay(tx: Tx, originDay: string, now: Date): Promise<PlacedDay> {
  try {
    return { posting: await postingDayFor(tx, originDay, { now }), problem: null };
  } catch (error) {
    if (!(error instanceof BusinessError)) throw error;
    return { posting: null, problem: error.message };
  }
}

/** Journal preview (nothing is saved): what posting would book with the given accounts and date (default today). */
export async function previewSettlementInTx(
  tx: Tx,
  id: string,
  input: PostingChoices & { settlementDate?: string | null },
  opts: { now?: Date } = {},
): Promise<SettlementPreviewResult> {
  const now = opts.now ?? new Date();
  const settlementDay = input.settlementDate ?? businessToday(now);
  const journalInput = await journalInputOf(tx, await loadRequest(tx, id), settlementDay, input);
  const preview = previewSettlementJournal(journalInput);
  const placed = await placeJournals(preview.journals, journalInput, (originDay) => previewDay(tx, originDay, now));

  const ids = [...new Set([...preview.lines, ...placed.flatMap((j) => j.lines)].map((l) => l.accountId).filter((a): a is string => !!a))];
  const accounts = await tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true } });
  const labels = new Map(accounts.map((a) => [a.id, `${a.accountNumber} · ${a.name}`]));
  const labelled = (l: SettlementPreviewLine): LabelledLine => ({ ...l, accountLabel: l.accountId ? labels.get(l.accountId) ?? null : null });

  const future = futureDateProblem(settlementDay, now);
  const problems = [
    ...preview.problems,
    ...(settlementDay < journalInput.paymentDay ? [SETTLEMENT_BEFORE_PAYMENT] : []),
    ...(future ? [future] : []),
    // The settlement day's own journal would only repeat that the day is still to come.
    ...placed.flatMap((j) => (future && j.originDay === settlementDay ? [] : j.problem ?? [])),
  ];
  return {
    ...preview,
    settlementDay,
    lines: preview.lines.map(labelled),
    journals: placed.map((j) => ({
      originDay: j.originDay,
      day: j.posting?.day ?? null,
      moved: j.posting?.moved ?? false,
      crossesOpenYear: j.posting?.crossesOpenYear ?? false,
      lines: j.lines.map(labelled),
    })),
    problems: [...new Set(problems)],
    warnings: [...preview.warnings, ...placed.flatMap((j) => (j.posting ? movedWarning(j.posting) : []))],
  };
}

/** The day, fiscal year and number of every journal, taken before any account is locked (plan step 10 §2.2). */
async function scheduleJournals(tx: Tx, journals: readonly SettlementPreviewJournal[], input: JournalInput, now: Date) {
  const placed = await placeJournals(journals, input, async (originDay) => ({ posting: await postingDayFor(tx, originDay, { now }), problem: null }));
  const years = new Map<string, string>();
  for (const day of [...new Set(placed.map(placedOn))].sort()) years.set(day, (await getOpenFiscalYear(tx, utcDay(day))).id);
  const numbers = await reserveDocumentNumbers(tx, placed.map((j) => ({ prefix: 'JV' as const, date: utcDay(placedOn(j)), count: 1 })));
  return placed.map((j, i) => ({
    ...j, posting: j.posting as PostingDay, lines: j.lines.map(toJournalLine), fiscalYearId: years.get(placedOn(j)) as string, entryNumber: numbers[i]?.[0],
  }));
}

type ScheduledJournal = Awaited<ReturnType<typeof scheduleJournals>>[number];

/** Posts one journal and its payment_request_journals row. */
async function postScheduledInTx(tx: Tx, j: ScheduledJournal, input: JournalInput, ctx: { requestId: string; actorId: string; now: Date }) {
  // The advance and the payable are set by the server; expense accounts keep PAYMENT_REQUEST_RULE.
  // An account the advance has left may be inactive by now.
  const serverAccounts = [input.advanceAccountId, input.reimburseAccountId].filter((a): a is string => !!a);
  const keyOf = j.kind === 'SETTLEMENT' ? sourceKeys.paymentRequestSettlement : sourceKeys.paymentRequestAdvanceMove;
  const journal = await postJournalInTx(tx, {
    date: utcDay(j.posting.day),
    narration: movedNarration(input.narration, j.posting),
    fiscalYearId: j.fiscalYearId,
    actorId: ctx.actorId,
    now: ctx.now,
    lines: j.lines,
    lineRules: new Map([
      ...input.formerAdvanceAccountIds.map((a) => [a, REMAP_SOURCE_RULE] as const),
      ...serverAccounts.map((a) => [a, EMPLOYEE_REGISTER_RULE] as const),
    ]),
    entryNumber: j.entryNumber,
    sourceKey: keyOf(ctx.requestId, j.originDay),
  });
  await recordRequestJournalInTx(tx, {
    paymentRequestId: ctx.requestId,
    journalEntryId: journal.id,
    kind: 'SETTLEMENT',
    originDay: utcDay(j.originDay),
    advanceAmount: j.advance,
  });
  return journal;
}

/** Checks the finance step and builds its journals; nothing is written. */
async function prepareSettlement(tx: Tx, pr: RequestRow, actor: Actor, input: PostingChoices & { settlementDate: string }, now: Date) {
  const decide = checkSettlementDecide(pr, actor);
  if (!decide.ok) throw new BusinessError(decide.error);
  if (decide.step !== 'FINANCE') throw new BusinessError('Pertanggungjawaban belum disetujui atasan.');
  if (Number.isNaN(utcDay(input.settlementDate).getTime())) throw new BusinessError('Tanggal pertanggungjawaban tidak valid.');
  const future = futureDateProblem(input.settlementDate, now);
  if (future) throw new BusinessError(future, PERIOD_LOCKED);
  const chosen = await journalInputOf(tx, pr, input.settlementDate, input);
  if (input.settlementDate < chosen.paymentDay) throw new BusinessError(SETTLEMENT_BEFORE_PAYMENT);
  const needsCash = !computeTotal(chosen.lines).eq(chosen.advanceAmount);
  const journalInput: JournalInput = { ...chosen, cashAccountId: needsCash ? chosen.cashAccountId : null };
  if (journalInput.cashAccountId) await assertCashAccount(tx, journalInput.cashAccountId);
  const built = buildSettlementJournals(journalInput);
  if (!built.ok) throw new BusinessError(built.error);
  return { journalInput, preview: built.preview };
}

export async function postSettlementInTx(
  tx: Tx,
  id: string,
  actor: Actor,
  input: PostingChoices & { settlementDate: string; reference?: string | null; note?: string | null },
  opts: { now?: Date } = {},
) {
  await assertPersonDecidesMoney(actor.id, tx);
  const now = opts.now ?? new Date();
  const pr = await lockRequest(tx, id);
  const { journalInput, preview } = await prepareSettlement(tx, pr, actor, input, now);
  const scheduled = await scheduleJournals(tx, preview.journals, journalInput, now);
  // Before any row that references an account is written: its foreign key check takes a share lock
  // on the account, and two settlements holding one on the same account could not both lock it.
  await lockAccounts(tx, scheduled.flatMap((j) => j.lines.map((l) => l.accountId)));
  // A role move that committed before the lock took the advance to another account.
  if (!sameHolding(await loadAdvanceHolding(tx, pr.journalEntryId), journalInput.holding)) throw new BusinessError(STALE_STATUS_ERROR);

  // Persist the accounts finance chose (also when they only changed in this step).
  for (const l of journalInput.lines) {
    await tx.paymentRequestSettlementLine.update({ where: { id: l.id }, data: { expenseAccountId: l.expenseAccountId } });
  }
  await claimSettlement(tx, id, ['PENDING_FINANCE'], {
    settlementStatus: 'SETTLED',
    settledAt: now,
    settlementDate: utcDay(input.settlementDate),
    settlementRealized: preview.realized.toFixed(2),
    settlementCashAccountId: journalInput.cashAccountId,
    settlementReference: input.reference || null,
    settlementLastNote: input.note?.trim() || null,
  });
  const journals: Array<Awaited<ReturnType<typeof postScheduledInTx>>> = [];
  for (const j of scheduled) journals.push(await postScheduledInTx(tx, j, journalInput, { requestId: id, actorId: actor.id, now }));
  // The link kept for older readers: the last settlement, not an advance move.
  const journal = journals[scheduled.map((j) => j.kind).lastIndexOf('SETTLEMENT')] as (typeof journals)[number];
  await tx.paymentRequest.update({ where: { id }, data: { settlementJournalId: journal.id } });
  await addHistory(tx, {
    requestId: id,
    action: 'SETTLE_POST',
    actorId: actor.id,
    fromStatus: 'PENDING_FINANCE',
    toStatus: 'SETTLED',
    note: `${journals.map((j) => j.entryNumber).join(', ')}${input.reference ? ` · Ref ${input.reference}` : ''}`,
  });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  const moved = scheduled.filter((j) => j.posting.moved).map((j) => `${j.originDay} → ${j.posting.day}`);
  const events = [
    settlementEvent(updated, 'settlement_settled', actor.id),
    ...(moved.length > 0 ? [settlementEvent(updated, 'settlement_journals_moved', actor.id, moved.join(', '))] : []),
  ];
  return { request: updated, journal, journals, preview, events };
}

export async function cancelSettlementPostingInTx(tx: Tx, id: string, actor: Actor, reason: string) {
  assertOk(checkReason(reason));
  const pr = await lockRequest(tx, id);
  assertOk(checkCancelSettlementPosting(pr, actor));
  const journals = await activeSettlementJournals(tx, pr);
  await lockRequestJournals(tx, journals);
  // All or none: checked before anything is written, so one closed period leaves the settlement as it was.
  await assertPeriodsOpen(tx, journals.map((j) => ({ fiscalYearId: j.fiscalYearId, date: j.date })), 'jurnal');
  await claimSettlement(tx, id, ['SETTLED'], {
    settlementStatus: 'PENDING_FINANCE',
    settledAt: null,
    settlementDate: null,
    settlementCashAccountId: null,
    settlementReference: null,
    settlementLastNote: reason.trim(),
    settlementJournalId: null,
  });
  await lockAccounts(tx, journals.flatMap((j) => j.items.map((i) => i.accountId)));
  await cancelJournalsInTx(tx, journals, { label: 'jurnal', trail: cancelTrail(actor.id, reason) });
  await addHistory(tx, { requestId: id, action: 'SETTLE_CANCEL', actorId: actor.id, fromStatus: 'SETTLED', toStatus: 'PENDING_FINANCE', note: reason.trim() });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return { request: updated, events: [settlementEvent(updated, 'settlement_posting_cancelled', actor.id, reason.trim())] };
}
