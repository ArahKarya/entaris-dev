// Shared shapes of the read-only audit of old inventory data (scripts/repair/e11-legacy-inventory-audit.ts,
// core in legacyInventoryAudit.ts): one registry of sections, each a read-only query over the caller's
// transaction. Same pattern as the registers audit (registersAuditTypes.ts); its CSV also has the fiscal
// year a finding comes from and whether that year is closed, which decides how it can be corrected.

import type { Prisma } from '@prisma/client';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type Tx = Prisma.TransactionClient;

export const LEGACY_INVENTORY_AUDIT_SECTION_IDS = [
  'opening-stock-dupes',
  'opname-revaluation',
  'sjs-linked-short',
  'do-partial-billed',
  'inventory-components',
] as const;

export type LegacyInventoryAuditSectionId = (typeof LEGACY_INVENTORY_AUDIT_SECTION_IDS)[number];

export interface LegacyInventoryFinding {
  /** Machine-readable reason, kebab-case, stable for the accountant's filters. */
  cause: string;
  /** Id of the record, or the stable name of the group the row counts. */
  key: string;
  /** Number of the document, or the account of an inventory-components row. */
  document: string;
  /** Business day (WIB) of the finding, or null. */
  date: string | null;
  fiscalYear: string | null;
  yearClosed: boolean | null;
  /** Number of the inventory account the value is on. */
  account: string | null;
  item: string | null;
  party: string | null;
  quantity: string | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

const EMPTY: Omit<LegacyInventoryFinding, 'cause' | 'key' | 'document' | 'detail'> = {
  date: null, fiscalYear: null, yearClosed: null, account: null, item: null, party: null, quantity: null, amount: null,
};

/** A finding with the columns that do not apply left empty. */
export const finding = (
  f: Pick<LegacyInventoryFinding, 'cause' | 'key' | 'document' | 'detail'> & Partial<LegacyInventoryFinding>,
): LegacyInventoryFinding => ({ ...EMPTY, ...f });

export interface LegacyInventoryRow extends LegacyInventoryFinding {
  section: LegacyInventoryAuditSectionId;
}

export const LEGACY_INVENTORY_AUDIT_CSV_COLUMNS = [
  'section', 'cause', 'key', 'document', 'date', 'fiscalYear', 'yearClosed', 'account', 'item', 'party', 'quantity', 'amount', 'detail',
] as const;

export interface LegacyInventorySection {
  id: LegacyInventoryAuditSectionId;
  title: string;
  /** Columns the section cannot do without; when one is missing it reports "not available". */
  requires: readonly ColumnRef[];
  run(tx: Tx): Promise<LegacyInventoryFinding[]>;
}

export interface LegacyInventorySectionResult {
  id: LegacyInventoryAuditSectionId;
  title: string;
  /** Missing `table.column` names when the database is too old for the section, else null. */
  unavailable: string[] | null;
  /** The database's message when the section failed, else null. */
  failed: string | null;
  rows: LegacyInventoryRow[];
}

/** The fiscal year a finding comes from. */
export interface OriginYear {
  fiscalYear: string | null;
  yearClosed: boolean | null;
}

/** Finds the fiscal year that holds a day; both null when none does. */
export async function originYears(tx: Tx): Promise<(date: Date | null) => OriginYear> {
  const years = (await tx.fiscalYear.findMany({ orderBy: { startDate: 'desc' } }))
    .map((y) => ({ fiscalYear: y.name, yearClosed: y.isClosed, ...fiscalYearRange(y) }));
  return (date) => {
    const day = date && businessDay(date);
    const year = day ? years.find((y) => y.startDay <= day && day <= y.endDay) : undefined;
    return { fiscalYear: year?.fiscalYear ?? null, yearClosed: year?.yearClosed ?? null };
  };
}
