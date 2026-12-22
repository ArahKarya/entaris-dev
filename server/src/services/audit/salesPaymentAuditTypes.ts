// Shared shapes of the read-only sales, payment and deposit audit (scripts/repair/e8-sales-payment-audit.ts,
// core in salesPaymentAudit.ts): one registry of sections, each a read-only query over the caller's
// transaction that returns rows for the one CSV the accountant receives. The column probe is the
// purchase audit's (step 7, purchaseAudit.ts), imported rather than copied.

import type { Prisma } from '@prisma/client';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type Tx = Prisma.TransactionClient;

export const SALES_PAYMENT_AUDIT_SECTION_IDS = [
  'delivery-billing',
  'return-credit',
  'sales-accounts',
  'sales-totals',
  'payment-splits',
  'allocation-history',
  'overpayment',
  'refund-unsourced',
  'deposits',
  'small-remainders',
  'invoice-status',
  'so-links',
] as const;

export type SalesPaymentAuditSectionId = (typeof SALES_PAYMENT_AUDIT_SECTION_IDS)[number];

export interface SalesPaymentAuditRow {
  section: SalesPaymentAuditSectionId;
  /** Machine-readable reason, kebab-case, stable for the accountant's filters. */
  cause: string;
  /** Id of the record the finding is about (line, document, split, application, account or party). */
  key: string;
  /** Number of the document the row belongs to (SJ, SI, SO, QT, PRF, PAY, PI, JV) or a master code. */
  document: string;
  /** Business day (WIB) of that document, or null. */
  date: string | null;
  /** Customer or Supplier name, or null. */
  party: string | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

/** What a section query returns: a row without its section, with the document date as stored. */
export type RawAuditRow = Omit<SalesPaymentAuditRow, 'section' | 'date'> & { date: Date | null };

/** Columns from a later step a section adapts to (they change the query, never make it unavailable). */
export interface AuditContext {
  has(ref: ColumnRef): boolean;
}

export interface SalesPaymentAuditSection {
  id: SalesPaymentAuditSectionId;
  title: string;
  /** Columns beyond the base tables; when one is missing the section reports "not available". */
  requires: readonly ColumnRef[];
  /** Later-step columns the section uses when present (e.g. soft-cancelled allocations). */
  optional?: readonly ColumnRef[];
  run(tx: Tx, ctx: AuditContext): Promise<SalesPaymentAuditRow[]>;
}

export interface SalesPaymentAuditSectionResult {
  id: SalesPaymentAuditSectionId;
  title: string;
  /** Missing `table.column` names when the database is too old for the section, else null. */
  unavailable: string[] | null;
  /** The database's message when the section's query failed (an older schema the probe missed), else null. */
  failed: string | null;
  rows: SalesPaymentAuditRow[];
}

export const SALES_PAYMENT_AUDIT_CSV_COLUMNS = ['section', 'cause', 'key', 'document', 'date', 'party', 'amount', 'detail'] as const;

/** Upper bound of the small-remainder section (owner decision #15 default: Rp 10.000). */
export const SMALL_REMAINDER_MAX = 10_000;

export const ALLOCATION_SOFT_CANCEL: ColumnRef = { table: 'payment_allocations', column: 'is_cancelled' };
export const PAYMENT_SOURCE_LINK: ColumnRef = { table: 'payments', column: 'source_payment_id' };
