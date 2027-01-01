// Books a reimbursement when it is approved (E8-R9, owner answer 45): one journal per receipt day
// (expensePeriods.ts planAccrualPeriods), debit expense, credit EMPLOYEE_REIMBURSE_PAYABLE. A receipt
// from a closed or locked month is dated on the approval day (postingDayFor, moveTo 'today'); one from a
// month of a reopened year that its window opens stays in that month (reopenedMonth, owner decision D3). Paying the
// request then debits the payable, not the expense.
//
// The approval is refused without the payable role, a receipt date on every line and a proof attached. Only
// a request that was approved without these journals before that rule keeps the older flow: its expense is
// booked on the payment date.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf, businessToday } from '../../utils/businessDate';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { getOpenFiscalYear } from '../../utils/fiscalYear';
import { businessDay } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { employeeRegisterLineRules } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { movedNarration, postingDayFor } from '../ledger/postingDay';
import { accountHolding, loadRoleTrail, reclassesFollowed } from '../ledger/roleAccountTrail';
import { activeAccrualJournals, recordRequestJournalInTx } from '../paymentRequestJournals';
import { PR_EXPENSE_DATE_REQUIRED, STALE_STATUS_ERROR } from '../paymentRequestRules';
import { postJournalInTx, resolveReimburseAccountId } from '../paymentRequestService';
import { settlementLines, toJournalLine } from '../paymentRequestSettlementRules';
import { missingMappingError } from '../systemAccounts';
import { planAccrualPeriods, type PeriodExpenseLine } from './expensePeriods';

type Tx = Prisma.TransactionClient;

/** Error code: a payment dated before the payable it clears stands on its account. */
export const PAYMENT_BEFORE_ACCRUAL = 'PAYMENT_BEFORE_ACCRUAL';
/** Error code: a reimbursement without a proof attached. */
export const PR_ATTACHMENT_REQUIRED = 'PR_ATTACHMENT_REQUIRED';
/** Error code: the expense accounts are fixed once the expense is booked. */
export const PR_ACCRUED = 'PR_ACCRUED';

const utcDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

interface AccrualRequest {
  id: string;
  number: string;
  purpose: string;
  payeeKind: string;
  partyId: string | null;
  type: { kind: string };
}

/** A line with the day of its receipt. */
type ReceiptLine = PeriodExpenseLine & { expenseDay: string };

async function linesOf(tx: Tx, requestId: string, lineAccounts: ReadonlyArray<{ id: string; expenseAccountId: string | null }> = []): Promise<PeriodExpenseLine[]> {
  const chosen = new Map(lineAccounts.map((l) => [l.id, l.expenseAccountId]));
  const rows = await tx.paymentRequestLine.findMany({ where: { paymentRequestId: requestId }, orderBy: { lineNo: 'asc' } });
  return rows.map((r) => ({
    description: r.description,
    amount: r.amount.toString(),
    expenseAccountId: chosen.has(r.id) ? chosen.get(r.id) ?? null : r.expenseAccountId,
    expenseDay: r.expenseDate ? businessDay(r.expenseDate) : null,
  }));
}

/** Every line as a receipt that can be booked. */
function receiptLines(lines: readonly PeriodExpenseLine[], payableAccountId: string, today: string): ReceiptLine[] {
  return lines.map((l, i) => {
    if (!l.expenseAccountId) {
      throw new BusinessError(`Akun biaya baris ${i + 1} belum diisi. Keuangan wajib memilih akun sebelum reimbursement disetujui.`);
    }
    if (l.expenseAccountId === payableAccountId) throw new BusinessError('Akun biaya tidak boleh sama dengan akun Hutang Reimburse Karyawan.');
    if (!l.expenseDay) {
      throw new BusinessError(`Tanggal belanja baris ${i + 1} belum diisi. Kembalikan pengajuan untuk direvisi.`, PR_EXPENSE_DATE_REQUIRED);
    }
    if (l.expenseDay > today) {
      throw new BusinessError(`Tanggal belanja baris ${i + 1} (${l.expenseDay}) sesudah hari ini (${today}). Kembalikan pengajuan untuk direvisi.`);
    }
    return { ...l, expenseDay: l.expenseDay };
  });
}

/** Days, fiscal years, numbers and account locks of every journal, in that order (plan step 10 §2.2). */
async function scheduleAccrual(tx: Tx, pr: AccrualRequest, lines: readonly ReceiptLine[], payableAccountId: string, now: Date) {
  const narration = `Reimbursement ${pr.number}: ${pr.purpose}`.slice(0, 250);
  const accounts = { advanceAccountId: null, cashAccountId: null, reimburseAccountId: payableAccountId };
  const placed: Array<{ posting: Awaited<ReturnType<typeof postingDayFor>>; fiscalYearId: string; lines: ReturnType<typeof toJournalLine>[] }> = [];
  for (const p of planAccrualPeriods(lines)) {
    const posting = await postingDayFor(tx, p.originDay, { now, moveTo: 'today', reopenedMonth: true });
    const { id: fiscalYearId } = await getOpenFiscalYear(tx, utcDay(posting.day));
    placed.push({ posting, fiscalYearId, lines: settlementLines(p, accounts, narration).map(toJournalLine) });
  }
  const numbers = await reserveDocumentNumbers(tx, placed.map((j) => ({ prefix: 'JV' as const, date: utcDay(j.posting.day), count: 1 })));
  await lockAccounts(tx, placed.flatMap((j) => j.lines.map((l) => l.accountId)));
  // A role move that committed before the lock took the payable to another account.
  if ((await resolveReimburseAccountId(tx)) !== payableAccountId) throw new BusinessError(STALE_STATUS_ERROR);
  return placed.map((j, i) => ({ ...j, narration: movedNarration(narration, j.posting), entryNumber: numbers[i]?.[0] }));
}

const hasProof = async (tx: Tx, requestId: string): Promise<boolean> =>
  (await tx.paymentRequestAttachment.count({ where: { paymentRequestId: requestId, scope: 'REQUEST' } })) > 0;

export interface PreparedAccrual {
  payableAccountId: string;
  journals: Awaited<ReturnType<typeof scheduleAccrual>>;
}

/**
 * Checks that a reimbursement can be booked; with `post` (its last approval) also schedules the
 * journals and locks their accounts, so call it before writing any row that references an account.
 * Null = nothing to post now: another kind of request, or an approval that is not the last.
 */
export async function prepareAccrualInTx(
  tx: Tx,
  pr: AccrualRequest,
  input: { lineAccounts?: ReadonlyArray<{ id: string; expenseAccountId: string | null }>; post: boolean; now: Date },
): Promise<PreparedAccrual | null> {
  if (pr.type.kind !== 'REIMBURSEMENT') return null;
  const payableAccountId = await resolveReimburseAccountId(tx);
  if (!payableAccountId) throw missingMappingError('EMPLOYEE_REIMBURSE_PAYABLE');
  if (!(await hasProof(tx, pr.id))) {
    throw new BusinessError('Reimbursement wajib melampirkan bukti (nota atau kuitansi). Kembalikan pengajuan untuk direvisi.', PR_ATTACHMENT_REQUIRED);
  }
  const lines = receiptLines(await linesOf(tx, pr.id, input.lineAccounts), payableAccountId, businessToday(input.now));
  return input.post ? { payableAccountId, journals: await scheduleAccrual(tx, pr, lines, payableAccountId, input.now) } : null;
}

export async function postAccrualInTx(tx: Tx, pr: AccrualRequest, accrual: PreparedAccrual, ctx: { actorId: string; now: Date }): Promise<void> {
  for (const j of accrual.journals) {
    const journal = await postJournalInTx(tx, {
      date: utcDay(j.posting.day),
      narration: j.narration,
      fiscalYearId: j.fiscalYearId,
      actorId: ctx.actorId,
      now: ctx.now,
      lines: j.lines,
      partyId: pr.payeeKind === 'VENDOR' ? pr.partyId : null,
      // The payable is set by the server; expense accounts keep PAYMENT_REQUEST_RULE.
      lineRules: employeeRegisterLineRules(accrual.payableAccountId),
      entryNumber: j.entryNumber,
      sourceKey: sourceKeys.paymentRequestAccrual(pr.id, j.posting.originDay),
    });
    await recordRequestJournalInTx(tx, {
      paymentRequestId: pr.id,
      journalEntryId: journal.id,
      kind: 'ACCRUAL',
      originDay: utcDay(j.posting.originDay),
      advanceAmount: new Decimal(0),
    });
  }
}

export interface HeldPayable {
  /** The account holding the payable now (§2.5), which the payment debits. */
  accountId: string;
  /** First day it stands there in full: the last accrual journal, or a later reclass of the role. */
  payFrom: string;
}

/** The booked payable of a request; null when its expense was not booked on approval. */
export async function heldPayable(tx: Tx, requestId: string): Promise<HeldPayable | null> {
  const journals = await activeAccrualJournals(tx, requestId);
  const credited = journals[0]?.items.find((i) => new Decimal(i.credit.toString()).gt(0));
  if (!credited) return null;
  // Posted in one transaction under the account lock, so a reclass took all of them or none.
  const posted = { accountId: credited.accountId, postedAt: journals[0]!.createdAt };
  const trail = await loadRoleTrail(tx, 'EMPLOYEE_REIMBURSE_PAYABLE');
  const days = [...journals.map((j) => businessDayOf(j.date)), ...reclassesFollowed(trail, posted).map((s) => s.day)].sort();
  return { accountId: accountHolding(trail, posted), payFrom: days[days.length - 1]! };
}

/** An earlier payment would leave the payable with a debit balance on the days in between. */
export function assertPayableOn(payable: HeldPayable, paymentDay: string): void {
  if (paymentDay < payable.payFrom) {
    throw new BusinessError(
      `Tanggal bayar ${paymentDay} tidak boleh sebelum ${payable.payFrom}, tanggal hutang reimburse pengajuan ini dibukukan.`,
      PAYMENT_BEFORE_ACCRUAL,
    );
  }
}

const AWAITING_FINANCE: readonly string[] = ['PENDING_FINANCE', 'PENDING_DIRECTOR'];

/**
 * Tells Finance what is missing before a reimbursement can be approved, or that one approved without its
 * payable is booked when it is paid; [] when it is or will be accrued.
 */
export async function unaccruedWarnings(
  tx: Tx,
  pr: { id: string; status: string; type: { kind: string }; lines: ReadonlyArray<{ expenseDate: Date | null }> },
  accrued: boolean,
): Promise<string[]> {
  if (accrued || pr.type.kind !== 'REIMBURSEMENT') return [];
  if (pr.status === 'APPROVED') return ['Pengajuan ini disetujui tanpa jurnal hutang reimburse, jadi bebannya dibukukan pada tanggal bayar.'];
  if (!AWAITING_FINANCE.includes(pr.status)) return [];
  return [
    ...(pr.lines.some((l) => !l.expenseDate) ? ['Ada baris tanpa tanggal belanja. Kembalikan pengajuan untuk direvisi; tanpa tanggal itu pengajuan tidak bisa disetujui.'] : []),
    ...((await hasProof(tx, pr.id)) ? [] : ['Pengajuan ini belum punya lampiran bukti. Kembalikan untuk direvisi; tanpa bukti pengajuan tidak bisa disetujui.']),
    ...((await resolveReimburseAccountId(tx)) ? [] : ['Akun sistem Hutang Reimburse Karyawan belum dipetakan. Petakan dulu; tanpa akun itu pengajuan tidak bisa disetujui.']),
  ];
}
