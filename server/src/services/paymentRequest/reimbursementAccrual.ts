// Books a reimbursement when it is approved (E8-R9, plan step 10 PR-10.P2): one journal per expense
// month (expensePeriods.ts planAccrualPeriods), debit expense, credit EMPLOYEE_REIMBURSE_PAYABLE, each
// dated by postingDayFor. Paying it then debits the payable, not the expense. A request without these
// journals (role not mapped, a line without a date, approved before this existed) keeps the older
// flow: its expense is booked on the payment date.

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
import { STALE_STATUS_ERROR } from '../paymentRequestRules';
import { postJournalInTx, resolveReimburseAccountId } from '../paymentRequestService';
import { settlementLines, toJournalLine } from '../paymentRequestSettlementRules';
import { planAccrualPeriods, type PeriodExpenseLine } from './expensePeriods';

type Tx = Prisma.TransactionClient;

/** Error code: a payment dated before the payable it clears stands on its account. */
export const PAYMENT_BEFORE_ACCRUAL = 'PAYMENT_BEFORE_ACCRUAL';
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

const isDated = (lines: readonly PeriodExpenseLine[]): boolean => lines.every((l) => !!l.expenseDay);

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

function assertAccruable(lines: readonly PeriodExpenseLine[], payableAccountId: string, today: string): void {
  lines.forEach((l, i) => {
    if (!l.expenseAccountId) {
      throw new BusinessError(`Akun biaya baris ${i + 1} belum diisi. Keuangan wajib memilih akun sebelum reimbursement disetujui.`);
    }
    if (l.expenseAccountId === payableAccountId) throw new BusinessError('Akun biaya tidak boleh sama dengan akun Hutang Reimburse Karyawan.');
    if (l.expenseDay && l.expenseDay > today) {
      throw new BusinessError(`Tanggal belanja baris ${i + 1} (${l.expenseDay}) sesudah hari ini (${today}). Kembalikan pengajuan untuk direvisi.`);
    }
  });
}

/** Days, fiscal years, numbers and account locks of every journal, in that order (plan step 10 §2.2). */
async function scheduleAccrual(tx: Tx, pr: AccrualRequest, lines: readonly PeriodExpenseLine[], payableAccountId: string, now: Date) {
  const narration = `Reimbursement ${pr.number}: ${pr.purpose}`.slice(0, 250);
  const accounts = { advanceAccountId: null, cashAccountId: null, reimburseAccountId: payableAccountId };
  const placed: Array<{ posting: Awaited<ReturnType<typeof postingDayFor>>; fiscalYearId: string; lines: ReturnType<typeof toJournalLine>[] }> = [];
  for (const p of planAccrualPeriods(lines, businessToday(now))) {
    const posting = await postingDayFor(tx, p.originDay, { now });
    const { id: fiscalYearId } = await getOpenFiscalYear(tx, utcDay(posting.day));
    placed.push({ posting, fiscalYearId, lines: settlementLines(p, accounts, narration).map(toJournalLine) });
  }
  const numbers = await reserveDocumentNumbers(tx, placed.map((j) => ({ prefix: 'JV' as const, date: utcDay(j.posting.day), count: 1 })));
  await lockAccounts(tx, placed.flatMap((j) => j.lines.map((l) => l.accountId)));
  // A role move that committed before the lock took the payable to another account.
  if ((await resolveReimburseAccountId(tx)) !== payableAccountId) throw new BusinessError(STALE_STATUS_ERROR);
  return placed.map((j, i) => ({ ...j, narration: movedNarration(narration, j.posting), entryNumber: numbers[i]?.[0] }));
}

export interface PreparedAccrual {
  payableAccountId: string;
  journals: Awaited<ReturnType<typeof scheduleAccrual>>;
}

/**
 * Checks that a reimbursement can be booked; with `post` (its last approval) also schedules the
 * journals and locks their accounts, so call it before writing any row that references an account.
 * Null = nothing to post now.
 */
export async function prepareAccrualInTx(
  tx: Tx,
  pr: AccrualRequest,
  input: { lineAccounts?: ReadonlyArray<{ id: string; expenseAccountId: string | null }>; post: boolean; now: Date },
): Promise<PreparedAccrual | null> {
  if (pr.type.kind !== 'REIMBURSEMENT') return null;
  const payableAccountId = await resolveReimburseAccountId(tx);
  const lines = await linesOf(tx, pr.id, input.lineAccounts);
  if (!payableAccountId || !isDated(lines)) return null;
  assertAccruable(lines, payableAccountId, businessToday(input.now));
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

const UNBOOKED_STATUSES: readonly string[] = ['PENDING_FINANCE', 'PENDING_DIRECTOR', 'APPROVED'];

/** Tells Finance that the expense of a reimbursement will be booked when it is paid, and why; [] when it is or will be accrued. */
export async function unaccruedWarnings(
  tx: Tx,
  pr: { status: string; type: { kind: string }; lines: ReadonlyArray<{ expenseDate: Date | null }> },
  accrued: boolean,
): Promise<string[]> {
  if (accrued || pr.type.kind !== 'REIMBURSEMENT' || !UNBOOKED_STATUSES.includes(pr.status)) return [];
  if (pr.lines.some((l) => !l.expenseDate)) {
    return ['Ada baris tanpa tanggal belanja, jadi beban pengajuan ini dibukukan pada tanggal bayar.'];
  }
  if (!(await resolveReimburseAccountId(tx))) {
    return ['Akun sistem Hutang Reimburse Karyawan belum dipetakan, jadi beban pengajuan ini dibukukan pada tanggal bayar, bukan di bulan belanjanya.'];
  }
  return pr.status === 'APPROVED'
    ? ['Pengajuan ini disetujui tanpa jurnal hutang reimburse, jadi bebannya dibukukan pada tanggal bayar.']
    : [];
}
