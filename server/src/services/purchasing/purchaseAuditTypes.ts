// Shared shapes of the read-only purchase audit (scripts/repair/e5-purchase-audit.ts, core in
// purchaseAudit.ts): one registry of sections, each a read-only query over the caller's
// transaction that returns rows for the one CSV the accountant receives.

import type { Prisma } from '@prisma/client';

export type Tx = Prisma.TransactionClient;

export const PURCHASE_AUDIT_SECTION_IDS = [
  'po-over-received',
  'stt-po-mismatch',
  'pi-stt-mismatch',
  'pi-service-lines',
  'stt-billing',
  'legacy-revisions',
  'approval-queue',
  'return-like',
  'po-discount',
  'input-vat',
] as const;

export type PurchaseAuditSectionId = (typeof PURCHASE_AUDIT_SECTION_IDS)[number];

/** A column a section reads that an older database (a production dump) may not have yet. */
export interface ColumnRef {
  table: string;
  column: string;
}

export interface PurchaseAuditRow {
  section: PurchaseAuditSectionId;
  /** Machine-readable reason, kebab-case, stable for the accountant's filters. */
  cause: string;
  /** Id of the record the finding is about (line, document, request or Supplier). */
  key: string;
  /** Number of the document the row belongs to (PO, STT, PI, JV, SM) or the approval request id. */
  document: string;
  /** Business day (WIB) of that document, or null. */
  date: string | null;
  supplier: string | null;
  item: string | null;
  /** Quantity the finding is about, as stored, or null. */
  quantity: string | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

/** What a section query returns: a row without its section, with the document date as stored. */
export type RawAuditRow = Omit<PurchaseAuditRow, 'section' | 'date'> & { date: Date | null };

export interface PurchaseAuditSection {
  id: PurchaseAuditSectionId;
  title: string;
  /** Columns beyond the base purchase tables; when one is missing the section reports "not available". */
  requires: readonly ColumnRef[];
  run(tx: Tx): Promise<PurchaseAuditRow[]>;
}

export interface PurchaseAuditSectionResult {
  id: PurchaseAuditSectionId;
  title: string;
  /** Missing `table.column` names when the database is too old for the section, else null. */
  unavailable: string[] | null;
  rows: PurchaseAuditRow[];
}

export const PURCHASE_AUDIT_CSV_COLUMNS = ['section', 'cause', 'key', 'document', 'date', 'supplier', 'item', 'quantity', 'amount', 'detail'] as const;
