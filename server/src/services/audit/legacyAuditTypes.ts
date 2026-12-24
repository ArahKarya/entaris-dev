// Shared shapes of the read-only audit of old ledger data (scripts/repair/e11-legacy-audit.ts, core in
// legacyAudit.ts): one registry of sections, each a read-only query over the caller's transaction.
// Same pattern as the registers audit (registersAuditTypes.ts); its CSV also has the fiscal year of a
// finding and a count, so two runs can be compared line by line (section, cause, key).

import type { Prisma } from '@prisma/client';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';
import type { ClosedYearSnapshot } from './legacyClosedYears';

export type Tx = Prisma.TransactionClient;

export const LEGACY_AUDIT_SECTION_IDS = [
  'closed-year-snapshot',
  'closed-year-changes',
  'readiness',
  'class-forecast',
  'cogs-queue',
  'sales-totals',
] as const;

export type LegacyAuditSectionId = (typeof LEGACY_AUDIT_SECTION_IDS)[number];

export interface LegacyFinding {
  /** Machine-readable reason, kebab-case, stable for filters and for comparing two runs. */
  cause: string;
  /** Id of the record, or the stable name of the group the row counts. */
  key: string;
  /** Number of the journal, document or account. */
  document: string;
  /** Business day (WIB) of the finding, or null. */
  date: string | null;
  fiscalYear: string | null;
  /** The party, item or user the finding is about, or null. */
  who: string | null;
  /** How many records the row stands for, or null for one record. */
  count: number | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

const EMPTY: Omit<LegacyFinding, 'cause'> = {
  key: '', document: '', date: null, fiscalYear: null, who: null, count: null, amount: null, detail: '',
};

/** A finding with the columns that do not apply left empty. */
export const finding = (cause: string, rest: Partial<Omit<LegacyFinding, 'cause'>>): LegacyFinding => ({ ...EMPTY, ...rest, cause });

export interface LegacyAuditRow extends LegacyFinding {
  section: LegacyAuditSectionId;
}

export const LEGACY_AUDIT_CSV_COLUMNS = [
  'section', 'cause', 'key', 'document', 'date', 'fiscalYear', 'who', 'count', 'amount', 'detail',
] as const;

export interface LegacyAuditContext {
  /** Business day of the run (YYYY-MM-DD). */
  today: string;
  /** The closed years as the ledger holds them now and at their close; computed once per run. */
  snapshot(): Promise<ClosedYearSnapshot>;
}

export interface LegacyAuditSection {
  id: LegacyAuditSectionId;
  title: string;
  /** Columns the section cannot do without; when one is missing it reports "not available". */
  requires: readonly ColumnRef[];
  run(tx: Tx, ctx: LegacyAuditContext): Promise<LegacyFinding[]>;
}

export interface LegacyAuditSectionResult {
  id: LegacyAuditSectionId;
  title: string;
  unavailable: string[] | null;
  failed: string | null;
  rows: LegacyAuditRow[];
}

/** Runs `fn` under a savepoint: a query it breaks on leaves the transaction usable, and its message is returned. */
export async function guarded<T>(tx: Tx, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  await tx.$executeRaw`SAVEPOINT legacy_audit`;
  try {
    const value = await fn();
    await tx.$executeRaw`RELEASE SAVEPOINT legacy_audit`;
    return { ok: true, value };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT legacy_audit`;
    return { ok: false, message: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim() };
  }
}

/** A fiscal year with its first and last business day and the instants that cover them. */
export interface AuditYear {
  id: string;
  name: string;
  isClosed: boolean;
  closedAt: Date | null;
  startDay: string;
  endDay: string;
  gte: Date;
  lt: Date;
}

/** Every fiscal year, latest first: when two touch one day, the later one holds it (as in periodGuard). */
export async function loadAuditYears(tx: Tx): Promise<AuditYear[]> {
  const years = await tx.fiscalYear.findMany({
    select: { id: true, name: true, isClosed: true, closedAt: true, startDate: true, endDate: true }, orderBy: { startDate: 'desc' },
  });
  return years.map(({ id, name, isClosed, closedAt, ...bounds }) => ({ id, name, isClosed, closedAt, ...fiscalYearRange(bounds) }));
}

/** The fiscal year holding the business day of `date`, or null. */
export function yearOn(years: readonly AuditYear[], date: Date): AuditYear | null {
  const day = businessDay(date);
  return years.find((y) => y.startDay <= day && day <= y.endDay) ?? null;
}
