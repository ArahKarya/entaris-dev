/**
 * Employee advances on Draft Buku Kas rows (E8-R11): types, the employee query and the previews shown
 * while a draft is reviewed. The server decides what may be returned (services/cashBookEmployee.ts);
 * the amounts here only tell the user in advance.
 */
import { useQuery } from '@tanstack/react-query';
import i18n from '@/i18n';
import { fetchAllPages, type ComboboxOption } from '@/components/shared';
import { formatMoney } from '@/components/payment-requests/payment-request';
import { CB_ENDPOINT, pendingRows, type DraftRow } from './cash-book';

/** Page size cap of GET /cash-book-drafts/employees. */
const EMPLOYEE_PAGE_SIZE = 200;

export interface OpenAdvanceRequest {
  id: string;
  number: string;
  /** null = paid before settlements existed, so there is no settlement to fill in. */
  settlementStatus: string | null;
}

export interface CashBookEmployee {
  id: string;
  fullName: string;
  isActive: boolean;
  /** What the employee can still return through the cash book on the day asked for. */
  cashBookRemaining: number;
  /** Paid advance requests still open; the cash book does not close them. */
  openRequests: OpenAdvanceRequest[];
}

/** Every user, inactive ones included, with their advances on `asOf` (default: today). Rows of the same day share one query. */
export function useCashBookEmployees(asOf?: string, enabled = true) {
  return useQuery({
    queryKey: ['cash-book-drafts', 'employees', asOf ?? 'today'],
    queryFn: async () =>
      (await fetchAllPages<CashBookEmployee>(`${CB_ENDPOINT}/employees`, asOf ? { asOf } : {}, { pageSize: EMPLOYEE_PAGE_SIZE })).rows,
    enabled,
    staleTime: 30_000,
  });
}

/** Picker options: the name, with the advance still open or "nonaktif" as the hint. */
export function employeeOptions(employees: readonly CashBookEmployee[]): ComboboxOption[] {
  return employees.map((e) => {
    const hints = [
      ...(e.cashBookRemaining > 0 ? [formatMoney(e.cashBookRemaining)] : []),
      ...(e.isActive ? [] : [i18n.t('finance:advanceEmployee.inactive')]),
    ];
    return { value: e.id, label: e.fullName, ...(hints.length > 0 ? { hint: hints.join(' · ') } : {}) };
  });
}

const cents = (n: number): number => Math.round(n * 100);

type AdvanceRow = Pick<DraftRow, 'idx' | 'rowDate' | 'amount' | 'txnType' | 'employeeId' | 'skip' | 'journalEntryId'>;

/**
 * What the rows still to be posted add to an employee's remaining advance on `day`: advances up to that
 * day, less the returns. For a row of the draft only the returns before it count (by date, then number),
 * the order in which posting takes them.
 */
export function advanceInDraft(rows: readonly AdvanceRow[], employeeId: string, day: string, before?: number): number {
  const total = rows
    .filter((r) => r.employeeId === employeeId && !r.skip && !r.journalEntryId)
    .reduce((sum, r) => {
      if (r.txnType === 'uang_muka') return r.rowDate <= day ? sum + cents(r.amount) : sum;
      if (r.txnType !== 'terima_kasbon') return sum;
      const first = before === undefined || r.rowDate < day || (r.rowDate === day && r.idx < before);
      return first ? sum - cents(r.amount) : sum;
    }, 0);
  return total / 100;
}

/** `advanceInDraft` of every return still to be posted, by row id. */
export function advancesInDraft(rows: readonly DraftRow[]): ReadonlyMap<string, number> {
  return new Map(
    pendingRows(rows).flatMap((r): Array<[string, number]> =>
      r.txnType === 'terima_kasbon' && r.employeeId ? [[r.id, advanceInDraft(rows, r.employeeId, r.rowDate, r.idx)]] : [],
    ),
  );
}

export interface AdvanceSpentInput {
  employeeId: string;
  employeeName: string;
  date: string;
  /** The advance being closed. */
  advance: number;
  /** What the receipts add up to. */
  spent: number;
  description: string;
  accountId: string;
}

/**
 * An advance that was spent is recorded as two rows: the whole advance comes back and the receipts go
 * out, so the cash moves by the difference only. Without an account the server proposes one for review.
 */
export function advanceSpentRows(input: AdvanceSpentInput): Array<Record<string, unknown>> {
  const { date, employeeId } = input;
  return [
    {
      date, employeeId, masuk: input.advance, txnType: 'terima_kasbon', confidence: 1,
      description: i18n.t('finance:advanceSpent.returnDescription', { name: input.employeeName }),
    },
    {
      date, keluar: input.spent, txnType: 'pengeluaran', description: input.description.trim(),
      ...(input.accountId ? { accountId: input.accountId, confidence: 1 } : {}),
    },
  ];
}
