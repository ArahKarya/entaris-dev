import { Prisma } from '@prisma/client';
import { businessYearMonth } from './businessDate';

/**
 * Generates a sequential document number using advisory locks to prevent
 * race conditions under concurrent requests.
 *
 * Format: {prefix}-YYYYMM-XXXX  e.g. SI-202603-0001
 *
 * Uses MAX(existing number) + 1 within the (prefix, yearMonth) series, not a row
 * count, so deleted or backdated documents cannot cause @unique (P2002) collisions.
 */
export async function generateDocumentNumber(
  tx: Prisma.TransactionClient,
  prefix: 'JV' | 'SI' | 'PI' | 'PAY' | 'SM' | 'PR' | 'OB' | 'SO' | 'QO' | 'INQ' | 'ST' | 'DO' | 'STT' | 'PO' | 'PSN' | 'RN' | 'RB' | 'UJ' | 'PP' | 'DPR' | 'DKB' | 'PRO' | 'ARJ' | 'DEP' | 'FA' | 'DSO',
  date: Date,
  fiscalYearId: string
): Promise<string> {
  const yearMonth = seriesMonth(date);
  await lockSeries(tx, prefix, yearMonth);
  return documentNumber(prefix, yearMonth, (await lastSeriesNumber(tx, prefix, yearMonth)) + 1);
}

type DocumentPrefix = Parameters<typeof generateDocumentNumber>[1];

export interface NumberReservation {
  prefix: DocumentPrefix;
  /** Its business month (WIB) picks the series. */
  date: Date;
  /** How many numbers to take; 0 takes none. */
  count: number;
}

/**
 * Takes several numbers at once, one array per request in input order. The series locks are taken
 * sorted by prefix then month whatever the input order, and each series is scanned once; requests
 * for the same series share it without overlap.
 *
 * For a transaction that posts journals of several months (plan step 10 §2.2). postJournal takes a
 * number and then the account rows, so a second journal would ask for another month's lock while
 * holding the first one's accounts. Order instead: document rows, fiscal year, all numbers here,
 * lockAccounts over all accounts once, then postJournal with entryNumber. When a journal touches a
 * receivable account, call lockArAccounts before this (step 8 §2.2).
 *
 * The numbers are not written anywhere: until the documents that use them exist, a second call for
 * the same series in this transaction returns the same numbers. Reserve all of them in one call.
 */
export async function reserveDocumentNumbers(
  tx: Prisma.TransactionClient,
  requests: readonly NumberReservation[],
): Promise<string[][]> {
  const wanted = requests.map((r) => {
    if (!Number.isInteger(r.count) || r.count < 0) throw new Error(`reserveDocumentNumbers: count "${r.count}" must be a whole number >= 0`);
    const yearMonth = seriesMonth(r.date);
    return { prefix: r.prefix, yearMonth, count: r.count, key: `${r.prefix}-${yearMonth}` };
  });
  const series = [...new Map(wanted.filter((w) => w.count > 0).map((w) => [w.key, w])).values()].sort(
    (a, b) => compareText(a.prefix, b.prefix) || compareText(a.yearMonth, b.yearMonth),
  );
  for (const s of series) await lockSeries(tx, s.prefix, s.yearMonth);
  const last = new Map<string, number>();
  for (const s of series) last.set(s.key, await lastSeriesNumber(tx, s.prefix, s.yearMonth));

  return wanted.map((w) => {
    const from = last.get(w.key) ?? 0;
    last.set(w.key, from + w.count);
    return Array.from({ length: w.count }, (_, i) => documentNumber(w.prefix, w.yearMonth, from + i + 1));
  });
}

/**
 * Takes the lock of one series without taking a number, for a transaction whose journals have fixed
 * numbers but may still need a number of that series later (services/ledger/postingLocks.ts).
 */
export const lockDocumentSeries = (tx: Prisma.TransactionClient, prefix: DocumentPrefix, date: Date): Promise<void> =>
  lockSeries(tx, prefix, seriesMonth(date));

/**
 * The number of a journal named after its document (`base`, e.g. JV-COGS-DO-202612-0001): `base` itself, or
 * `<base>-R2`, `-R3`, ... once a voided journal holds it. The caller holds the lock of the document row.
 */
export async function documentJournalNumber(tx: Prisma.TransactionClient, base: string): Promise<string> {
  const used = await tx.journalEntry.findMany({
    where: { OR: [{ entryNumber: base }, { entryNumber: { startsWith: `${base}-R` } }] },
    select: { entryNumber: true },
  });
  const taken = new Set(used.map((j) => j.entryNumber));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-R${n}`)) n += 1;
  return `${base}-R${n}`;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** YYYYMM of the business day (WIB), independent of the host TZ. */
function seriesMonth(date: Date): string {
  const { year, month } = businessYearMonth(date);
  return `${year}${String(month).padStart(2, '0')}`;
}

const documentNumber = (prefix: DocumentPrefix, yearMonth: string, n: number): string =>
  `${prefix}-${yearMonth}-${String(n).padStart(4, '0')}`;

/** Takes the advisory lock of one (prefix, yearMonth) series, held until the transaction ends. */
async function lockSeries(tx: Prisma.TransactionClient, prefix: DocumentPrefix, yearMonth: string): Promise<void> {
  // Deterministic key per (prefix, yearMonth), FNV-1a-like to avoid collisions between combos.
  const key = `${prefix}-${yearMonth}`;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = (hash * 16777619) >>> 0; // keep as unsigned 32-bit
  }
  const lockKey = hash % 2147483647; // ensure fits in PostgreSQL int4
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey})`;
}

/** Highest number used in the series, 0 when it is empty. Call under lockSeries. */
async function lastSeriesNumber(tx: Prisma.TransactionClient, prefix: DocumentPrefix, yearMonth: string): Promise<number> {
  // Find the highest number already used in this (prefix, yearMonth) series.
  // The series prefix embeds year+month, so no date/fiscalYear filter is needed
  // (and deleted/backdated rows can never cause collisions).
  const seriesPrefix = `${prefix}-${yearMonth}-`;
  const { table, column } = SERIES_SOURCE[prefix];
  const documentMax = await maxNumericSuffix(tx, table, column, seriesPrefix);

  // Most documents name their journal `JV-<documentNumber>` (sales also `JV-COGS-<documentNumber>`),
  // so an orphan journal left by a deleted document would hit P2002 at submit. Continue after those too.
  const journals = SERIES_SOURCE.JV;
  const journalMax = OWN_JOURNAL_NAME.has(prefix)
    ? 0
    : Math.max(
        await maxNumericSuffix(tx, journals.table, journals.column, `JV-${seriesPrefix}`),
        await maxNumericSuffix(tx, journals.table, journals.column, `JV-COGS-${seriesPrefix}`),
      );

  return Math.max(documentMax, journalMax);
}

/** Prefixes whose journals are not named after the document number. */
const OWN_JOURNAL_NAME = new Set<DocumentPrefix>(['JV', 'OB', 'DPR', 'DKB', 'PRO', 'DEP', 'FA', 'DSO']);

const source = (table: string, column: string) => ({
  table: Prisma.raw(`"${table}"`),
  column: Prisma.raw(`"${column}"`),
});

/** Table and column holding each series. Fixed identifiers only: they are spliced into raw SQL. */
const SERIES_SOURCE: Record<DocumentPrefix, { table: Prisma.Sql; column: Prisma.Sql }> = {
  SI: source('sales_invoices', 'invoice_number'),
  PI: source('purchase_invoices', 'invoice_number'),
  PAY: source('payments', 'payment_number'),
  SM: source('stock_movements', 'movement_number'),
  PR: source('production_runs', 'run_number'),
  SO: source('stock_opnames', 'opname_number'),
  QO: source('quotations', 'quotation_number'),
  PRO: source('proforma_invoices', 'proforma_number'),
  INQ: source('inquiries', 'inquiry_number'),
  ST: source('stock_transfers', 'transfer_number'),
  DO: source('delivery_orders', 'do_number'),
  STT: source('goods_receipts', 'stt_number'),
  PO: source('purchase_orders', 'po_number'),
  PSN: source('sales_orders', 'so_number'),
  RN: source('sales_returns', 'return_number'),
  RB: source('purchase_returns', 'return_number'),
  ARJ: source('ar_adjustments', 'adjustment_number'),
  UJ: source('project_guarantees', 'guarantee_number'),
  PP: source('payment_requests', 'number'),
  DPR: source('production_run_drafts', 'draft_number'),
  DKB: source('cash_book_drafts', 'draft_number'),
  DSO: source('stock_opname_drafts', 'draft_number'),
  JV: source('journal_entries', 'entry_number'),
  OB: source('journal_entries', 'entry_number'),
  // DEP: month of the journal date. FA: month the asset is registered. Numbers from before these
  // series (DEP-000123, FA-0009) have no month part, so they never match and stay as they are.
  DEP: source('journal_entries', 'entry_number'),
  FA: source('fixed_assets', 'asset_number'),
};

/**
 * Highest all-digit suffix after `series` in `table.column`, compared as a number: text order
 * puts `-9999` after `-10000`, which made every series stall at 9999. Suffixes that are not all
 * digits (`-REV`, `-CXL`, `-R2`, `-CORR`) are skipped. `table` and `column` must be fixed
 * identifiers built with Prisma.raw, never user input; `series` is sent as a parameter.
 *
 * @returns 0 when the series has no numbered rows yet
 */
export async function maxNumericSuffix(
  tx: Prisma.TransactionClient,
  table: Prisma.Sql,
  column: Prisma.Sql,
  series: string
): Promise<number> {
  const from = series.length + 1;
  // At most 15 digits so the value stays exact as a JS number and the cast cannot overflow.
  const rows = await tx.$queryRaw<Array<{ last: bigint | number | null }>>(Prisma.sql`
    SELECT COALESCE(MAX(substring(${column} FROM ${from}::int)::bigint), 0) AS last
    FROM ${table}
    WHERE starts_with(${column}, ${series}::text)
      AND substring(${column} FROM ${from}::int) ~ '^[0-9]{1,15}$'`);
  return Number(rows[0]?.last ?? 0);
}
