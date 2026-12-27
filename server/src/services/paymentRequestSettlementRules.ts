/**
 * Pertanggungjawaban uang muka / perjalanan dinas — pure rules (stage 2):
 * statuses, who may act, the settlement journal and the open-advance
 * aging helpers. No database access; paymentRequestSettlementService.ts
 * applies them inside transactions.
 *
 * settlementStatus (on a PAID advance request):
 *   OPEN ──submit──▶ SUBMITTED (atasan) ──▶ PENDING_FINANCE ──post──▶ SETTLED
 *        (no active supervisor → straight to PENDING_FINANCE)
 *   Supervisor or Finance can RETURN (→ REVISION, requester edits & resubmits).
 *   Finance can cancel the posting (SETTLED → PENDING_FINANCE, journal voided).
 *   Nobody — not even a super admin — decides on their own settlement.
 *
 * Journals (realized R vs advance A). Expenses go to the month they were spent in, so a settlement
 * may post several balanced entries (paymentRequest/expensePeriods.ts). Taken together:
 *   DR each line's expense account (grouped)            = R
 *   CR Uang Muka Karyawan (1.5.6)                       = min(R, A)
 *   R < A  (sisa)      : DR kas/bank (A−R)  / CR 1.5.6 (A−R)   employee returns cash
 *   R > A  (kurang)    : CR kas/bank (R−A)                      company reimburses now
 *   R = A              : no cash line
 */
import Decimal from 'decimal.js';
import type { AdvanceMove } from './paymentRequest/advanceHolding';
import { planExpensePeriods, type LateExpense, type PeriodAmounts } from './paymentRequest/expensePeriods';
import {
  SELF_APPROVAL_ERROR,
  computeTotal,
  isAdvanceKind,
  type Actor,
  type Check,
  type JournalLine,
  type PrRef,
} from './paymentRequestRules';

export const SETTLEMENT_STATUSES = ['OPEN', 'SUBMITTED', 'PENDING_FINANCE', 'REVISION', 'SETTLED'] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];

/** Advance paid but not yet fully settled. */
export const OUTSTANDING_SETTLEMENT_STATUSES: readonly SettlementStatus[] = ['OPEN', 'SUBMITTED', 'PENDING_FINANCE', 'REVISION'];
export const SETTLEMENT_EDITABLE: readonly SettlementStatus[] = ['OPEN', 'REVISION'];

/** An open advance older than this many days (since payment) is highlighted / warned about. */
export const SETTLEMENT_OVERDUE_DAYS = 14;

const ok: Check = { ok: true };
const fail = (error: string): Check => ({ ok: false, error });

export interface SettlementRef extends Pick<PrRef, 'requesterId'> {
  status: string;
  settlementStatus: string | null;
  settlementSupervisorId: string | null;
}

export type SettlementStep = 'SUPERVISOR' | 'FINANCE';

export function settlementStepFor(settlementStatus: string | null): SettlementStep | null {
  if (settlementStatus === 'SUBMITTED') return 'SUPERVISOR';
  if (settlementStatus === 'PENDING_FINANCE') return 'FINANCE';
  return null;
}

export function checkSettlementEditable(pr: SettlementRef, actorId: string): Check {
  if (pr.requesterId !== actorId) return fail('Hanya pengaju yang dapat mengisi pertanggungjawaban.');
  if (pr.status !== 'PAID') return fail('Pertanggungjawaban hanya untuk uang muka yang sudah dibayar.');
  if (!SETTLEMENT_EDITABLE.includes(pr.settlementStatus as SettlementStatus)) {
    return fail('Pertanggungjawaban hanya bisa diubah saat Belum Dipertanggungjawabkan atau Perlu Revisi.');
  }
  return ok;
}

export function checkSettlementSubmittable(
  pr: SettlementRef,
  actorId: string,
  facts: { lineCount: number; totalAmount: number },
): Check {
  const editable = checkSettlementEditable(pr, actorId);
  if (!editable.ok) return editable;
  if (facts.lineCount < 1) return fail('Tambahkan minimal satu rincian realisasi.');
  if (!(facts.totalAmount > 0)) return fail('Total realisasi harus lebih dari 0.');
  return ok;
}

/** Can this actor decide (approve / return / post) at the settlement's current step? */
export function checkSettlementDecide(
  pr: SettlementRef,
  actor: Actor,
): { ok: true; step: SettlementStep } | { ok: false; error: string } {
  const step = pr.status === 'PAID' ? settlementStepFor(pr.settlementStatus) : null;
  if (!step) return { ok: false, error: 'Pertanggungjawaban tidak sedang menunggu persetujuan.' };
  if (actor.id === pr.requesterId) return { ok: false, error: SELF_APPROVAL_ERROR };
  if (step === 'SUPERVISOR' && actor.id !== pr.settlementSupervisorId) {
    return { ok: false, error: 'Hanya atasan langsung pengaju yang dapat memproses tahap ini.' };
  }
  if (step === 'FINANCE' && !actor.isFinance) {
    return { ok: false, error: 'Hanya Keuangan yang dapat memverifikasi dan memposting pertanggungjawaban.' };
  }
  return { ok: true, step };
}

export function checkCancelSettlementPosting(pr: SettlementRef, actor: Actor): Check {
  if (!actor.isFinance) return fail('Hanya Keuangan yang dapat membatalkan posting pertanggungjawaban.');
  if (pr.settlementStatus !== 'SETTLED') return fail('Pertanggungjawaban ini belum diposting.');
  return ok;
}

/** Cancel-payment of the original advance is only allowed while no settlement is under way. */
export function checkAdvanceFreeOfSettlement(settlementStatus: string | null | undefined): Check {
  if (settlementStatus === 'SETTLED') {
    return fail('Uang muka sudah dipertanggungjawabkan; batalkan posting pertanggungjawaban terlebih dahulu.');
  }
  if (settlementStatus && settlementStatus !== 'OPEN') {
    return fail('Pertanggungjawaban uang muka sedang diproses; selesaikan atau kembalikan dulu sebelum membatalkan pembayaran.');
  }
  return ok;
}

/**
 * Whether paying this request opens a settlement: always for an advance kind
 * (CASH_ADVANCE/TRAVEL → DR 1.5.6), never for another. The settlement is the
 * only way to clear that account, which is closed to free journals.
 */
export function initialSettlementStatus(kind: string): 'OPEN' | null {
  return isAdvanceKind(kind) ? 'OPEN' : null;
}

// Journal

export interface SettlementLineInput {
  description: string;
  amount: Decimal.Value;
  expenseAccountId: string | null;
  /** Business day (YYYY-MM-DD) spent; null = the settlement date. */
  expenseDay?: string | null;
  /** The expense account is mapped to FIXED_ASSET: the line is never split over two journals. */
  isFixedAsset?: boolean;
}

export type SettlementMode = 'EXACT' | 'RETURN' | 'REIMBURSE';

export interface SettlementPreviewLine {
  side: 'DR' | 'CR';
  /** null = still to be chosen by Finance (expense account of a line). */
  accountId: string | null;
  amount: number;
  description: string;
}

export interface SettlementPreview {
  realized: number;
  advance: number;
  /** R − A: negative = sisa uang muka (employee returns), positive = kurang bayar. */
  difference: number;
  mode: SettlementMode;
  cashRequired: boolean;
  /** All journals taken together; what passes through the reimbursement payable nets out. */
  lines: SettlementPreviewLine[];
  /** One entry per day the settlement belongs to, oldest first. */
  journals: SettlementPreviewJournal[];
  problems: string[];
  /** Nothing here blocks posting. */
  warnings: string[];
}

export interface SettlementPreviewJournal {
  /** The day the entry belongs to; a locked or closed period moves the posting later. */
  originDay: string;
  lines: SettlementPreviewLine[];
}

interface SettlementAccounts {
  /** The account holding the advance now. */
  advanceAccountId: string | null;
  /** Accounts the advance was moved away from since its payment. */
  formerAdvanceAccountIds?: readonly string[];
  cashAccountId: string | null;
  /** EMPLOYEE_REIMBURSE_PAYABLE; null while the role is not mapped. */
  reimburseAccountId: string | null;
}

/** Journal lines of one posting: expenses grouped per account, then the other side. */
export function settlementLines(p: PeriodAmounts, accounts: SettlementAccounts, narration: string): SettlementPreviewLine[] {
  const byAccount = new Map<string | null, { amount: Decimal; descriptions: string[] }>();
  for (const l of p.expenses) {
    const cur = byAccount.get(l.expenseAccountId) ?? { amount: new Decimal(0), descriptions: [] };
    byAccount.set(l.expenseAccountId, { amount: cur.amount.plus(l.amount), descriptions: [...cur.descriptions, l.description] });
  }
  const line = (side: 'DR' | 'CR', accountId: string | null, amount: Decimal, description: string): SettlementPreviewLine => ({
    side, accountId, amount: amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(), description: description.slice(0, 250),
  });
  const { advanceAccountId, cashAccountId, reimburseAccountId } = accounts;
  return [
    ...[...byAccount].map(([accountId, v]) => line('DR', accountId, v.amount, v.descriptions.join('; '))),
    line('DR', reimburseAccountId, p.payableCleared, `Pelunasan hutang reimburse: ${narration}`),
    line('CR', advanceAccountId, p.advanceSpent, narration),
    line('CR', reimburseAccountId, p.payableRaised, `Belanja memakai uang pengaju: ${narration}`),
    line('DR', cashAccountId, p.advanceReturned, `Pengembalian sisa uang muka: ${narration}`),
    line('CR', advanceAccountId, p.advanceReturned, `Sisa uang muka dikembalikan: ${narration}`),
    line('CR', cashAccountId, p.cashPaid, `Kekurangan dibayar ke pengaju: ${narration}`),
  ].filter((l) => l.amount > 0);
}

/** Lines of an advance move: what a reclass took from the old account although a settlement journal dated before it had spent it. */
export function advanceMoveLines(move: AdvanceMove, narration: string): SettlementPreviewLine[] {
  const amount = move.amount.toNumber();
  const description = `Koreksi pindah akun uang muka: ${narration}`.slice(0, 250);
  return [
    { side: 'DR', accountId: move.fromAccountId, amount, description },
    { side: 'CR', accountId: move.toAccountId, amount, description },
  ];
}

const lateWarning = (l: LateExpense): string =>
  `Belanja bulan ${l.month} dibebankan pada ${l.bookedDay}, terlambat ${l.months} bulan, karena akun sistem Hutang Reimburse Karyawan belum dipetakan.`;

export interface SettlementJournalInput extends SettlementAccounts {
  lines: readonly SettlementLineInput[];
  advanceAmount: Decimal.Value;
  narration: string;
  /** Day the advance was paid, YYYY-MM-DD. */
  paymentDay: string;
  settlementDay: string;
}

function lineProblems(lines: readonly SettlementLineInput[], settlementDay: string): string[] {
  return lines.flatMap((l, i) => [
    ...(l.expenseAccountId ? [] : [`Akun biaya baris ${i + 1} belum diisi.`]),
    ...(l.expenseDay && l.expenseDay > settlementDay
      ? [`Tanggal belanja baris ${i + 1} (${l.expenseDay}) tidak boleh sesudah tanggal pertanggungjawaban ${settlementDay}.`]
      : []),
  ]);
}

function settlementProblems(input: SettlementJournalInput, realized: Decimal, mode: SettlementMode): string[] {
  const { advanceAccountId, cashAccountId, reimburseAccountId } = input;
  const usesCash = mode !== 'EXACT';
  const isExpense = (accountId: string | null) => accountId !== null && input.lines.some((l) => l.expenseAccountId === accountId);
  const advanceAccounts = [advanceAccountId, ...(input.formerAdvanceAccountIds ?? [])];
  const checks: Array<[boolean, string]> = [
    [input.lines.length === 0 || !realized.gt(0), 'Total realisasi harus lebih dari 0.'],
    [!advanceAccountId, 'Akun sistem "Uang Muka Karyawan" belum dipetakan. Atur di Pengaturan → Akun Sistem.'],
    [mode === 'RETURN' && !cashAccountId, 'Pilih akun kas/bank tempat sisa uang muka dikembalikan pengaju.'],
    [mode === 'REIMBURSE' && !cashAccountId, 'Pilih akun kas/bank untuk membayar kekurangan ke pengaju.'],
  ];
  const accountChecks: Array<[boolean, string]> = [
    [usesCash && isExpense(cashAccountId), 'Akun kas/bank tidak boleh sama dengan akun biaya.'],
    [usesCash && cashAccountId !== null && advanceAccounts.includes(cashAccountId), 'Akun kas/bank tidak boleh sama dengan akun Uang Muka Karyawan.'],
    [advanceAccounts.some(isExpense), 'Akun biaya tidak boleh sama dengan akun Uang Muka Karyawan.'],
    [isExpense(reimburseAccountId), 'Akun biaya tidak boleh sama dengan akun Hutang Reimburse Karyawan.'],
  ];
  const failed = (list: Array<[boolean, string]>) => list.filter(([bad]) => bad).map(([, message]) => message);
  return [...new Set([...failed(checks), ...lineProblems(input.lines, input.settlementDay), ...failed(accountChecks)])];
}

/**
 * Journal preview + validation. `problems` lists everything that blocks
 * posting (missing expense account, missing cash account, same account on both
 * sides, an expense after the settlement date); the preview itself is always
 * produced so the UI can show it.
 */
export function previewSettlementJournal(input: SettlementJournalInput): SettlementPreview {
  const realized = computeTotal(input.lines);
  const advance = new Decimal(input.advanceAmount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const diff = realized.minus(advance);
  const mode: SettlementMode = diff.isZero() ? 'EXACT' : diff.lt(0) ? 'RETURN' : 'REIMBURSE';
  const zero = new Decimal(0);
  const merged: PeriodAmounts = {
    expenses: input.lines,
    advanceSpent: Decimal.min(realized, advance),
    advanceReturned: Decimal.max(diff.negated(), zero),
    payableRaised: zero,
    payableCleared: zero,
    cashPaid: Decimal.max(diff, zero),
  };
  const plan = planExpensePeriods({
    lines: input.lines,
    advance,
    paymentDay: input.paymentDay,
    settlementDay: input.settlementDay,
    payableMapped: input.reimburseAccountId !== null,
  });
  const undated = input.lines.filter((l) => !l.expenseDay).length;
  return {
    realized: realized.toNumber(),
    advance: advance.toNumber(),
    difference: diff.toNumber(),
    mode,
    cashRequired: mode !== 'EXACT',
    lines: settlementLines(merged, input, input.narration),
    journals: plan.postings.map((p) => ({ originDay: p.originDay, lines: settlementLines(p, input, input.narration) })),
    problems: settlementProblems(input, realized, mode),
    warnings: [
      ...plan.late.map(lateWarning),
      ...(undated > 0 ? [`${undated} baris tanpa tanggal belanja dibebankan pada tanggal pertanggungjawaban.`] : []),
    ],
  };
}

export interface SettlementJournal {
  originDay: string;
  lines: JournalLine[];
}

export const toJournalLine = (l: SettlementPreviewLine): JournalLine => ({
  accountId: l.accountId as string,
  debit: l.side === 'DR' ? l.amount : 0,
  credit: l.side === 'CR' ? l.amount : 0,
  description: l.description,
});

const isBalanced = (lines: readonly JournalLine[]): boolean =>
  lines.reduce((s, l) => s.plus(l.debit).minus(l.credit), new Decimal(0)).isZero();

/** Postable journals, or the reason it cannot be posted. Each is balanced when ok. */
export function buildSettlementJournals(
  input: SettlementJournalInput,
): { ok: true; journals: SettlementJournal[]; preview: SettlementPreview } | { ok: false; error: string; preview: SettlementPreview } {
  const preview = previewSettlementJournal(input);
  if (preview.problems.length > 0) return { ok: false, error: preview.problems[0] as string, preview };
  const journals = preview.journals.map((j) => ({ originDay: j.originDay, lines: j.lines.map(toJournalLine) }));
  if (!journals.every((j) => isBalanced(j.lines))) return { ok: false, error: 'Jurnal tidak seimbang.', preview };
  return { ok: true, journals, preview };
}

// Aging

const DAY_MS = 86_400_000;

/** Whole days since the advance was paid (never negative). */
export function advanceAgeDays(paymentDate: Date | string | null | undefined, now: Date = new Date()): number {
  if (!paymentDate) return 0;
  const paid = new Date(paymentDate);
  const a = Date.UTC(paid.getUTCFullYear(), paid.getUTCMonth(), paid.getUTCDate());
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.floor((b - a) / DAY_MS));
}

/** Overdue = older than N days since payment, or past the requester's own deadline. */
export function isAdvanceOverdue(
  row: { paymentDate: Date | string | null; settlementDeadline?: Date | string | null },
  now: Date = new Date(),
  overdueDays: number = SETTLEMENT_OVERDUE_DAYS,
): boolean {
  if (row.settlementDeadline) {
    const d = new Date(row.settlementDeadline);
    const dl = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    if (today > dl) return true;
  }
  return advanceAgeDays(row.paymentDate, now) > overdueDays;
}

export interface AdvanceRow {
  requesterId: string;
  requesterName: string;
  totalAmount: Decimal.Value | { toString(): string };
  paymentDate: Date | string | null;
  settlementDeadline?: Date | string | null;
}

export interface AdvanceSummary {
  count: number;
  amount: number;
  overdueCount: number;
  overdueAmount: number;
  overdueDays: number;
  byEmployee: Array<{ employeeId: string; name: string; count: number; amount: number; overdueCount: number; oldestDays: number }>;
}

/** Outstanding advances → totals + per-employee breakdown (largest amount first). */
export function summarizeAdvances(rows: readonly AdvanceRow[], now: Date = new Date(), overdueDays: number = SETTLEMENT_OVERDUE_DAYS): AdvanceSummary {
  let amount = new Decimal(0);
  let overdueAmount = new Decimal(0);
  let overdueCount = 0;
  const per = new Map<string, { name: string; count: number; amount: Decimal; overdueCount: number; oldestDays: number }>();
  for (const r of rows) {
    const a = new Decimal(r.totalAmount.toString());
    const overdue = isAdvanceOverdue(r, now, overdueDays);
    const age = advanceAgeDays(r.paymentDate, now);
    amount = amount.plus(a);
    if (overdue) {
      overdueAmount = overdueAmount.plus(a);
      overdueCount += 1;
    }
    const cur = per.get(r.requesterId) ?? { name: r.requesterName, count: 0, amount: new Decimal(0), overdueCount: 0, oldestDays: 0 };
    per.set(r.requesterId, {
      name: cur.name,
      count: cur.count + 1,
      amount: cur.amount.plus(a),
      overdueCount: cur.overdueCount + (overdue ? 1 : 0),
      oldestDays: Math.max(cur.oldestDays, age),
    });
  }
  const byEmployee = [...per.entries()]
    .map(([employeeId, v]) => ({ employeeId, name: v.name, count: v.count, amount: v.amount.toNumber(), overdueCount: v.overdueCount, oldestDays: v.oldestDays }))
    .sort((x, y) => y.amount - x.amount);
  return { count: rows.length, amount: amount.toNumber(), overdueCount, overdueAmount: overdueAmount.toNumber(), overdueDays, byEmployee };
}
