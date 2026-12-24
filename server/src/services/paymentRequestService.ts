/**
 * Pengajuan Pembayaran transactions. Each transition checks the actor with paymentRequestRules,
 * claims the status via `updateMany where status IN (...)` (count 0 on a concurrent decision =
 * STALE_STATUS_ERROR), writes a history row and returns notification events dispatched after commit.
 * Payment posts one balanced journal under the open-fiscal-year guard; cancelling voids it like gaFinance.
 * The last approval of a reimbursement books its expense (paymentRequest/reimbursementAccrual.ts); the
 * payment then clears the payable, and cancelling the payment leaves the accrual in place.
 * A request for a purchase invoice is paid by a Payment instead (paymentRequest/invoicePayment.ts).
 */
import type { JournalSourceType, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { cancelTrail } from '../utils/cancelClaim';
import { generateDocumentNumber, reserveDocumentNumbers } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { assertPeriodOpen, assertPeriodsOpen } from '../utils/periodGuard';
import { BusinessError } from '../utils/errors';
import { PaymentRequestInputSchema } from '../utils/schemas';
import { lockAccounts } from './coa/accountStructure';
import { cancelJournalInTx } from './gaFinance';
import { PAYMENT_REQUEST_RULE, assertPostableAccounts, employeeRegisterLineRules, findAccountProblems, loadControlAccountMap, type PostableRule } from './ledger/accountGuard';
import { cancelJournalsInTx } from './ledger/cancelJournals';
import { postJournal } from './ledger/postJournal';
import {
  PR_ACCRUED,
  assertPayableOn,
  heldPayable,
  postAccrualInTx,
  prepareAccrualInTx,
} from './paymentRequest/reimbursementAccrual';
import {
  asInvoiceNoConflict,
  assertVendorBill,
  assertVendorInvoiceNoFree,
  confirmVendorBills,
  isVendorBill,
  unconfirmedVendorBills,
  vendorBillWarnings,
} from './paymentRequest/vendorBillDuplicate';
import {
  assertInvoiceStillOwed,
  invoiceRequestHeader,
  invoiceRequestWarnings,
  submitInvoicePaymentInTx,
} from './paymentRequest/invoicePayment';
import { cancelPaymentInTx } from './paymentCancel';
import { activeAccrualJournals, lockRequestJournals } from './paymentRequestJournals';
import type { SystemAccountRole } from '../types/systemAccounts';
import { cashAccountNotMappedError, systemAccounts } from './systemAccounts';
import { checkLineRate, validateTravel } from './paymentRequestTravel';
import { initialSettlementStatus } from './paymentRequestSettlementRules';
import { assertPersonDecidesMoney, assertPersonRequestsMoney } from './serviceAccount';
import {
  PR_APPROVAL_DOC_TYPE,
  PR_EXPENSE_DATE_REQUIRED,
  STALE_STATUS_ERROR,
  buildPaymentJournalLines,
  checkCanDecide,
  checkCancelAccrued,
  checkCancelPayment,
  checkEditable,
  checkFinanceVerify,
  checkPayable,
  checkReason,
  checkRequesterCancel,
  checkSubmittable,
  computeTotal,
  isAdvanceKind,
  matchDirectorRule,
  nextStatusAfterApprove,
  resolveSubmitStatus,
  type Actor,
  type Check,
  type JournalLine,
  type PrStatus,
} from './paymentRequestRules';

type Tx = Prisma.TransactionClient;
export type PaymentRequestInput = z.infer<typeof PaymentRequestInputSchema>;

export class NotFoundError extends Error {}

export type PrEventKind =
  | 'pending_supervisor'
  | 'pending_finance'
  | 'pending_director'
  | 'approved'
  | 'accrual_journals_moved'
  | 'accrual_moved_to_next_year'
  | 'rejected'
  | 'revision'
  | 'paid'
  | 'payment_cancelled'
  | 'cancelled'
  | 'settlement_pending_supervisor'
  | 'settlement_pending_finance'
  | 'settlement_revision'
  | 'settlement_settled'
  | 'settlement_journals_moved'
  | 'settlement_posting_cancelled';

export interface PrEvent {
  kind: PrEventKind;
  requestId: string;
  number: string;
  requesterId: string;
  supervisorId: string | null;
  directorRole: string | null;
  actorId: string;
  amount: number;
  note?: string | null;
}

const assertOk = (check: Check): void => {
  if (!check.ok) throw new BusinessError(check.error);
};
const assertCheck = assertOk;

const isoDay = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);

export async function loadRequest(tx: Tx, id: string) {
  const pr = await tx.paymentRequest.findUnique({ where: { id }, include: { type: true } });
  if (!pr) throw new NotFoundError('Pengajuan tidak ditemukan.');
  return pr;
}

/** Locks the request until the transaction ends: its lines and status stay as read here. */
export async function lockRequest(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM payment_requests WHERE id = ${id} FOR UPDATE`;
  return loadRequest(tx, id);
}

export async function claimStatus(tx: Tx, id: string, from: readonly string[], data: Prisma.PaymentRequestUncheckedUpdateManyInput) {
  const res = await tx.paymentRequest.updateMany({ where: { id, status: { in: [...from] } }, data });
  if (res.count !== 1) throw new BusinessError(STALE_STATUS_ERROR);
}

export async function addHistory(
  tx: Tx,
  input: { requestId: string; action: string; actorId: string; fromStatus?: string | null; toStatus?: string | null; note?: string | null },
) {
  await tx.paymentRequestHistory.create({
    data: {
      paymentRequestId: input.requestId,
      action: input.action,
      actorId: input.actorId,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      note: input.note ?? null,
    },
  });
}

export function eventOf(
  pr: { id: string; number: string; requesterId: string; supervisorId: string | null; directorRole: string | null; totalAmount: Decimal.Value | { toString(): string } },
  kind: PrEventKind,
  actorId: string,
  note?: string | null,
  amountOverride?: number,
): PrEvent {
  return {
    kind,
    requestId: pr.id,
    number: pr.number,
    requesterId: pr.requesterId,
    supervisorId: pr.supervisorId,
    directorRole: pr.directorRole,
    actorId,
    amount: amountOverride ?? new Decimal(pr.totalAmount.toString()).toNumber(),
    note: note ?? null,
  };
}

const toDay = (d: string | null | undefined): Date | null => (d ? new Date(`${d}T00:00:00.000Z`) : null);

export async function assertDetailAccount(tx: Tx, accountId: string, label: string) {
  const acc = await tx.account.findUnique({
    where: { id: accountId },
    select: { id: true, isGroup: true, isActive: true, accountNumber: true, accountType: true, name: true },
  });
  if (!acc || acc.isGroup || !acc.isActive) throw new BusinessError(`${label} tidak valid (harus akun detail yang aktif).`);
  return acc;
}

/**
 * Expense line account picked by the requester or finance: an active detail account that is not a
 * control, tax or register account except a fixed asset (PAYMENT_REQUEST_RULE), checked when chosen so the error does not wait
 * for Bayar / settlement posting, where postJournal applies the same rule again.
 */
export async function assertExpenseAccount(tx: Tx, accountId: string, label: string, rule: PostableRule = PAYMENT_REQUEST_RULE) {
  await assertDetailAccount(tx, accountId, label);
  const control = await loadControlAccountMap(tx, rule.alsoRestrict);
  if (control.has(accountId)) await assertPostableAccounts(tx, [accountId], rule);
}

/** Label of a request type's default account: its refusal names the type setting, where it is corrected, not a line. */
export const TYPE_DEFAULT_ACCOUNT_LABEL = 'Akun biaya default jenis pengajuan';

/** The default expense account of a request type, when the type is saved: the rule of the lines that take it over. */
export const assertTypeDefaultAccount = (tx: Tx, accountId: string) =>
  assertExpenseAccount(tx, accountId, TYPE_DEFAULT_ACCOUNT_LABEL, { ...PAYMENT_REQUEST_RULE, label: TYPE_DEFAULT_ACCOUNT_LABEL });

/**
 * The expense account each request or settlement line is saved with: the one sent, else its first
 * default. Only an account new to the document is the requester's own choice and is refused when it
 * may not be posted. One that is a default or is `stored` on the document already comes back from a
 * form without an account picker, so a refused one gives way to the next default, or to an empty
 * account that finance fills before posting.
 */
export async function resolveLineAccounts(
  tx: Tx,
  lines: ReadonlyArray<{ sent: string | null | undefined; defaults: ReadonlyArray<string | null | undefined> }>,
  stored: ReadonlyArray<string | null>,
): Promise<Array<string | null>> {
  const carried = new Set([...stored, ...lines.flatMap((l) => l.defaults)]);
  for (const [i, l] of lines.entries()) {
    if (l.sent && !carried.has(l.sent)) await assertExpenseAccount(tx, l.sent, `Akun biaya baris ${i + 1}`);
  }
  const candidates = lines.map((l) => [l.sent, ...l.defaults].filter((id): id is string => !!id));
  const refused = await findAccountProblems(tx, candidates.flat(), PAYMENT_REQUEST_RULE);
  return candidates.map((ids) => ids.find((id) => !refused.has(id)) ?? null);
}

/**
 * Refuses a submission with an undated line (PR_EXPENSE_DATE_REQUIRED): the expense is booked in the
 * month it was made. Checked when submitting, not when saving a draft. `lines` in line order.
 */
export function assertExpenseDates(lines: ReadonlyArray<{ expenseDate: Date | null }>): void {
  const undated = lines.findIndex((l) => !l.expenseDate);
  if (undated >= 0) {
    throw new BusinessError(`Tanggal belanja baris ${undated + 1} belum diisi. Isi tanggal belanja semua baris sebelum mengajukan.`, PR_EXPENSE_DATE_REQUIRED);
  }
}

// Draft create / update

async function normalizeInput(tx: Tx, input: PaymentRequestInput, storedAccountIds: ReadonlyArray<string | null> = []) {
  const type = await tx.paymentRequestType.findUnique({ where: { id: input.typeId } });
  if (!type || !type.isActive) throw new BusinessError('Jenis pengajuan tidak ditemukan atau tidak aktif.');
  let partyId: string | null = null;
  if (input.payeeKind === 'VENDOR') {
    if (!input.partyId) throw new BusinessError('Pilih supplier penerima pembayaran.');
    const party = await tx.party.findUnique({ where: { id: input.partyId }, select: { id: true } });
    if (!party) throw new BusinessError('Supplier tidak ditemukan.');
    partyId = party.id;
  }
  if (input.costCenterId) {
    const cc = await tx.gaCostCenter.findUnique({ where: { id: input.costCenterId }, select: { id: true } });
    if (!cc) throw new BusinessError('Cost center tidak ditemukan.');
  }
  const accountIds = await resolveLineAccounts(
    tx, input.lines.map((l) => ({ sent: l.expenseAccountId, defaults: [type.defaultExpenseAccountId] })), storedAccountIds,
  );
  for (const [i, l] of input.lines.entries()) assertCheck(checkLineRate(l, `Baris ${i + 1}`));
  assertCheck(validateTravel(type.kind, input, false));
  const isTravel = type.kind === 'TRAVEL';
  const { purchaseInvoiceId } = input;
  const target = purchaseInvoiceId
    ? await invoiceRequestHeader(tx, { ...input, purchaseInvoiceId }, type.kind)
    : { purchaseInvoiceId: null, totalAmount: computeTotal(input.lines).toFixed(2) };
  const header = {
    typeId: type.id,
    costCenterId: input.costCenterId ?? null,
    department: input.department || null,
    payeeKind: input.payeeKind,
    partyId,
    payeeName: input.payeeName.trim(),
    // The invoice itself names the bill, and it may be paid in parts by several requests.
    vendorInvoiceNo: !purchaseInvoiceId && isVendorBill(input.payeeKind, type.kind) ? input.vendorInvoiceNo?.trim() || null : null,
    bankName: input.bankName || null,
    bankAccountNo: input.bankAccountNo || null,
    bankAccountHolder: input.bankAccountHolder || null,
    purpose: input.purpose.trim(),
    neededBy: toDay(input.neededBy),
    // Travel section only applies to TRAVEL types; other kinds always store null.
    travelDestination: isTravel ? input.travelDestination?.trim() || null : null,
    travelStartDate: isTravel ? toDay(input.travelStartDate) : null,
    travelEndDate: isTravel ? toDay(input.travelEndDate) : null,
    travelParticipants: isTravel ? input.travelParticipants?.trim() || null : null,
    ...target,
  };
  const lines = input.lines.map((l, i) => ({
    lineNo: i + 1,
    description: l.description.trim(),
    amount: new Decimal(l.amount).toFixed(2),
    expenseAccountId: accountIds[i],
    costCenterId: l.costCenterId ?? null,
    expenseDate: toDay(l.expenseDate),
    category: isTravel ? l.category ?? null : null,
    quantity: isTravel && l.quantity != null ? new Decimal(l.quantity).toFixed(2) : null,
    unitAmount: isTravel && l.unitAmount != null ? new Decimal(l.unitAmount).toFixed(2) : null,
  }));
  return { header, lines };
}

export async function createPaymentRequestInTx(tx: Tx, actor: Actor, input: PaymentRequestInput) {
  await assertPersonRequestsMoney(actor.id, tx);
  const { header, lines } = await normalizeInput(tx, input);
  await assertVendorInvoiceNoFree(tx, header, null);
  const now = new Date();
  const number = await generateDocumentNumber(tx, 'PP', now, '');
  const pr = await tx.paymentRequest
    .create({ data: { ...header, number, requesterId: actor.id, status: 'DRAFT', lines: { create: lines } } })
    .catch((e: unknown) => { throw asInvoiceNoConflict(e); });
  await addHistory(tx, { requestId: pr.id, action: 'CREATE', actorId: actor.id, toStatus: 'DRAFT' });
  return pr;
}

export async function updatePaymentRequestInTx(tx: Tx, id: string, actor: Actor, input: PaymentRequestInput) {
  const pr = await loadRequest(tx, id);
  assertOk(checkEditable(pr, actor.id));
  const stored = await tx.paymentRequestLine.findMany({ where: { paymentRequestId: id }, select: { expenseAccountId: true } });
  const { header, lines } = await normalizeInput(tx, input, stored.map((l) => l.expenseAccountId));
  await assertVendorInvoiceNoFree(tx, header, id);
  await claimStatus(tx, id, [pr.status], header).catch((e: unknown) => { throw asInvoiceNoConflict(e); });
  await tx.paymentRequestLine.deleteMany({ where: { paymentRequestId: id } });
  await tx.paymentRequestLine.createMany({ data: lines.map((l) => ({ ...l, paymentRequestId: id })) });
  await addHistory(tx, { requestId: id, action: 'UPDATE', actorId: actor.id, fromStatus: pr.status, toStatus: pr.status });
  return tx.paymentRequest.findUniqueOrThrow({ where: { id } });
}

// Submit / decide / cancel

export async function submitPaymentRequestInTx(tx: Tx, id: string, actor: Actor) {
  const pr = await loadRequest(tx, id);
  const [lines, attachmentCount, requester] = await Promise.all([
    tx.paymentRequestLine.findMany({ where: { paymentRequestId: id }, orderBy: { lineNo: 'asc' }, select: { expenseDate: true } }),
    tx.paymentRequestAttachment.count({ where: { paymentRequestId: id, scope: 'REQUEST' } }),
    tx.user.findUnique({ where: { id: pr.requesterId }, select: { supervisor: { select: { id: true, isActive: true } } } }),
  ]);
  assertOk(
    checkSubmittable(pr, actor.id, {
      lineCount: lines.length,
      paysInvoice: !!pr.purchaseInvoiceId,
      totalAmount: Number(pr.totalAmount),
      attachmentCount,
      requiresAttachment: pr.type.requiresAttachment,
      typeActive: pr.type.isActive,
    }),
  );
  assertOk(
    validateTravel(
      pr.type.kind,
      { travelDestination: pr.travelDestination, travelStartDate: isoDay(pr.travelStartDate), travelEndDate: isoDay(pr.travelEndDate) },
      true,
    ),
  );
  // An advance or a trip only plans its costs; their dates come with the settlement.
  if (!isAdvanceKind(pr.type.kind)) assertExpenseDates(lines);
  assertVendorBill(pr);
  await assertInvoiceStillOwed(tx, pr);
  const target = resolveSubmitStatus(pr.requesterId, requester?.supervisor ?? null);
  const now = new Date();
  await claimStatus(tx, id, [pr.status], {
    status: target.status,
    supervisorId: target.supervisorId,
    directorRole: null,
    submittedAt: now,
    supervisorApprovedAt: null,
    financeApprovedAt: null,
    financeApprovedBy: null,
    directorApprovedAt: null,
    directorApprovedBy: null,
    lastNote: null,
    // The bill may have changed: Finance confirms again.
    duplicateAckInvoices: null,
    duplicateAckReason: null,
    duplicateAckBy: null,
    duplicateAckAt: null,
  });
  await addHistory(tx, { requestId: id, action: 'SUBMIT', actorId: actor.id, fromStatus: pr.status, toStatus: target.status });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return {
    request: updated,
    warnings: [
      ...vendorBillWarnings(await unconfirmedVendorBills(tx, { ...updated, type: pr.type })),
      ...(await invoiceRequestWarnings(tx, updated)),
    ],
    events: [eventOf(updated, target.status === 'SUBMITTED' ? 'pending_supervisor' : 'pending_finance', actor.id)],
  };
}

/** Finance's confirmation that the request is not one of the open purchase invoices it was shown (numbers). */
type VendorBillAckInput = { duplicateReason?: string | null; duplicateInvoices?: readonly string[] };

type LineAccounts = ReadonlyArray<{ id: string; expenseAccountId: string | null }>;

async function assertLineAccounts(tx: Tx, lineAccounts: LineAccounts) {
  for (const la of lineAccounts) if (la.expenseAccountId) await assertExpenseAccount(tx, la.expenseAccountId, 'Akun biaya');
}

async function writeLineAccounts(tx: Tx, requestId: string, lineAccounts: LineAccounts) {
  for (const la of lineAccounts) {
    const res = await tx.paymentRequestLine.updateMany({
      where: { id: la.id, paymentRequestId: requestId },
      data: { expenseAccountId: la.expenseAccountId },
    });
    if (res.count !== 1) throw new BusinessError('Baris rincian tidak ditemukan pada pengajuan ini.');
  }
}

export async function approvePaymentRequestInTx(
  tx: Tx,
  id: string,
  actor: Actor,
  input: { note?: string | null; lineAccounts?: LineAccounts } & VendorBillAckInput,
  opts: { now?: Date } = {},
) {
  await assertPersonDecidesMoney(actor.id, tx);
  const pr = await lockRequest(tx, id);
  const decide = checkCanDecide(pr, actor);
  if (!decide.ok) throw new BusinessError(decide.error);
  const now = opts.now ?? new Date();
  const lineAccounts = decide.step === 'FINANCE' ? input.lineAccounts ?? [] : [];
  const billAck = decide.step === 'FINANCE' ? await confirmVendorBills(tx, pr, input, { actorId: actor.id, now }) : null;

  let directorRole: string | null = pr.directorRole;
  const data: Prisma.PaymentRequestUncheckedUpdateManyInput = { lastNote: input.note || null, ...billAck?.data };
  if (decide.step === 'SUPERVISOR') {
    data.supervisorApprovedAt = now;
  } else if (decide.step === 'FINANCE') {
    await assertInvoiceStillOwed(tx, pr);
    await assertLineAccounts(tx, lineAccounts);
    const rules = await tx.approvalRule.findMany({
      where: { documentType: PR_APPROVAL_DOC_TYPE, isActive: true },
      select: { minAmount: true, requiredRole: true, isActive: true },
    });
    directorRole = matchDirectorRule(rules, pr.totalAmount.toString());
    Object.assign(data, { financeApprovedAt: now, financeApprovedBy: actor.id, directorRole });
  } else {
    Object.assign(data, { directorApprovedAt: now, directorApprovedBy: actor.id });
  }
  const next = nextStatusAfterApprove(decide.step, directorRole);
  if (next === 'APPROVED') data.approvedAt = now;
  // Finance completes the accounts even when a director still decides; the last approval books. Before
  // the line accounts are written: their foreign key check share-locks the accounts it has to lock.
  const accrual = decide.step === 'SUPERVISOR' ? null : await prepareAccrualInTx(tx, pr, { lineAccounts, post: next === 'APPROVED', now });
  await writeLineAccounts(tx, id, lineAccounts);
  await claimStatus(tx, id, [pr.status], { ...data, status: next });
  if (accrual) await postAccrualInTx(tx, pr, accrual, { actorId: actor.id, now });
  if (billAck) await addHistory(tx, { requestId: id, action: 'DUPLICATE_ACK', actorId: actor.id, fromStatus: pr.status, toStatus: pr.status, note: billAck.note });
  await addHistory(tx, { requestId: id, action: 'APPROVE', actorId: actor.id, fromStatus: pr.status, toStatus: next, note: input.note });

  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  const nextEvent: PrEventKind = next === 'PENDING_FINANCE' ? 'pending_finance' : next === 'PENDING_DIRECTOR' ? 'pending_director' : 'approved';
  const moved = accrual?.journals.map((j) => j.posting).filter((p) => p.moved) ?? [];
  const movedKind: PrEventKind = moved.some((p) => p.crossesOpenYear) ? 'accrual_moved_to_next_year' : 'accrual_journals_moved';
  return {
    request: updated,
    events: [
      eventOf(updated, nextEvent, actor.id, input.note),
      ...(moved.length > 0 ? [eventOf(updated, movedKind, actor.id, moved.map((p) => `${p.originDay} → ${p.day}`).join(', '))] : []),
    ],
  };
}

/** Reject (final) or return for revision — same eligibility as approving. */
export async function declinePaymentRequestInTx(tx: Tx, id: string, actor: Actor, mode: 'REJECT' | 'RETURN', reason: string) {
  await assertPersonDecidesMoney(actor.id, tx);
  assertOk(checkReason(reason));
  const pr = await loadRequest(tx, id);
  const decide = checkCanDecide(pr, actor);
  if (!decide.ok) throw new BusinessError(decide.error);
  const now = new Date();
  const to: PrStatus = mode === 'REJECT' ? 'REJECTED' : 'REVISION';
  await claimStatus(tx, id, [pr.status], {
    status: to,
    lastNote: reason.trim(),
    ...(mode === 'REJECT' ? { rejectedAt: now } : {}),
  });
  await addHistory(tx, { requestId: id, action: mode, actorId: actor.id, fromStatus: pr.status, toStatus: to, note: reason.trim() });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return { request: updated, events: [eventOf(updated, mode === 'REJECT' ? 'rejected' : 'revision', actor.id, reason.trim())] };
}

/**
 * Cancels a request before payment. A reimbursement booked on approval gives its accrual journals back
 * too, all or none: that needs `mayVoid` (doc.cancel), a reason and open periods.
 */
export async function cancelPaymentRequestInTx(tx: Tx, id: string, actor: Actor, reason?: string | null, opts: { mayVoid?: boolean } = {}) {
  const pr = await lockRequest(tx, id);
  const accrued = await activeAccrualJournals(tx, id);
  if (accrued.length > 0) {
    assertOk(checkCancelAccrued(pr, actor, opts.mayVoid ?? false));
    assertOk(checkReason(reason));
    await lockRequestJournals(tx, accrued);
    await assertPeriodsOpen(tx, accrued.map((j) => ({ fiscalYearId: j.fiscalYearId, date: j.date })), 'jurnal');
  } else {
    assertOk(checkRequesterCancel(pr, actor.id));
  }
  await claimStatus(tx, id, [pr.status], { status: 'CANCELLED', cancelledAt: new Date(), lastNote: reason || null });
  if (accrued.length > 0) {
    await lockAccounts(tx, accrued.flatMap((j) => j.items.map((i) => i.accountId)));
    await cancelJournalsInTx(tx, accrued, { label: 'jurnal', trail: cancelTrail(actor.id, reason) });
  }
  await addHistory(tx, { requestId: id, action: 'CANCEL', actorId: actor.id, fromStatus: pr.status, toStatus: 'CANCELLED', note: reason });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  // Only people who already saw it need to know (not for drafts).
  const events = pr.status === 'DRAFT' || pr.status === 'REVISION' ? [] : [eventOf(updated, 'cancelled', actor.id, reason)];
  // The voided expense, for the caller: the row itself does not say that it had been booked.
  const accrualVoided = accrued.flatMap((j) => j.items).reduce((s, i) => s.plus(i.debit.toString()), new Decimal(0));
  return { request: { ...updated, ...(accrued.length > 0 ? { accrualVoided: accrualVoided.toFixed(2) } : {}) }, events };
}

export async function verifyPaymentRequestAccountsInTx(
  tx: Tx,
  id: string,
  actor: Actor,
  lineAccounts: LineAccounts,
  opts: { now?: Date } = {},
) {
  await assertPersonDecidesMoney(actor.id, tx);
  // Before the line accounts are written: an approval or payment locks the request, then the accounts.
  const pr = await lockRequest(tx, id);
  assertOk(checkFinanceVerify(pr, actor));
  if ((await activeAccrualJournals(tx, id)).length > 0) {
    throw new BusinessError('Akun biaya tidak bisa diganti: beban pengajuan ini sudah dibukukan saat disetujui. Batalkan pengajuannya lalu ajukan ulang.', PR_ACCRUED);
  }
  await assertLineAccounts(tx, lineAccounts);
  // Past the Finance step the accounts of a reimbursement stay complete, the director's approval books them.
  if (pr.status === 'PENDING_DIRECTOR') await prepareAccrualInTx(tx, pr, { lineAccounts, post: false, now: opts.now ?? new Date() });
  await writeLineAccounts(tx, id, lineAccounts);
  await claimStatus(tx, id, [pr.status], { updatedAt: new Date() });
  await addHistory(tx, { requestId: id, action: 'VERIFY', actorId: actor.id, fromStatus: pr.status, toStatus: pr.status, note: 'Akun biaya diperbarui' });
  return tx.paymentRequest.findUniqueOrThrow({ where: { id } });
}

// Pay / cancel payment

async function roleAccountId(tx: Tx, role: SystemAccountRole): Promise<string | null> {
  const mapping = await tx.systemAccountMapping.findFirst({
    where: { role },
    orderBy: { sortOrder: 'asc' },
    select: { accountId: true },
  });
  return mapping?.accountId ?? null;
}

export const resolveAdvanceAccountId = (tx: Tx) => roleAccountId(tx, 'EMPLOYEE_ADVANCE');

/** Optional role without a default account: null means expenses paid by the employee are booked when the company pays. */
export const resolveReimburseAccountId = (tx: Tx) => roleAccountId(tx, 'EMPLOYEE_REIMBURSE_PAYABLE');

/**
 * The cash or bank account of a payment request, its settlement and the cash book: an active detail
 * account mapped to CASH by id (systemAccounts.isCashAccountId; no 1.1 prefix fallback, E2-R19),
 * else CASH_ACCOUNT_NOT_MAPPED.
 */
export async function assertCashAccount(tx: Tx, accountId: string) {
  const acc = await assertDetailAccount(tx, accountId, 'Akun kas/bank');
  if (!(await systemAccounts.isCashAccountId(acc.id, tx))) throw cashAccountNotMappedError(acc);
  return acc;
}

/**
 * Posts a document journal through the one posting function (services/ledger/postJournal.ts) and
 * keeps this signature for its callers (payment, settlement, cash book). `fiscalYearId` is only
 * verified against the year of `date` (JOURNAL_FY_MISMATCH), never used to choose it. The party,
 * when given, goes on every journal item (Kas & Bank "Pihak" column) and is not checked; ledger
 * rows stay party-less, as before.
 */
export async function postJournalInTx(
  tx: Tx,
  input: {
    date: Date;
    narration: string;
    fiscalYearId: string;
    actorId: string;
    now: Date;
    lines: readonly JournalLine[];
    partyId?: string | null;
    /** Journal origin; document-backed postings (payment request, settlement) by default. */
    sourceType?: JournalSourceType;
    /** Built with sourceKeys (services/ledger/journalSource.ts). */
    sourceKey?: string;
    /**
     * Default PAYMENT_REQUEST_RULE: payment request and settlement lines carry expense accounts that
     * people pick, so no control, tax or register accounts except a fixed asset. The cash book passes
     * cashBookJournalRule.
     */
    accountRule?: PostableRule;
    /** Rule per account id replacing accountRule there, for an account the server sets (postJournal lineRules). */
    lineRules?: ReadonlyMap<string, PostableRule>;
    /** Number taken beforehand with reserveDocumentNumbers when one transaction posts several journals. */
    entryNumber?: string;
  },
) {
  const partyId = input.partyId ?? null;
  const { journal } = await postJournal(tx, {
    date: input.date,
    narration: input.narration,
    lines: input.lines.map((l) => ({ ...l, partyId })),
    sourceType: input.sourceType ?? 'SYSTEM_DOC',
    sourceKey: input.sourceKey,
    createdBy: input.actorId,
    now: input.now,
    accountRule: input.accountRule ?? PAYMENT_REQUEST_RULE,
    lineRules: input.lineRules,
    entryNumber: input.entryNumber,
    partyRule: 'off',
    ledgerPartyless: true,
    expectFiscalYearId: input.fiscalYearId,
  });
  return journal;
}

interface PayInput {
  cashAccountId: string;
  paymentDate: string;
  reference?: string | null;
}

const paidColumns = (input: PayInput, actorId: string, date: Date, now: Date) => ({
  status: 'PAID',
  paidAt: now,
  paidById: actorId,
  paymentDate: date,
  cashAccountId: input.cashAccountId,
  paymentReference: input.reference || null,
});

/** History, the paid request and its notification, once the payment is posted. `documents`: its numbers. */
async function finishPaid<J>(tx: Tx, id: string, actorId: string, documents: string, input: PayInput, journal: J) {
  await addHistory(tx, {
    requestId: id,
    action: 'PAY',
    actorId,
    fromStatus: 'APPROVED',
    toStatus: 'PAID',
    note: `${documents}${input.reference ? ` · Ref ${input.reference}` : ''}`,
  });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return { request: updated, journal, events: [eventOf(updated, 'paid', actorId)] };
}

export async function payPaymentRequestInTx(tx: Tx, id: string, actor: Actor, input: PayInput & VendorBillAckInput) {
  await assertPersonDecidesMoney(actor.id, tx);
  const pr = await lockRequest(tx, id);
  assertOk(checkPayable(pr, actor));
  const now = new Date();
  const { purchaseInvoiceId } = pr;
  if (purchaseInvoiceId) {
    await assertCashAccount(tx, input.cashAccountId);
    const { payment, journal } = await submitInvoicePaymentInTx(tx, { ...pr, purchaseInvoiceId }, input, actor.id);
    // The Payment owns the journal, so journalEntryId stays empty.
    await claimStatus(tx, id, ['APPROVED'], { ...paidColumns(input, actor.id, payment.date, now), paymentId: payment.id });
    return finishPaid(tx, id, actor.id, `${payment.paymentNumber} · ${journal.entryNumber}`, input, journal);
  }
  // Again after the approval: a purchase invoice may have been posted since.
  const billAck = await confirmVendorBills(tx, pr, input, { actorId: actor.id, now });
  await assertCashAccount(tx, input.cashAccountId);
  const payable = await heldPayable(tx, id);
  const lines = await tx.paymentRequestLine.findMany({ where: { paymentRequestId: id }, orderBy: { lineNo: 'asc' } });
  const narration = `Pembayaran ${pr.number}: ${pr.purpose}`.slice(0, 250);
  const advanceAccountId = !payable && isAdvanceKind(pr.type.kind) ? await resolveAdvanceAccountId(tx) : null;
  const built = buildPaymentJournalLines({
    kind: pr.type.kind,
    lines: lines.map((l) => ({ description: l.description, amount: l.amount.toString(), expenseAccountId: l.expenseAccountId })),
    cashAccountId: input.cashAccountId,
    advanceAccountId,
    payableAccountId: payable?.accountId,
    narration,
  });
  if (!built.ok) throw new BusinessError(built.error);
  if (!new Decimal(built.total).eq(new Decimal(pr.totalAmount.toString()))) {
    throw new BusinessError('Total rincian tidak sama dengan total pengajuan. Muat ulang halaman.');
  }

  const date = new Date(`${input.paymentDate}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) throw new BusinessError('Tanggal bayar tidak valid.');
  if (payable) assertPayableOn(payable, input.paymentDate);
  const fiscalYear = await getOpenFiscalYear(tx, date); // closed period → BusinessError
  // Number and accounts before the claim writes cash_account_id: its foreign key check share-locks the
  // account, and two payments holding that on one cash account could not both lock it to post.
  const [[entryNumber]] = await reserveDocumentNumbers(tx, [{ prefix: 'JV', date, count: 1 }]);
  await lockAccounts(tx, built.lines.map((l) => l.accountId));
  // A role move that committed before the lock took the payable to another account.
  if (payable && (await heldPayable(tx, id))?.accountId !== payable.accountId) throw new BusinessError(STALE_STATUS_ERROR);

  // A concurrent second "Bayar" waited on the row lock above and sees PAID.
  await claimStatus(tx, id, ['APPROVED'], {
    ...paidColumns(input, actor.id, date, now),
    ...billAck?.data,
    // An advance (DR 1.5.6) always opens a settlement, whatever its type says today.
    settlementStatus: initialSettlementStatus(pr.type.kind),
  });

  // Vendor payees carry their party onto the journal so Kas & Bank shows the vendor name.
  const partyId = pr.payeeKind === 'VENDOR' ? pr.partyId : null;
  const journal = await postJournalInTx(tx, {
    date, narration, fiscalYearId: fiscalYear.id, actorId: actor.id, now, lines: built.lines, partyId, entryNumber,
    lineRules: employeeRegisterLineRules(payable?.accountId ?? advanceAccountId),
  });
  await tx.paymentRequest.update({ where: { id }, data: { journalEntryId: journal.id } });
  if (billAck) await addHistory(tx, { requestId: id, action: 'DUPLICATE_ACK', actorId: actor.id, fromStatus: 'APPROVED', toStatus: 'APPROVED', note: billAck.note });
  return finishPaid(tx, id, actor.id, journal.entryNumber, input, journal);
}

/** `mayVoid` (doc.cancel) is needed when the payment is a Payment, as in the Payments module. */
export async function cancelPaymentRequestPaymentInTx(tx: Tx, id: string, actor: Actor, reason: string, opts: { mayVoid?: boolean } = {}) {
  assertOk(checkReason(reason));
  const pr = await lockRequest(tx, id);
  assertOk(checkCancelPayment(pr, actor, opts.mayVoid ?? false));
  if (pr.journalEntryId) {
    // Checked before the claim so a closed year leaves the request untouched (cancelJournalInTx checks again).
    const je = await tx.journalEntry.findUnique({ where: { id: pr.journalEntryId }, select: { fiscalYearId: true, date: true } });
    if (je) await assertPeriodOpen(tx, { fiscalYearId: je.fiscalYearId, date: je.date }, 'pembayaran');
  }
  await claimStatus(tx, id, ['PAID'], {
    status: 'APPROVED',
    paidAt: null,
    paidById: null,
    paymentDate: null,
    cashAccountId: null,
    paymentReference: null,
    paymentId: null,
    settlementStatus: null,
    settlementNote: null,
    settlementDeadline: null,
    lastNote: reason.trim(),
  });
  await tx.paymentRequestSettlementLine.deleteMany({ where: { paymentRequestId: id } });
  // After the claim took it off the request: cancelPaymentInTx refuses a Payment a request still holds.
  if (pr.paymentId) await cancelPaymentInTx(tx, pr.paymentId, cancelTrail(actor.id, reason));
  if (pr.journalEntryId) {
    await cancelJournalInTx(tx, pr.journalEntryId, cancelTrail(actor.id, reason));
    await tx.paymentRequest.update({ where: { id }, data: { journalEntryId: null } });
  }
  await addHistory(tx, { requestId: id, action: 'CANCEL_PAYMENT', actorId: actor.id, fromStatus: 'PAID', toStatus: 'APPROVED', note: reason.trim() });
  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
  return { request: updated, events: [eventOf(updated, 'payment_cancelled', actor.id, reason.trim())] };
}
