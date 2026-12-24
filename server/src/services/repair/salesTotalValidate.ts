// VALIDATE of the CHECK constraints on sales document totals (E4-R12, plan step 11 PR-11.S5, question
// #12). Migration 20261202000000_sales_doc_total_check added them NOT VALID, so the documents stored
// before it were never checked. A script and not a migration: a table that still has a negative
// document would stop the application from starting.
//
//   CHECK-<table>     repair  `not-validated`       no active negative document: VALIDATE CONSTRAINT
//                     review  `negative-documents`  its documents follow as DOC- rows
//                     review  `constraint-missing`  the constraint was dropped
//   DOC-<table>-<id>  review  `negative-total`      cancelled from its menu; when the menu refuses, the total of a
//                             Quotation, Sales Order or proforma is corrected by the accountant, that of an Invoice never
//                     closed-year | period-locked | no-fiscal-year  `negative-total`, an Invoice only: it, a journal its
//                             cancel voids or a ledger row of one is in that period. Its table stays NOT VALID.
//
// An Invoice is journaled. A new total by SQL would leave the journal as it was, and the table would
// then validate while receivables and the ledger disagree.
//
// Quotations, Sales Orders and proformas have no journal and take only their number from the fiscal
// year (ignoreLock in utils/periodGuard.ts); their menu cancels them in a closed or locked period too.
//
// A validated table has no row. The apply changes no row of any table but audit_trail: no journal, no
// document, no stock. So no fiscal year, party or register can be touched, and there is nothing to undo;
// running the constraint SQL of MIGRATION.md again makes the constraints NOT VALID once more.

import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { journalFamilyWhere } from '../../utils/journalFamily';
import { negativeTotalSql } from '../audit/salesPaymentAuditSql';
import type { RawAuditRow } from '../audit/salesPaymentAuditTypes';
import { findCheckConstraints, type CheckConstraint } from '../checkConstraints';
import { SALES_DOC_TOTAL_CONSTRAINTS, type SalesDocTable } from '../salesDocTotals';
import { recordRepairItem } from './repairAudit';
import type { RepairStep } from './repairBatch';
import { periodStatusNoLock, rowFingerprint, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';

export const SALES_TOTAL_SCRIPT = 'e11-sales-total-validate';

const DOCUMENT_WAY_OUT = 'cancel it from its menu; when the menu refuses, the accountant corrects its total (MIGRATION.md, Constraint total dokumen penjualan)';
const INVOICE_WAY_OUT = 'cancel it from its menu, after its returns, payments, deposit allocations and receivable adjustments; when a menu refuses, do not change its total by SQL, because its journal would not follow: the table stays NOT VALID until the accountant decides on a correction that moves the Invoice and its journal together';
const PERIOD_WAY_OUT: Record<NonNullable<PeriodStatus['cls']>, string> = {
  'closed-year': 'the Invoice, one of its journals or a ledger row of them is in a closed fiscal year, where nothing is changed; the table stays NOT VALID until the accountant decides about this Invoice',
  'period-locked': 'the Invoice or one of its journals is on or before the period lock date; the accountant decides whether the period lock date moves back; after that make a new dry run, until then the table stays NOT VALID',
  'no-fiscal-year': 'no fiscal year covers its date or that of one of its journals; add it first, then make a new dry run',
};
const TABLE_WAY_OUT = 'settle the documents listed as DOC rows, each by its own way_out, then make a new dry run';
const MISSING_WAY_OUT = 'run the constraint SQL again (MIGRATION.md, Constraint total dokumen penjualan), then make a new dry run';

interface NegativeDocument extends RawAuditRow {
  date: Date;
  amount: string;
  fiscalYearId: string;
  fiscalYear: string;
  yearClosed: boolean;
}

const quoted = (name: string): Prisma.Sql => Prisma.raw(`"${name}"`);
const keyOf = (table: string): string => `CHECK-${table}`;

const negativeDocuments = (tx: Tx, table: SalesDocTable): Promise<NegativeDocument[]> => tx.$queryRaw<NegativeDocument[]>`
  SELECT n.*, fy.id AS "fiscalYearId", fy.name AS "fiscalYear", fy.is_closed AS "yearClosed"
    FROM (${negativeTotalSql(table)}) n
    JOIN ${quoted(table)} d ON d.id = n.key
    JOIN fiscal_years fy ON fy.id = d.fiscal_year_id
   ORDER BY n."date", n.document`;

function planRow(row: Pick<RepairPlanRow, 'key' | 'cls' | 'action' | 'cause' | 'detail'> & Partial<RepairPlanRow>, facts: unknown): RepairPlanRow {
  return {
    fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, amount: null, ...row,
    fingerprint: rowFingerprint(row.cls, row.action, facts),
  };
}

function tableRow(table: SalesDocTable, name: string, found: CheckConstraint | undefined, negative: number | null): RepairPlanRow {
  const [cls, cause, wayOut]: [RepairClass, string, string | null] = !found ? ['review', 'constraint-missing', MISSING_WAY_OUT]
    : negative ? ['review', 'negative-documents', TABLE_WAY_OUT] : ['repair', 'not-validated', null];
  return planRow({
    key: keyOf(table), cls, action: 'validate', cause,
    detail: { table, constraint: name, convalidated: found ? 'no' : null, negative_documents: negative, way_out: wayOut },
  }, { name, definition: found?.definition ?? null, negative });
}

/**
 * The active journals the menu cancel of an Invoice voids (cancelSalesInvoiceInTx): its own, its COGS
 * journal, the satellites of both, and the COGS settlements that belong to no other Invoice.
 */
function journalsOfInvoice(tx: Tx, { key, document }: NegativeDocument) {
  return tx.journalEntry.findMany({
    where: {
      status: { not: 'Cancelled' },
      OR: [
        journalFamilyWhere(`JV-${document}`), journalFamilyWhere(`JV-COGS-${document}`),
        { cogsBackfillSettlements: { some: { queue: { salesInvoiceId: key, status: { not: 'Cancelled' } } }, every: { queue: { salesInvoiceId: key } } } },
      ],
    },
    select: { id: true, entryNumber: true, date: true, fiscalYearId: true }, orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
}

/** Period of an Invoice with its journals and their active ledger rows (plan §2.4), and those journals for the report. */
async function invoicePeriod(tx: Tx, d: NegativeDocument): Promise<{ period: PeriodStatus; journals: string | null }> {
  const journals = await journalsOfInvoice(tx, d);
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceId: { in: journals.map((j) => j.id) }, isCancelled: false }, select: { date: true, fiscalYearId: true },
  });
  const period = await periodStatusNoLock(tx, [d, ...journals, ...ledger].map(({ date, fiscalYearId }) => ({ date, fiscalYearId })));
  return { period, journals: journals.map((j) => `${j.entryNumber} (${businessDayOf(j.date)})`).join(' ') || null };
}

async function documentRow(tx: Tx, table: SalesDocTable, d: NegativeDocument): Promise<RepairPlanRow> {
  const { period, journals } = table === 'sales_invoices' ? await invoicePeriod(tx, d) : { period: null, journals: null };
  const blocked = period?.cls ?? null;
  return planRow({
    key: `DOC-${table}-${d.key}`, cls: blocked ?? 'review', action: blocked ? 'leave' : 'cancel-document', cause: d.cause,
    fiscalYear: d.fiscalYear, yearClosed: period?.yearClosed ?? d.yearClosed, amount: new Prisma.Decimal(d.amount),
    detail: {
      document: d.document, date: businessDayOf(d.date), party: d.party, table, finding: d.detail, journals,
      way_out: blocked ? PERIOD_WAY_OUT[blocked] : period ? INVOICE_WAY_OUT : DOCUMENT_WAY_OUT,
    },
  }, { amount: d.amount });
}

async function rowsOf(tx: Tx, table: SalesDocTable, name: string, found: CheckConstraint | undefined): Promise<RepairPlanRow[]> {
  if (found?.validated) return [];
  if (!found) return [tableRow(table, name, undefined, null)];
  const documents = await negativeDocuments(tx, table);
  const rows = [tableRow(table, name, found, documents.length)];
  for (const d of documents) rows.push(await documentRow(tx, table, d));
  return rows;
}

/** One row per table that is not validated, then one per active negative document in it. */
export async function planSalesTotalValidate(tx: Tx): Promise<RepairPlanRow[]> {
  const present = await findCheckConstraints(tx, SALES_DOC_TOTAL_CONSTRAINTS.map((c) => c.table));
  const rows: RepairPlanRow[] = [];
  for (const { table, name } of SALES_DOC_TOTAL_CONSTRAINTS) {
    rows.push(...await rowsOf(tx, table, name, present.find((c) => c.table === table && c.name === name)));
  }
  return rows;
}

/** Table and constraint of a CHECK- row, from the constants its plan was built with. */
const targetOf = ({ detail }: RepairPlanRow) => ({ table: String(detail.table), name: String(detail.constraint) });

export const salesTotalValidateStep: RepairStep = {
  ledger: false,
  ownTransaction: true,
  // The lock VALIDATE takes itself: other schema changes and autovacuum wait, reading and posting go on.
  // No new negative document can come in behind the count, because NOT VALID already refuses it.
  lock: async (tx, items) => {
    for (const { row } of items) await tx.$executeRaw`LOCK TABLE ${quoted(targetOf(row).table)} IN SHARE UPDATE EXCLUSIVE MODE`;
  },
  current: async (tx) => new Map((await planSalesTotalValidate(tx)).map((r) => [r.key, r.fingerprint])),
  apply: async (tx, { row }, ctx) => {
    const { table, name } = targetOf(row);
    await tx.$executeRaw`ALTER TABLE ${quoted(table)} VALIDATE CONSTRAINT ${quoted(name)}`;
    await recordRepairItem(tx, ctx, {
      action: row.action, entityType: 'DatabaseConstraint', entityId: name, before: { table, validated: false }, after: { table, validated: true }, undo: null,
    });
  },
};
