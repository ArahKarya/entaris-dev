// The document a journal was posted for (plan step 11, PR-11.L0): kind, id, number, status, and
// whether its ledger rows were written without a party. Read-only, for the repair scripts: the void
// of stale ledger rows asks whether the document is still in force, the resync of ledger rows needs
// ledgerPartyless for ledgerRowsForJournal (services/ledger/postJournal.ts).
//
// Looked up in this order, first match wins:
//   1. the column of the document that names the journal. Before the key, because that row also tells
//      whether this very journal is in force: a price revision can be cancelled on an active invoice;
//   2. the journal's sourceKey (services/ledger/journalSource.ts), for documents that drop the link
//      when they are cancelled and post again later (depreciation, disposal);
//   3. the number: JV-<document>, JV-COGS-<document> and their "-..." satellites.
// fixed_assets.acquisition_journal_entry_id is not a link here: it may name a manual, cash book or
// purchase invoice journal that recorded the asset. Only an ASSET_ACQUISITION key makes the asset the
// document. A payment request payment that was cancelled leaves no trace on its journal: 'Unknown'.

import { Prisma, type JournalSourceType } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export type SourceDocumentType =
  | 'SalesInvoice' | 'PurchaseInvoice' | 'Payment' | 'GoodsReceipt' | 'SalesReturn' | 'PurchaseReturn'
  | 'StockOpname' | 'ProductionRun' | 'StockMovement' | 'CogsBackfillSettlement'
  | 'VendorDepositApplication' | 'CustomerDepositApplication' | 'ArAdjustment'
  | 'PaymentRequest' | 'CashBookDraft' | 'ProjectGuarantee' | 'ProjectGuaranteeSettlement'
  | 'FixedAsset' | 'DepreciationEntry' | 'GaMaterialRequest' | 'GaVehicleServiceLog' | 'GaVehicleTax'
  | 'FiscalYear' | 'DeliveryOrder';

export interface JournalSourceDocument {
  /**
   * The Prisma model name. 'Unknown' when the document cannot be told: two documents share the number,
   * or the journal has no clue, so it may even be a manual one without a source type. That is not
   * "no document": the void (11.L1) and the resync (11.L2) both leave such a journal to review.
   */
  type: SourceDocumentType | 'Unknown';
  /** null for 'Unknown'. */
  id: string | null;
  /** Its number, or that of the document or asset it belongs to; null when there is none or it is gone. */
  number: string | null;
  /** As stored (a flag is spelled out: 'Active' / 'Cancelled'); null when the document is gone or has none. */
  status: string | null;
  /**
   * Whether the document still needs this journal: false when it is cancelled, gone, or names another
   * journal now. Only false lets a void go ahead. null when that is not established: the document is
   * 'Unknown', or its status says nothing about the journal (a cash book journal is cancelled from the
   * Journal menu and its draft stays posted; a cost settlement is taken back with the document that
   * triggered it or the invoice it settled).
   */
  active: boolean | null;
  /** The posting gave the ledger rows no party, whatever the journal lines say (postJournalInTx). */
  ledgerPartyless: boolean;
}

/** One way a document names its journal; also the priority when several rows name the same one. */
type Slot =
  | 'payment' | 'vendorApplication' | 'customerApplication' | 'revision' | 'arAdjustment'
  | 'requestPayment' | 'requestSettlement' | 'requestJournal' | 'guarantee' | 'guaranteeSettlement'
  | 'cashBook' | 'depreciation' | 'disposal' | 'acquisition' | 'gaInvoice' | 'gaMaterial' | 'gaService' | 'gaTax'
  | 'cogsSettlement' | 'movement'
  | 'salesInvoice' | 'purchaseInvoice' | 'goodsReceipt' | 'salesReturn' | 'purchaseReturn' | 'opname'
  | 'productionRun' | 'fiscalYear'
  | 'deliveryCost' | 'deliveryAccrual' | 'deliveryReversal' | 'deliveryCloseVat' | 'deliveryCloseVatBack';

interface SlotDef {
  type: SourceDocumentType;
  /** SELECT id, number, status, active, journal_id. */
  sql: Prisma.Sql;
  /** Its journals are named JV-<number>. */
  numbered?: true;
  ledgerPartyless?: true;
}

const cancelFlag = (column: string) => Prisma.raw(`CASE WHEN ${column} THEN 'Cancelled' ELSE 'Active' END, NOT ${column}`);
/** status and active of a table whose status is Draft, Cancelled, or in force. */
const documentStatus = Prisma.sql`status::text, status::text NOT IN ('Draft', 'Cancelled')`;
const NO_LINK = Prisma.sql`NULL::text`;

/** A month-end accrual or its reversal, of the note it accrues. */
const ofAccrual = (column: string) => Prisma.sql`
  SELECT n.id, n.do_number, n.status::text, n.status::text <> 'Cancelled' AND a.status = 'Active', a.${Prisma.raw(column)}
    FROM delivery_accruals a JOIN delivery_orders n ON n.id = a.delivery_order_id`;
/** The VAT of a rest that is not charged, or its opposite after a reopening. */
const ofClosure = (column: string) => Prisma.sql`
  SELECT n.id, n.do_number, n.status::text, n.status::text <> 'Cancelled', c.${Prisma.raw(column)}
    FROM delivery_rest_closures c JOIN delivery_orders n ON n.id = c.delivery_order_id`;

const SLOTS: Record<Slot, SlotDef> = {
  payment: { type: 'Payment', numbered: true, sql: Prisma.sql`SELECT id, payment_number, ${documentStatus}, journal_entry_id FROM payments` },
  vendorApplication: {
    type: 'VendorDepositApplication',
    sql: Prisma.sql`SELECT a.id, p.payment_number, ${cancelFlag('a.is_cancelled')}, a.journal_entry_id
      FROM vendor_deposit_applications a JOIN payments p ON p.id = a.deposit_payment_id`,
  },
  customerApplication: {
    type: 'CustomerDepositApplication',
    sql: Prisma.sql`SELECT a.id, p.payment_number, ${cancelFlag('a.is_cancelled')}, a.journal_entry_id
      FROM customer_deposit_applications a JOIN payments p ON p.id = a.deposit_payment_id`,
  },
  revision: {
    type: 'PurchaseInvoice',
    sql: Prisma.sql`SELECT i.id, i.invoice_number, i.status::text, i.status::text NOT IN ('Draft', 'Cancelled') AND r.status::text = 'Active', r.journal_entry_id
      FROM purchase_invoice_revisions r JOIN purchase_invoices i ON i.id = r.purchase_invoice_id`,
  },
  arAdjustment: { type: 'ArAdjustment', numbered: true, sql: Prisma.sql`SELECT id, adjustment_number, ${documentStatus}, journal_entry_id FROM ar_adjustments` },
  requestPayment: {
    type: 'PaymentRequest', ledgerPartyless: true,
    sql: Prisma.sql`SELECT id, number, status, status = 'PAID', journal_entry_id FROM payment_requests`,
  },
  requestSettlement: {
    type: 'PaymentRequest', ledgerPartyless: true,
    sql: Prisma.sql`SELECT id, number, status, status = 'PAID' AND settlement_status IS NOT DISTINCT FROM 'SETTLED', settlement_journal_id FROM payment_requests`,
  },
  requestJournal: {
    type: 'PaymentRequest', ledgerPartyless: true,
    sql: Prisma.sql`SELECT r.id, r.number, r.status,
        CASE j.kind WHEN 'ACCRUAL' THEN r.status IN ('APPROVED', 'PAID') ELSE r.status = 'PAID' AND r.settlement_status IS NOT DISTINCT FROM 'SETTLED' END,
        j.journal_entry_id
      FROM payment_request_journals j JOIN payment_requests r ON r.id = j.payment_request_id`,
  },
  guarantee: {
    type: 'ProjectGuarantee', numbered: true,
    sql: Prisma.sql`SELECT id, guarantee_number, status, status <> 'Dibatalkan', journal_entry_id FROM project_guarantees`,
  },
  guaranteeSettlement: {
    type: 'ProjectGuaranteeSettlement',
    sql: Prisma.sql`SELECT s.id, g.guarantee_number, ${cancelFlag('s.is_cancelled')}, s.journal_entry_id
      FROM project_guarantee_settlements s JOIN project_guarantees g ON g.id = s.guarantee_id`,
  },
  cashBook: {
    type: 'CashBookDraft', ledgerPartyless: true,
    sql: Prisma.sql`SELECT d.id, d.draft_number, d.status, NULL::boolean, r.journal_entry_id
      FROM cash_book_draft_rows r JOIN cash_book_drafts d ON d.id = r.draft_id`,
  },
  depreciation: {
    type: 'DepreciationEntry',
    sql: Prisma.sql`SELECT e.id, a.asset_number, CASE WHEN e.is_posted THEN 'Posted' ELSE 'Unposted' END, e.is_posted, e.journal_entry_id
      FROM depreciation_entries e JOIN fixed_assets a ON a.id = e.fixed_asset_id`,
  },
  disposal: { type: 'FixedAsset', sql: Prisma.sql`SELECT id, asset_number, status, status = 'Disposed', disposal_journal_entry_id FROM fixed_assets` },
  acquisition: { type: 'FixedAsset', sql: Prisma.sql`SELECT id, asset_number, status, status <> 'Cancelled', acquisition_journal_entry_id FROM fixed_assets` },
  // A GA bill paid by purchase invoice names the invoice's own journal, so the invoice is the document:
  // cancelled from the Purchase menu, it leaves the GA record PAID and linked.
  gaInvoice: {
    type: 'PurchaseInvoice',
    sql: Prisma.sql`SELECT i.id, i.invoice_number, i.status::text, i.status::text NOT IN ('Draft', 'Cancelled'), g.journal_entry_id
      FROM (SELECT purchase_invoice_id, journal_entry_id FROM ga_material_requests
        UNION ALL SELECT purchase_invoice_id, journal_entry_id FROM ga_vehicle_service_logs
        UNION ALL SELECT purchase_invoice_id, journal_entry_id FROM ga_vehicle_taxes) g
      JOIN purchase_invoices i ON i.id = g.purchase_invoice_id`,
  },
  gaMaterial: {
    type: 'GaMaterialRequest',
    sql: Prisma.sql`SELECT id, code, status::text, status::text NOT IN ('REJECTED', 'CANCELLED'), journal_entry_id FROM ga_material_requests`,
  },
  // Paid without an invoice, the only cancel is the GA one, which drops the link: a linked service or
  // tax is in force.
  gaService: {
    type: 'GaVehicleServiceLog',
    sql: Prisma.sql`SELECT l.id, a.code, NULL::text, true, l.journal_entry_id FROM ga_vehicle_service_logs l JOIN ga_assets a ON a.id = l.asset_id`,
  },
  gaTax: {
    type: 'GaVehicleTax',
    sql: Prisma.sql`SELECT t.id, a.code, t.status::text, true, t.journal_entry_id FROM ga_vehicle_taxes t JOIN ga_assets a ON a.id = t.asset_id`,
  },
  cogsSettlement: {
    type: 'CogsBackfillSettlement',
    sql: Prisma.sql`SELECT id, trigger_ref_no, NULL::text, NULL::boolean, journal_entry_id FROM cogs_backfill_settlements`,
  },
  movement: { type: 'StockMovement', sql: Prisma.sql`SELECT id, movement_number, ${cancelFlag('is_cancelled')}, journal_entry_id FROM stock_movements` },
  salesInvoice: { type: 'SalesInvoice', numbered: true, sql: Prisma.sql`SELECT id, invoice_number, ${documentStatus}, ${NO_LINK} FROM sales_invoices` },
  purchaseInvoice: { type: 'PurchaseInvoice', numbered: true, sql: Prisma.sql`SELECT id, invoice_number, ${documentStatus}, ${NO_LINK} FROM purchase_invoices` },
  goodsReceipt: { type: 'GoodsReceipt', numbered: true, sql: Prisma.sql`SELECT id, stt_number, ${documentStatus}, ${NO_LINK} FROM goods_receipts` },
  salesReturn: { type: 'SalesReturn', numbered: true, sql: Prisma.sql`SELECT id, return_number, ${documentStatus}, ${NO_LINK} FROM sales_returns` },
  purchaseReturn: { type: 'PurchaseReturn', numbered: true, sql: Prisma.sql`SELECT id, return_number, ${documentStatus}, ${NO_LINK} FROM purchase_returns` },
  opname: { type: 'StockOpname', numbered: true, sql: Prisma.sql`SELECT id, opname_number, ${documentStatus}, ${NO_LINK} FROM stock_opnames` },
  productionRun: { type: 'ProductionRun', numbered: true, sql: Prisma.sql`SELECT id, run_number, ${cancelFlag('is_cancelled')}, ${NO_LINK} FROM production_runs` },
  fiscalYear: { type: 'FiscalYear', sql: Prisma.sql`SELECT id, name, CASE WHEN is_closed THEN 'Closed' ELSE 'Open' END, is_closed, ${NO_LINK} FROM fiscal_years` },
  // A cost journal the note does not name any more was voided by a cancel or an edit of the note.
  deliveryCost: {
    type: 'DeliveryOrder',
    sql: Prisma.sql`SELECT id, do_number, status::text, status::text <> 'Cancelled' AND cogs_journal_id IS NOT NULL, cogs_journal_id FROM delivery_orders`,
  },
  deliveryAccrual: { type: 'DeliveryOrder', sql: ofAccrual('accrual_journal_id') },
  deliveryReversal: { type: 'DeliveryOrder', sql: ofAccrual('reversal_journal_id') },
  deliveryCloseVat: { type: 'DeliveryOrder', sql: ofClosure('vat_journal_id') },
  deliveryCloseVatBack: { type: 'DeliveryOrder', sql: ofClosure('reopen_vat_journal_id') },
};
const SLOT_ORDER = Object.keys(SLOTS) as Slot[];

interface JournalRow {
  id: string;
  entryNumber: string;
  sourceType: JournalSourceType | null;
  sourceKey: string | null;
  fiscalYearId: string;
}

interface DocumentRow {
  slot: Slot;
  id: string;
  number: string | null;
  status: string | null;
  active: boolean | null;
  journalId: string | null;
}

/** The document a sourceKey names by its second segment. */
const KEY_SLOTS: Record<string, Slot> = {
  FY_CLOSE: 'fiscalYear',
  // The deposit paid back; the refund itself is a payment linked to the journal, except on old refunds.
  DEPOSIT_REFUND: 'payment',
  PURCHASE_REVISION: 'purchaseInvoice',
  INVENTORY_TRUE_UP: 'movement',
  INVENTORY_NEGATIVE_SETTLE: 'movement',
  AR_ADJUSTMENT: 'arAdjustment',
  ASSET_ACQUISITION: 'acquisition',
  DEPRECIATION: 'depreciation',
  ASSET_DISPOSAL: 'disposal',
  ASSET_DISPOSAL_CATCHUP: 'disposal',
  GUARANTEE: 'guarantee',
  GUARANTEE_SETTLEMENT: 'guaranteeSettlement',
  PAYMENT_REQUEST_SETTLEMENT: 'requestSettlement',
  PAYMENT_REQUEST_ADVANCE_MOVE: 'requestSettlement',
  PAYMENT_REQUEST_ACCRUAL: 'requestPayment',
  DELIVERY_COST: 'deliveryCost',
};
/** Keys that name a document whose status does not decide this journal: only the link does. */
const KEYS_WITHOUT_STATE = new Set(['DEPOSIT_REFUND', 'INVENTORY_TRUE_UP', 'INVENTORY_NEGATIVE_SETTLE', 'PAYMENT_REQUEST_ACCRUAL']);

interface KeyTarget {
  slot: Slot;
  id: string;
  stateless: boolean;
}

function keyTarget(journal: JournalRow): KeyTarget | null {
  const [kind, id] = (journal.sourceKey ?? '').split(':');
  const slot = KEY_SLOTS[kind];
  if (slot && id) return { slot, id, stateless: KEYS_WITHOUT_STATE.has(kind) };
  // A closing journal from before the keys (classifyLegacyJournal reads it the same way).
  if (journal.entryNumber.startsWith('CLOSE-')) return { slot: 'fiscalYear', id: journal.fiscalYearId, stateless: false };
  return null;
}

/** Manual journals and other postings that stand on their own: no document to look for. */
const STANDALONE_SOURCES: ReadonlySet<JournalSourceType | null> = new Set<JournalSourceType>(['MANUAL', 'IMPORT', 'RECURRING', 'OPENING']);
const STANDALONE_KEY = /^(REMAP|REPAIR|OPENING|IMPORT|RECURRING):/;

/**
 * Numbers the document of a JV-<document>[-satellite] journal may have, longest first; none for a
 * plain JV-YYYYMM-NNNN.
 */
export function documentNumberCandidates(entryNumber: string): string[] {
  if (!entryNumber.startsWith('JV-') || /^JV-\d{6}-\d+$/.test(entryNumber)) return [];
  const parts = entryNumber.slice('JV-'.length).replace(/^(COGS|COR)-/, '').split('-');
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('-')).filter((n) => n !== '');
}

async function loadDocuments(tx: Tx, by: { journalIds: string[]; ids: string[]; numbers: string[] }): Promise<DocumentRow[]> {
  const all = Prisma.join(SLOT_ORDER.map((slot) => Prisma.sql`SELECT ${slot}::text AS slot, s.* FROM (${SLOTS[slot].sql}) s (id, number, status, active, journal_id)`), ' UNION ALL ');
  return tx.$queryRaw<DocumentRow[]>`
    SELECT slot, id, number, status, active, journal_id AS "journalId" FROM (${all}) documents
     WHERE journal_id = ANY(${by.journalIds}::text[]) OR id = ANY(${by.ids}::text[]) OR number = ANY(${by.numbers}::text[])
     ORDER BY id`;
}

const UNKNOWN: JournalSourceDocument = { type: 'Unknown', id: null, number: null, status: null, active: null, ledgerPartyless: false };

function toDocument(row: DocumentRow, journalId: string, stateless = false): JournalSourceDocument {
  const namesAnother = row.journalId !== null && row.journalId !== journalId;
  const { type, ledgerPartyless = false } = SLOTS[row.slot];
  return {
    type, id: row.id, number: row.number, status: row.status, ledgerPartyless,
    active: stateless || row.active === null ? null : row.active && !namesAnother,
  };
}

function resolve(journal: JournalRow, rows: readonly DocumentRow[]): JournalSourceDocument | null {
  const linked = rows
    .filter((r) => r.journalId === journal.id && r.slot !== 'acquisition')
    .sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot))[0];
  if (linked) return toDocument(linked, journal.id);

  const target = keyTarget(journal);
  if (target) {
    const { type, ledgerPartyless = false } = SLOTS[target.slot];
    const row = rows.find((r) => r.slot === target.slot && r.id === target.id);
    if (row) return toDocument(row, journal.id, target.stateless);
    return { type, id: target.id, number: null, status: null, active: false, ledgerPartyless };
  }

  for (const number of documentNumberCandidates(journal.entryNumber)) {
    const named = rows.filter((r) => r.number === number && SLOTS[r.slot].numbered);
    if (named.length === 1) return toDocument(named[0], journal.id);
    // Two documents share the number: the journal is one's, and it does not say whose.
    if (named.length > 1) return UNKNOWN;
  }
  const standsAlone = STANDALONE_SOURCES.has(journal.sourceType) || STANDALONE_KEY.test(journal.sourceKey ?? '');
  return standsAlone ? null : UNKNOWN;
}

/**
 * The source document of each journal, by journal id: null for a manual journal and other postings
 * without a document. A legacy journal without a source type counts as "not manual" (see
 * JournalEntry.sourceType), so it is 'Unknown' rather than null. Ids that do not exist are left out.
 */
export async function findJournalSourceDocuments(tx: Tx, journalIds: readonly string[]): Promise<Map<string, JournalSourceDocument | null>> {
  if (journalIds.length === 0) return new Map();
  const journals = await tx.$queryRaw<JournalRow[]>`
    SELECT id, entry_number AS "entryNumber", source_type::text AS "sourceType", source_key AS "sourceKey", fiscal_year_id AS "fiscalYearId"
      FROM journal_entries WHERE id = ANY(${[...new Set(journalIds)]}::text[])`;
  const rows = await loadDocuments(tx, {
    journalIds: journals.map((j) => j.id),
    ids: journals.flatMap((j) => keyTarget(j)?.id ?? []),
    numbers: [...new Set(journals.flatMap((j) => documentNumberCandidates(j.entryNumber)))],
  });
  return new Map(journals.map((j) => [j.id, resolve(j, rows)]));
}
