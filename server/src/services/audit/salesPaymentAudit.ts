// Core of scripts/repair/e8-sales-payment-audit.ts: the read-only sales, payment and deposit audit
// the accountant reviews before step 8 ships the rules that refuse sales, payment and deposit
// documents (plan PR-8.0a, §8 item 2). Nothing is written and nothing is repaired: legacy data is
// corrected by manual journals or the existing repair modes, with the accountant's approval. Sections:
//   delivery-billing    billed notes with unbilled lines, invoice lines differing from their note,
//                       notes made from an invoice released by its cancel, pending lines without item
//   return-credit       return credit above the money received on the invoice
//   sales-accounts      invoice lines and service items not on an active detail REVENUE account
//   sales-totals        negative totals, Sales Order line amounts, totals changed by the shared formula
//   payment-splits      splits on accounts the split rule refuses; payments not on a CASH account
//   allocation-history  cancelled Receive/Pay without allocation rows (deleted by the cancel, or none)
//   overpayment         unallocated remainder per payment; AR credit / AP debit balances per party
//   refund-unsourced    refunds without a source; payments a legacy refund reduced in place
//   deposits            refund/cancel conflicts, application dates, journal-less deposits, refund
//                       journals, over-used deposits, reversed deposit balances
//   small-remainders    open invoices with Rp 0,01 - 10.000 left
//   invoice-status      sales invoice audit (salesInvoiceAudit.ts, not copied) plus purchase invoices
//                       out of range or with a status their outstanding does not derive
//   so-links            note lines on an ambiguous or foreign Sales Order line; Customer differs from SO
// A section reading a column an older database lacks (a production dump at step 5) reports "not
// available" instead of failing; later-step columns (soft-cancelled allocations, source payment,
// purchase returns) only refine a query when present. The column probe is the purchase audit's.
// The probe lists the columns that tell schema generations apart, not every column a query reads,
// so each section also runs under a savepoint: a query that still fails on an older schema reports
// the section "failed" with the database's message, and the sections after it run as usual.

import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { missingColumns } from '../purchasing/purchaseAudit';
import { auditSalesInvoices } from '../salesInvoiceAudit';
import {
  allocationHistorySql, depositsSql, overpaymentSql, paymentSplitsSql, refundUnsourcedSql, smallRemaindersSql,
} from './salesPaymentAuditPaymentSql';
import {
  deliveryBillingSql, purchaseInvoiceStatusSql, returnCreditSql, salesAccountsSql, salesTotalsSql, soLinksSql,
} from './salesPaymentAuditSql';
import {
  ALLOCATION_SOFT_CANCEL, PAYMENT_SOURCE_LINK, SALES_PAYMENT_AUDIT_CSV_COLUMNS, SALES_PAYMENT_AUDIT_SECTION_IDS, SMALL_REMAINDER_MAX,
  type AuditContext, type ColumnRef, type RawAuditRow, type SalesPaymentAuditRow, type SalesPaymentAuditSection,
  type SalesPaymentAuditSectionId, type SalesPaymentAuditSectionResult, type Tx,
} from './salesPaymentAuditTypes';

export type { SalesPaymentAuditRow, SalesPaymentAuditSectionId, SalesPaymentAuditSectionResult } from './salesPaymentAuditTypes';
export { SALES_PAYMENT_AUDIT_SECTION_IDS } from './salesPaymentAuditTypes';

const col = (table: string, column: string): ColumnRef => ({ table, column });
const refName = (r: ColumnRef) => `${r.table}.${r.column}`;

/** Supplier return credits (step 7); checked in deposits when the table is there. */
export const PURCHASE_RETURN_CREDIT = col('purchase_returns', 'vendor_deposit_id');

/** PPh per Sales Order line; without it the shared formula of an order has no PPh (sales-totals). */
const SALES_ORDER_PPH = col('sales_order_items', 'pph_pct');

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

const paymentOpts = (ctx: AuditContext) => ({ softCancel: ctx.has(ALLOCATION_SOFT_CANCEL), sourceLink: ctx.has(PAYMENT_SOURCE_LINK) });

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

const PAYMENT_BASE = [col('payments', 'refunded_amount'), col('payments', 'journal_entry_id'), col('payment_allocations', 'invoice_type')];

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
    (ctx) => [salesTotalsSql({ orderPph: ctx.has(SALES_ORDER_PPH) })], [SALES_ORDER_PPH]),
  querySection('payment-splits', 'Payment splits on accounts the split rule refuses; payments not on a CASH account (decision #11)',
    [...PAYMENT_BASE, col('payment_splits', 'account_id')],
    () => [paymentSplitsSql()]),
  querySection('allocation-history', 'Cancelled Receive/Pay without allocation rows: deleted by the cancel, or never allocated (decision #16)',
    [...PAYMENT_BASE, col('payments', 'cancelled_at')],
    () => [allocationHistorySql()]),
  querySection('overpayment', 'Unallocated remainder per payment; AR credit and AP debit balances per party (decision #12)',
    PAYMENT_BASE, (ctx) => [overpaymentSql(paymentOpts(ctx))], [ALLOCATION_SOFT_CANCEL, PAYMENT_SOURCE_LINK]),
  querySection('refund-unsourced', 'Refunds without a source payment; payments a legacy refund reduced in place (decision #13)',
    PAYMENT_BASE, (ctx) => [refundUnsourcedSql(paymentOpts(ctx))], [ALLOCATION_SOFT_CANCEL, PAYMENT_SOURCE_LINK]),
  querySection('deposits', 'Deposits: refunded/cancelled conflicts, application dates, journal-less deposits, refund journals, reversed balances',
    [...PAYMENT_BASE, col('sales_returns', 'customer_deposit_id'), col('customer_deposit_applications', 'journal_entry_id'),
      col('vendor_deposit_applications', 'journal_entry_id'), col('journal_entries', 'source_type'), col('journal_entries', 'source_key')],
    (ctx) => [depositsSql({ purchaseReturns: ctx.has(PURCHASE_RETURN_CREDIT), sourceLink: ctx.has(PAYMENT_SOURCE_LINK) })], [PURCHASE_RETURN_CREDIT, PAYMENT_SOURCE_LINK]),
  querySection('small-remainders', `Open invoices with 0.01 - ${SMALL_REMAINDER_MAX} outstanding (decision #15)`,
    [col('sales_invoices', 'outstanding'), col('purchase_invoices', 'outstanding')],
    () => [smallRemaindersSql(SMALL_REMAINDER_MAX)]),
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
      ? { id: s.id, title: s.title, unavailable: lacking, failed: null, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, ...(await runGuarded(tx, s, ctx)) });
  }
  return results;
}

/** Runs one section under a savepoint, so an error it hits leaves the snapshot usable for the next one. */
async function runGuarded(
  tx: Tx, s: SalesPaymentAuditSection, ctx: AuditContext,
): Promise<Pick<SalesPaymentAuditSectionResult, 'failed' | 'rows'>> {
  await tx.$executeRaw`SAVEPOINT sales_payment_audit_section`;
  try {
    const rows = await s.run(tx, ctx);
    await tx.$executeRaw`RELEASE SAVEPOINT sales_payment_audit_section`;
    return { failed: null, rows };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sales_payment_audit_section`;
    return { failed: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim(), rows: [] };
  }
}

const statusRow = (id: SalesPaymentAuditSectionId, cause: string, detail: string): SalesPaymentAuditRow =>
  ({ section: id, cause, key: '', document: '', date: null, party: null, amount: null, detail });

/** One CSV for the accountant; a section that is not available or failed gets one row saying so. */
export function salesPaymentAuditCsv(results: readonly SalesPaymentAuditSectionResult[]): string {
  const lines = results.flatMap((s) => {
    const rows: SalesPaymentAuditRow[] = s.unavailable
      ? [statusRow(s.id, 'not-available', `missing columns: ${s.unavailable.join(', ')}`)]
      : s.failed !== null ? [statusRow(s.id, 'failed', s.failed)] : s.rows;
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
