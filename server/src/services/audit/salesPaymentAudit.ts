// Core of scripts/repair/e8-sales-payment-audit.ts: the read-only sales, payment and deposit audit
// the accountant reviews before step 8 ships the rules that refuse sales, payment and deposit
// documents (plan PR-8.0a, §8 item 2). This part (8.0a1) holds the sales sections; the payment and
// deposit sections follow in 8.0a2. Nothing is written and nothing is repaired: legacy data is
// corrected by manual journals or the existing repair modes, with the accountant's approval. Sections:
//   delivery-billing    billed notes with unbilled lines, invoice lines differing from their note,
//                       notes made from an invoice released by its cancel, pending lines without item
//   return-credit       return credit above the money received on the invoice
//   sales-accounts      invoice lines and service items not on an active detail REVENUE account
//   sales-totals        negative totals, Sales Order line amounts, totals changed by the shared formula
//   invoice-status      sales invoice audit (salesInvoiceAudit.ts, not copied) plus purchase invoices
//                       out of range or with a status their outstanding does not derive
//   so-links            note lines on an ambiguous or foreign Sales Order line; Customer differs from SO
// A section reading a column an older database lacks (a production dump at step 5) reports "not
// available" instead of failing; a later-step column (soft-cancelled allocations) only refines a
// query when present. The column probe is the purchase audit's.

import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { missingColumns } from '../purchasing/purchaseAudit';
import { auditSalesInvoices } from '../salesInvoiceAudit';
import {
  deliveryBillingSql, purchaseInvoiceStatusSql, returnCreditSql, salesAccountsSql, salesTotalsSql, soLinksSql,
} from './salesPaymentAuditSql';
import {
  ALLOCATION_SOFT_CANCEL, SALES_PAYMENT_AUDIT_CSV_COLUMNS, SALES_PAYMENT_AUDIT_SECTION_IDS,
  type AuditContext, type ColumnRef, type RawAuditRow, type SalesPaymentAuditRow, type SalesPaymentAuditSection,
  type SalesPaymentAuditSectionId, type SalesPaymentAuditSectionResult, type Tx,
} from './salesPaymentAuditTypes';

export type { SalesPaymentAuditRow, SalesPaymentAuditSectionId, SalesPaymentAuditSectionResult } from './salesPaymentAuditTypes';
export { SALES_PAYMENT_AUDIT_SECTION_IDS } from './salesPaymentAuditTypes';

const col = (table: string, column: string): ColumnRef => ({ table, column });
const refName = (r: ColumnRef) => `${r.table}.${r.column}`;

/** Runs the queries in order and tags their rows with the section. */
async function rowsOf(tx: Tx, section: SalesPaymentAuditSectionId, queries: readonly Prisma.Sql[]): Promise<SalesPaymentAuditRow[]> {
  const out: SalesPaymentAuditRow[] = [];
  for (const q of queries) {
    const rows = await tx.$queryRaw<RawAuditRow[]>(q);
    for (const r of rows) out.push({ ...r, section, date: r.date ? businessDayOf(r.date) : null });
  }
  return out;
}

const querySection = (
  id: SalesPaymentAuditSectionId, title: string, requires: readonly ColumnRef[], queries: (ctx: AuditContext) => Prisma.Sql[],
  optional: readonly ColumnRef[] = [],
): SalesPaymentAuditSection => ({ id, title, requires, optional, run: (tx, ctx) => rowsOf(tx, id, queries(ctx)) });

/** invoice-status: the sales invoice audit's rows (status, outstanding, cancelled with returns or settlements), then the purchase side. */
async function runInvoiceStatus(tx: Tx): Promise<SalesPaymentAuditRow[]> {
  const sales = (await auditSalesInvoices(tx)).map((r): SalesPaymentAuditRow => ({
    section: 'invoice-status',
    cause: r.section,
    key: r.invoiceId,
    document: r.invoiceNumber,
    date: businessDayOf(r.date),
    party: r.customer,
    amount: r.outstanding,
    detail: `status ${r.status}, grand total ${r.grandTotal}, outstanding ${r.outstanding}; ${r.section === 'status-mismatch' ? 'derived' : 'expected'} ${r.expected}`,
  }));
  return [...sales, ...(await rowsOf(tx, 'invoice-status', [purchaseInvoiceStatusSql()]))];
}

export const SALES_PAYMENT_AUDIT_SECTIONS: readonly SalesPaymentAuditSection[] = [
  querySection('delivery-billing', 'Surat Jalan billing: unbilled lines, lines differing from the invoice, released from-invoice notes, pending lines without item',
    [col('delivery_order_items', 'stock_movement_id'), col('sales_invoice_items', 'delivery_order_item_id'), col('stock_movements', 'reference_type')],
    () => [deliveryBillingSql()]),
  querySection('return-credit', 'Return credit above the money received on the invoice',
    [col('sales_returns', 'credit_created_amount'), col('sales_returns', 'customer_deposit_id'), col('customer_deposit_applications', 'is_cancelled')],
    (ctx) => [returnCreditSql({ softCancel: ctx.has(ALLOCATION_SOFT_CANCEL) })], [ALLOCATION_SOFT_CANCEL]),
  querySection('sales-accounts', 'Invoice lines and service items not on an active detail REVENUE account',
    [col('sales_invoice_items', 'account_id'), col('service_items', 'account_id')],
    () => [salesAccountsSql()]),
  querySection('sales-totals', 'Negative totals, Sales Order line amounts, totals changed by the shared formula (decision #32)',
    [col('sales_orders', 'grand_total'), col('quotation_items', 'pph_pct'), col('proforma_invoice_items', 'pph_pct'), col('proforma_invoices', 'grand_total')],
    () => [salesTotalsSql()]),
  {
    id: 'invoice-status',
    title: 'Invoice status and outstanding (sales invoice audit) and purchase invoices outside 0..grand total',
    requires: [col('sales_returns', 'ar_reduced_amount'), col('customer_deposit_applications', 'is_cancelled'), col('purchase_invoices', 'outstanding')],
    run: runInvoiceStatus,
  },
  querySection('so-links', 'Note lines on an ambiguous or foreign Sales Order line; note Customer differs from the Sales Order',
    [col('delivery_order_items', 'sales_order_item_id'), col('delivery_orders', 'sales_order_id')],
    () => [soLinksSql()]),
];

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction. */
export async function runSalesPaymentAudit(
  tx: Tx, opts: { only?: readonly SalesPaymentAuditSectionId[] } = {},
): Promise<SalesPaymentAuditSectionResult[]> {
  const only = opts.only ?? [];
  const chosen = only.length === 0 ? SALES_PAYMENT_AUDIT_SECTIONS : SALES_PAYMENT_AUDIT_SECTIONS.filter((s) => only.includes(s.id));
  const refs = chosen.flatMap((s) => [...s.requires, ...(s.optional ?? [])]);
  const missing = new Set(await missingColumns(tx, [...new Map(refs.map((r) => [refName(r), r])).values()]));
  const ctx: AuditContext = { has: (ref) => !missing.has(refName(ref)) };
  const results: SalesPaymentAuditSectionResult[] = [];
  for (const s of chosen) {
    const lacking = s.requires.map(refName).filter((n) => missing.has(n));
    results.push(lacking.length > 0
      ? { id: s.id, title: s.title, unavailable: lacking, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, rows: await s.run(tx, ctx) });
  }
  return results;
}

/** One CSV for the accountant; a section that is not available gets one 'not-available' row. */
export function salesPaymentAuditCsv(results: readonly SalesPaymentAuditSectionResult[]): string {
  const lines = results.flatMap((s) => {
    const rows: SalesPaymentAuditRow[] = s.unavailable
      ? [{ section: s.id, cause: 'not-available', key: '', document: '', date: null, party: null, amount: null,
        detail: `missing columns: ${s.unavailable.join(', ')}` }]
      : s.rows;
    return rows.map((r) => SALES_PAYMENT_AUDIT_CSV_COLUMNS.map((c) => csvCell(r[c])).join(','));
  });
  return `${[SALES_PAYMENT_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface SalesPaymentAuditCliOptions {
  out: string | null;
  sections: SalesPaymentAuditSectionId[];
}

const isSectionId = (v: string): v is SalesPaymentAuditSectionId => (SALES_PAYMENT_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parseSalesPaymentAuditArgs(argv: readonly string[]): SalesPaymentAuditCliOptions {
  const opts: SalesPaymentAuditCliOptions = { out: null, sections: [] };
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
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${SALES_PAYMENT_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
