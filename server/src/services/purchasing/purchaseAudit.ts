// Core of scripts/repair/e5-purchase-audit.ts: the read-only purchase audit the accountant reviews
// before step 7 ships the rules that refuse purchase documents (plan PR-7.0). Nothing is written
// and nothing is repaired (owner decision #21: legacy data is corrected by manual journals). Sections:
//   po-over-received   PO lines received above the ordered qty; qty_received counters that differ
//                      from the active STT lines
//   stt-po-mismatch    STT lines whose item or unit differs from their PO line, STT lines on a PO
//                      line without an item, open PO lines without an item
//   pi-stt-mismatch    active invoice lines whose item / warehouse differs from the STT line or whose
//                      qty exceeds it; PO lines billed above the order; net price above PO + tolerance
//   pi-service-lines   active invoice lines without item and STT posted to an inventory account
//   stt-billing        STTs that become Partial; STT lines billed twice; accrual ledger vs STTs per Supplier
//   legacy-revisions   price revision journals without a source key; revisions active on a cancelled invoice
//   approval-queue     queued invoices that fail the coming hard rules; every queued price revision
//   return-like        manual stock-outs and manual "retur" journals to a Supplier
//   po-discount        open discounted PO lines
//   input-vat          Invoices and returns whose credited VAT differs from their journals on PPN Masukan
// A section reading a column an older database lacks (a production dump before step 6) reports
// "not available" with the missing columns instead of failing the run.

import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { MATCH_PRICE_TOLERANCE_PCT } from '../threeWayMatch';
import { runApprovalQueue } from './purchaseAuditQueue';
import { findPurchaseVatDiffs } from './purchaseVatLedger';
import {
  legacyRevisionsSql, piServiceLinesSql, piSttMismatchSql, poDiscountSql, poOverReceivedSql, returnLikeSql, sttBillingSql, sttPoMismatchSql,
} from './purchaseAuditSql';
import {
  PURCHASE_AUDIT_CSV_COLUMNS, PURCHASE_AUDIT_SECTION_IDS,
  type ColumnRef, type PurchaseAuditRow, type PurchaseAuditSection, type PurchaseAuditSectionId, type PurchaseAuditSectionResult, type RawAuditRow, type Tx,
} from './purchaseAuditTypes';

export type { PurchaseAuditRow, PurchaseAuditSectionId, PurchaseAuditSectionResult } from './purchaseAuditTypes';
export { PURCHASE_AUDIT_SECTION_IDS } from './purchaseAuditTypes';

const col = (table: string, column: string): ColumnRef => ({ table, column });

/** Runs the queries in order and tags their rows with the section. */
async function rowsOf(tx: Tx, section: PurchaseAuditSectionId, queries: readonly Prisma.Sql[]): Promise<PurchaseAuditRow[]> {
  const out: PurchaseAuditRow[] = [];
  for (const q of queries) {
    const rows = await tx.$queryRaw<RawAuditRow[]>(q);
    for (const r of rows) out.push({ ...r, section, date: r.date ? businessDayOf(r.date) : null });
  }
  return out;
}

async function runInputVat(tx: Tx): Promise<PurchaseAuditRow[]> {
  return (await findPurchaseVatDiffs(tx)).map((d) => ({
    section: 'input-vat', cause: d.kind === 'PurchaseInvoice' ? 'invoice-vat-differs' : 'return-vat-differs', key: d.id, document: d.document,
    date: businessDayOf(d.date), supplier: d.supplier, item: null, quantity: null, amount: d.posted.minus(d.credited).toFixed(2),
    detail: `credited on the lines ${d.credited.toFixed(2)}, journals on PPN Masukan ${d.posted.toFixed(2)}`,
  }));
}

const querySection = (
  id: PurchaseAuditSectionId, title: string, requires: readonly ColumnRef[], queries: () => Prisma.Sql[],
): PurchaseAuditSection => ({ id, title, requires, run: (tx) => rowsOf(tx, id, queries()) });

export const PURCHASE_AUDIT_SECTIONS: readonly PurchaseAuditSection[] = [
  querySection('po-over-received', 'PO lines received above the order, and qty_received counter drift',
    [col('purchase_order_items', 'qty_received'), col('goods_receipt_items', 'purchase_order_item_id'), col('purchase_orders', 'closed_at')],
    () => [poOverReceivedSql()]),
  querySection('stt-po-mismatch', 'STT lines whose item or unit differs from the PO line; PO lines without an item',
    [col('goods_receipt_items', 'purchase_order_item_id'), col('purchase_orders', 'closed_at')],
    () => [sttPoMismatchSql()]),
  querySection('pi-stt-mismatch', 'Invoice lines that differ from their STT line or PO line',
    [col('purchase_invoice_items', 'goods_receipt_item_id'), col('purchase_invoice_items', 'timbangan_diterima'), col('goods_receipt_items', 'purchase_order_item_id')],
    () => [piSttMismatchSql(MATCH_PRICE_TOLERANCE_PCT)]),
  querySection('pi-service-lines', 'Invoice lines without item and STT posted to an inventory account',
    [col('purchase_invoice_items', 'goods_receipt_item_id'), col('purchase_invoice_items', 'item_type'), col('purchase_invoices', 'is_dummy')],
    () => [piServiceLinesSql()]),
  querySection('stt-billing', 'STT billing: future Partial STTs, lines billed twice, accrual ledger vs STTs per Supplier',
    [col('purchase_invoice_items', 'goods_receipt_item_id'), col('goods_receipt_items', 'locked_unit_cost'), col('goods_receipts', 'is_customer_owned')],
    sttBillingSql),
  querySection('legacy-revisions', 'Price revision journals without a source key; revisions active on a cancelled invoice',
    [col('journal_entries', 'source_key')],
    () => [legacyRevisionsSql()]),
  {
    id: 'approval-queue',
    title: 'Queued purchase invoices failing the coming hard rules; queued price revisions',
    requires: [col('approval_requests', 'payload'), col('purchase_invoice_items', 'goods_receipt_item_id')],
    run: runApprovalQueue,
  },
  querySection('return-like', 'Manual stock-outs and manual "retur" journals to a Supplier',
    [col('journal_entries', 'source_type'), col('stock_movements', 'offset_account_id')],
    returnLikeSql),
  querySection('po-discount', 'Open PO lines with a discount',
    [col('purchase_orders', 'closed_at'), col('purchase_orders', 'approval_status')],
    () => [poDiscountSql()]),
  {
    id: 'input-vat',
    title: 'Credited VAT of invoices and returns vs PPN Masukan in the ledger',
    requires: [col('purchase_invoice_items', 'vat_credited'), col('purchase_returns', 'vat_credited')],
    run: runInputVat,
  },
];

/** `table.column` names of `refs` the current schema lacks. */
export async function missingColumns(tx: Tx, refs: readonly ColumnRef[]): Promise<string[]> {
  if (refs.length === 0) return [];
  const pairs = refs.map((r) => Prisma.sql`(${r.table}::text, ${r.column}::text)`);
  const found = await tx.$queryRaw<{ name: string }[]>`
    SELECT table_name::text || '.' || column_name::text AS name FROM information_schema.columns
     WHERE table_schema = current_schema() AND (table_name::text, column_name::text) IN (${Prisma.join(pairs)})`;
  const present = new Set(found.map((f) => f.name));
  return refs.map((r) => `${r.table}.${r.column}`).filter((n) => !present.has(n));
}

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction. */
export async function runPurchaseAudit(tx: Tx, opts: { only?: readonly PurchaseAuditSectionId[] } = {}): Promise<PurchaseAuditSectionResult[]> {
  const only = opts.only ?? [];
  const chosen = only.length === 0 ? PURCHASE_AUDIT_SECTIONS : PURCHASE_AUDIT_SECTIONS.filter((s) => only.includes(s.id));
  const missing = await missingColumns(tx, [...new Map(chosen.flatMap((s) => s.requires).map((r) => [`${r.table}.${r.column}`, r])).values()]);
  const results: PurchaseAuditSectionResult[] = [];
  for (const s of chosen) {
    const lacking = s.requires.map((r) => `${r.table}.${r.column}`).filter((n) => missing.includes(n));
    results.push(lacking.length > 0
      ? { id: s.id, title: s.title, unavailable: lacking, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, rows: await s.run(tx) });
  }
  return results;
}

/** One CSV for the accountant; a section that is not available gets one 'not-available' row. */
export function purchaseAuditCsv(results: readonly PurchaseAuditSectionResult[]): string {
  const lines = results.flatMap((s) => {
    const rows: PurchaseAuditRow[] = s.unavailable
      ? [{ section: s.id, cause: 'not-available', key: '', document: '', date: null, supplier: null, item: null, quantity: null, amount: null,
        detail: `missing columns: ${s.unavailable.join(', ')}` }]
      : s.rows;
    return rows.map((r) => PURCHASE_AUDIT_CSV_COLUMNS.map((c) => csvCell(r[c])).join(','));
  });
  return `${[PURCHASE_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface PurchaseAuditCliOptions {
  out: string | null;
  sections: PurchaseAuditSectionId[];
}

const isSectionId = (v: string): v is PurchaseAuditSectionId => (PURCHASE_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parsePurchaseAuditArgs(argv: readonly string[]): PurchaseAuditCliOptions {
  const opts: PurchaseAuditCliOptions = { out: null, sections: [] };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = value(i++, a);
    else if (a === '--section') {
      const id = value(i++, a);
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${PURCHASE_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
