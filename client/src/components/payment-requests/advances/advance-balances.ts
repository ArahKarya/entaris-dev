/** Employee advance balances on a day: GET /payment-requests/advances (server/src/services/employeeAdvanceList.ts). */
import type { Paginated } from '@/components/shared';
import type { AssignableRow } from '@/components/cash-book/AssignEmployeeDialog';

export interface AdvanceDocument {
  source: 'REQUEST' | 'CASH_BOOK' | 'OPENING';
  /** Payment request id, cash book row id, or opening balance id. */
  id: string;
  /** null for an opening balance. */
  number: string | null;
  journalEntryId: string | null;
  day: string;
  description: string;
  /** Negative for a return. */
  amount: number;
  remaining: number;
  ageDays: number;
  settlementStatus: string | null;
}

export interface EmployeeBalance {
  /** null = cash book rows without an employee. */
  employeeId: string | null;
  name: string | null;
  isActive: boolean | null;
  balance: number;
  requestBalance: number;
  /** Cash book advances and opening balances. */
  cashBookBalance: number;
  oldestDays: number;
  documents: AdvanceDocument[];
}

export interface AdvanceAccount {
  accountId: string;
  accountNumber: string;
  name: string;
  gl: number;
  register: number;
  /** gl - register. */
  difference: number;
  note: 'remapResidue' | 'sharedAccount' | null;
}

export interface AdvanceBalances extends Paginated<EmployeeBalance> {
  asOf: string;
  totals: { balance: number; requestBalance: number; cashBookBalance: number };
  /** null for someone who sees only their own advances. */
  accounts: AdvanceAccount[] | null;
}

/** The key of the group of rows without an employee. */
export const NO_EMPLOYEE_KEY = 'none';
export const balanceKey = (row: Pick<EmployeeBalance, 'employeeId'>): string => row.employeeId ?? NO_EMPLOYEE_KEY;

/**
 * Where a document opens: a payment request on its own page, which has the settlement; a cash book row at
 * its journal, found by the "Buku Kas <draft> #<row>:" narration. An opening balance has no document.
 */
export function documentLink(doc: AdvanceDocument): string | null {
  if (doc.source === 'REQUEST') return `/payment-requests/${doc.id}`;
  return doc.source === 'CASH_BOOK' && doc.number ? `/gl?q=${encodeURIComponent(`${doc.number}:`)}` : null;
}

/** The cash book row behind a document, for AssignEmployeeDialog. */
export const assignableRow = (doc: AdvanceDocument, employeeId: string | null): AssignableRow => ({
  id: doc.id, number: doc.number ?? '', description: doc.description, amount: doc.amount, day: doc.day, employeeId,
});
