/**
 * Integration test: services/repair/journalSourceDocument.ts, journal -> source document (PR-11.L0).
 *
 * Fixture year 2523 (shared with ledgerRowsForJournal, the same PR), rolled-back transactions. The
 * journals are bare rows (number, source, key) and the documents are inserted as the modules store
 * them, so every kind of document is covered without running its module; payment request, cash book
 * and revision rows also carry the states their cancel leaves.
 * - One journal per kind of document, found by link, key or number; manual journals map to null.
 * - `active` follows the document, is false once the document names another journal, and null when
 *   the document cannot be told.
 * - Only payment request and cash book journals are ledgerPartyless.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient, type JournalSourceType, type PaymentType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { createAsset, createAssetAccounts } from '../helpers/registerFixture';
import { createReportWorld } from '../helpers/reportFixture';
import { sourceKeys } from '../../services/ledger/journalSource';
import { journalSourceLink } from '../../services/ledger/journalSourceLink';
import { findJournalSourceDocuments, type JournalSourceDocument } from '../../services/repair/journalSourceDocument';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const Y = 2523;
const date = new Date(`${Y}-03-10T00:00:00.000Z`);
let seq = 0;

async function world(tx: Tx) {
  const w = await createReportWorld(tx, Y);
  const run = Math.random().toString(36).slice(2, 7).toUpperCase();
  const number = (prefix: string) => `${prefix}-${run}-${String((seq += 1)).padStart(4, '0')}`;
  const own = { date, fiscalYearId: w.fy.id };
  const invoice = { ...own, createdBy: w.userId, grandTotal: 100, outstanding: 100, status: 'Submitted' as const };
  return {
    ...w, number, own,
    /** A journal row without lines; the default number is a plain JV number. */
    journal: async (over: { entryNumber?: string; sourceType?: JournalSourceType | null; sourceKey?: string; status?: 'Submitted' | 'Cancelled' } = {}) =>
      (await tx.journalEntry.create({
        data: {
          ...own, createdBy: w.userId, status: 'Submitted', sourceType: 'SYSTEM_DOC', narration: 'IT-JSD',
          entryNumber: `JV-${Y}03-${900000 + (seq += 1)}`, ...over,
        },
      })).id,
    payment: (paymentType: PaymentType, journalEntryId?: string, sourcePaymentId?: string) => tx.payment.create({
      data: {
        ...own, createdBy: w.userId, paymentNumber: number('PAY'), paymentType, amount: 100, status: 'Submitted',
        partyId: paymentType.startsWith('Vendor') || paymentType === 'Pay' ? w.supplier.id : w.customer.id,
        accountId: w.accounts.cash.id, journalEntryId, sourcePaymentId,
      },
    }),
    salesInvoice: () => tx.salesInvoice.create({ data: { ...invoice, invoiceNumber: number('SI'), partyId: w.customer.id } }),
    purchaseInvoice: (status: 'Submitted' | 'Cancelled' = 'Submitted') => tx.purchaseInvoice.create({ data: { ...invoice, status, invoiceNumber: number('PI'), partyId: w.supplier.id } }),
    request: async (over: { status: string; settlementStatus?: string; journalEntryId?: string; settlementJournalId?: string }) => {
      const type = await tx.paymentRequestType.create({ data: { code: number('T'), name: 'IT-JSD', kind: 'CASH_ADVANCE' } });
      return tx.paymentRequest.create({
        data: { number: number('PP'), requesterId: w.userId, typeId: type.id, payeeName: 'IT-JSD', purpose: 'IT-JSD', ...over },
      });
    },
  };
}

const one = async (tx: Tx, journalId: string): Promise<JournalSourceDocument | null | undefined> =>
  (await findJournalSourceDocuments(tx, [journalId])).get(journalId);

const doc = (type: string, row: { id: string }, number: string | null, status: string | null, active: boolean | null, ledgerPartyless = false) =>
  ({ type, id: row.id, number, status, active, ledgerPartyless });

const UNKNOWN = { type: 'Unknown', id: null, number: null, status: null, active: null, ledgerPartyless: false };

d('findJournalSourceDocuments (PR-11.L0)', () => {
  it('maps journals to the document that names them', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const expected = new Map<string, unknown>();
      const expectDoc = (journalId: string, document: unknown) => expected.set(journalId, document);

      const si = await w.salesInvoice();
      const pi = await w.purchaseInvoice();

      let je = await w.journal();
      const payment = await w.payment('Receive', je);
      expectDoc(je, doc('Payment', payment, payment.paymentNumber, 'Submitted', true));

      const vendorDeposit = await w.payment('VendorDeposit');
      const customerDeposit = await w.payment('CustomerDeposit');
      je = await w.journal({ sourceType: 'DEPOSIT_REFUND', sourceKey: sourceKeys.depositRefund(vendorDeposit.id) });
      const refund = await w.payment('VendorDepositRefund', je, vendorDeposit.id);
      expectDoc(je, doc('Payment', refund, refund.paymentNumber, 'Submitted', true));

      const applied = { appliedAmount: 10, createdBy: w.userId };
      je = await w.journal({ sourceType: 'DEPOSIT_OFFSET' });
      const va = await tx.vendorDepositApplication.create({ data: { ...applied, depositPaymentId: vendorDeposit.id, purchaseInvoiceId: pi.id, journalEntryId: je } });
      expectDoc(je, doc('VendorDepositApplication', va, vendorDeposit.paymentNumber, 'Active', true));
      je = await w.journal({ sourceType: 'DEPOSIT_OFFSET' });
      const ca = await tx.customerDepositApplication.create({ data: { ...applied, depositPaymentId: customerDeposit.id, salesInvoiceId: si.id, journalEntryId: je, isCancelled: true } });
      expectDoc(je, doc('CustomerDepositApplication', ca, customerDeposit.paymentNumber, 'Cancelled', false));

      je = await w.journal();
      await tx.purchaseInvoiceRevision.create({ data: { purchaseInvoiceId: pi.id, seq: 1, journalEntryId: je, reason: 'IT-JSD', totalDelta: 1, createdBy: w.userId } });
      expectDoc(je, doc('PurchaseInvoice', pi, pi.invoiceNumber, 'Submitted', true));
      // A cancelled revision of an invoice that is still active.
      je = await w.journal({ sourceKey: sourceKeys.purchaseRevision(pi.id, 'JV-X-REV-2') });
      await tx.purchaseInvoiceRevision.create({ data: { purchaseInvoiceId: pi.id, seq: 2, journalEntryId: je, reason: 'IT-JSD', totalDelta: 1, createdBy: w.userId, status: 'Cancelled' } });
      expectDoc(je, doc('PurchaseInvoice', pi, pi.invoiceNumber, 'Submitted', false));

      je = await w.journal();
      const adjustment = await tx.arAdjustment.create({
        data: { ...w.own, adjustmentNumber: w.number('ARJ'), salesInvoiceId: si.id, partyId: w.customer.id, amount: 1, accountId: w.accounts.expense.id, journalEntryId: je, createdBy: w.userId },
      });
      expectDoc(je, doc('ArAdjustment', adjustment, adjustment.adjustmentNumber, 'Submitted', true));

      je = await w.journal();
      const guarantee = await tx.projectGuarantee.create({
        data: { ...w.own, guaranteeNumber: w.number('UJ'), partyId: w.customer.id, guaranteeType: 'Pelaksanaan', projectName: 'IT-JSD', amount: 5, accountId: w.accounts.cash.id, journalEntryId: je, createdBy: w.userId },
      });
      expectDoc(je, doc('ProjectGuarantee', guarantee, guarantee.guaranteeNumber, 'Disetor', true));
      je = await w.journal();
      const settlement = await tx.projectGuaranteeSettlement.create({ data: { guaranteeId: guarantee.id, date, returnAmount: 5, journalEntryId: je, createdBy: w.userId } });
      expectDoc(je, doc('ProjectGuaranteeSettlement', settlement, guarantee.guaranteeNumber, 'Active', true));

      const item = await tx.inventoryItem.create({ data: { code: w.number('IT'), name: 'IT-JSD', unit: 'Kg' } });
      je = await w.journal();
      const movement = await tx.stockMovement.create({
        data: { ...w.own, movementNumber: w.number('SM'), itemId: item.id, movementType: 'AdjustmentIn', quantity: 1, createdById: w.userId, journalEntryId: je },
      });
      expectDoc(je, doc('StockMovement', movement, movement.movementNumber, 'Active', true));

      je = await w.journal({ sourceType: null });
      const line = await tx.salesInvoiceItem.create({ data: { salesInvoiceId: si.id, itemName: 'IT-JSD', quantity: 1, unit: 'Kg', rate: 1, amount: 1, accountId: w.accounts.revenue.id } });
      const queue = await tx.cogsBackfillQueue.create({
        data: { salesInvoiceId: si.id, salesInvoiceItemId: line.id, inventoryItemId: item.id, qtyPending: 0, qtyOriginal: 1, costAtSale: 0, fiscalYearId: w.fy.id },
      });
      const settled = await tx.cogsBackfillSettlement.create({
        data: { queueId: queue.id, qtySettled: 1, costAtSettle: 1, differential: 1, journalEntryId: je, triggerSource: 'PurchaseInvoice', triggerRefId: pi.id, triggerRefNo: pi.invoiceNumber },
      });
      expectDoc(je, doc('CogsBackfillSettlement', settled, pi.invoiceNumber, null, null));

      expect(await findJournalSourceDocuments(tx, [...expected.keys()])).toEqual(expected);
    });
  });

  it('maps payment request and cash book journals, and marks their ledger rows party-less', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const paid = await w.journal();
      const settledBy = await w.journal();
      const request = await w.request({ status: 'PAID', settlementStatus: 'SETTLED', journalEntryId: paid, settlementJournalId: settledBy });
      const open = await w.request({ status: 'PAID', settlementStatus: 'PENDING_FINANCE' });
      const takenBack = await w.journal({ sourceKey: sourceKeys.paymentRequestSettlement(open.id, `${Y}-03-10`), status: 'Cancelled' });
      const accrued = await w.request({ status: 'APPROVED' });
      const accrual = await w.journal({ sourceKey: sourceKeys.paymentRequestAccrual(accrued.id, `${Y}-03-10`) });
      await tx.paymentRequestJournal.createMany({ data: [
        { paymentRequestId: open.id, journalEntryId: takenBack, kind: 'SETTLEMENT', originDay: date, advanceAmount: 1 },
        { paymentRequestId: accrued.id, journalEntryId: accrual, kind: 'ACCRUAL', originDay: date, advanceAmount: 0 },
      ] });
      const cashBook = await w.journal({ sourceType: 'CASH_BOOK' });
      const draft = await tx.cashBookDraft.create({
        data: {
          draftNumber: w.number('DKB'), title: 'IT-JSD', entryDate: date, cashAccountId: w.accounts.cash.id, createdById: w.userId, status: 'Posted',
          rows: { create: { idx: 1, rowDate: date, description: 'IT-JSD', amount: 1, direction: 'keluar', txnType: 'pengeluaran', journalEntryId: cashBook } },
        },
      });
      // Its cancel removes the link from the request, and the journal carries no key.
      const cancelledPayment = await w.journal({ status: 'Cancelled' });

      expect(await findJournalSourceDocuments(tx, [paid, settledBy, takenBack, accrual, cashBook, cancelledPayment])).toEqual(new Map<string, unknown>([
        [paid, doc('PaymentRequest', request, request.number, 'PAID', true, true)],
        [settledBy, doc('PaymentRequest', request, request.number, 'PAID', true, true)],
        [takenBack, doc('PaymentRequest', open, open.number, 'PAID', false, true)],
        [accrual, doc('PaymentRequest', accrued, accrued.number, 'APPROVED', true, true)],
        [cashBook, doc('CashBookDraft', draft, draft.draftNumber, 'Posted', null, true)],
        [cancelledPayment, UNKNOWN],
      ]));
    });
  });

  it('maps fixed asset journals, also after the asset dropped or replaced the link', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const accounts = await createAssetAccounts(tx);
      const manual = await w.journal({ sourceType: 'MANUAL' });
      const linked = await createAsset(tx, w, accounts, { acquired: `${Y}-01-05`, cost: 1000, source: 'LINK_JOURNAL', journalId: manual });
      const asset = await createAsset(tx, w, accounts, { acquired: `${Y}-01-05`, cost: 1000, source: 'NEW_JOURNAL' });
      const acquisition = await w.journal({ sourceKey: sourceKeys.assetAcquisition(asset.id) });
      const [oldDisposal, disposal] = [
        await w.journal({ sourceKey: sourceKeys.assetDisposal(asset.id), status: 'Cancelled' }), await w.journal({ sourceKey: sourceKeys.assetDisposal(asset.id) }),
      ];
      const undone = await w.journal({ sourceKey: sourceKeys.assetDisposal(linked.id), status: 'Cancelled' });
      await tx.fixedAsset.update({ where: { id: asset.id }, data: { acquisitionJournalEntryId: acquisition, status: 'Disposed', disposalJournalEntryId: disposal } });

      const month = (n: number, over: object) => tx.depreciationEntry.create({ data: { fixedAssetId: asset.id, seq: n, periodDate: date, amount: 10, ...over } });
      const charge = await w.journal({ sourceType: 'DEPRECIATION' });
      const charged = await month(1, { isPosted: true, journalEntryId: charge });
      const unposted = await month(2, {});
      const chargeUndone = await w.journal({ sourceType: 'DEPRECIATION', sourceKey: sourceKeys.depreciation(unposted.id), status: 'Cancelled' });

      expect(await findJournalSourceDocuments(tx, [manual, acquisition, oldDisposal, disposal, undone, charge, chargeUndone])).toEqual(new Map<string, unknown>([
        // Naming a manual journal as the purchase does not make the asset its document.
        [manual, null],
        [acquisition, doc('FixedAsset', asset, asset.assetNumber, 'Disposed', true)],
        [oldDisposal, doc('FixedAsset', asset, asset.assetNumber, 'Disposed', false)],
        [disposal, doc('FixedAsset', asset, asset.assetNumber, 'Disposed', true)],
        [undone, doc('FixedAsset', linked, linked.assetNumber, 'Active', false)],
        [charge, doc('DepreciationEntry', charged, asset.assetNumber, 'Posted', true)],
        [chargeUndone, doc('DepreciationEntry', unposted, asset.assetNumber, 'Unposted', false)],
      ]));
    });
  });

  it('maps GA journals to the GA record, or to the purchase invoice that bills it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const category = await tx.gaAssetCategory.create({ data: { code: w.number('C'), name: 'IT-JSD' } });
      const branch = await tx.gaBranch.create({ data: { code: w.number('B'), name: 'IT-JSD' } });
      const vehicle = await tx.gaAsset.create({ data: { code: w.number('V'), name: 'IT-JSD', categoryId: category.id, branchId: branch.id } });
      const [material, service, tax] = [await w.journal(), await w.journal(), await w.journal()];
      const mr = await tx.gaMaterialRequest.create({ data: { code: w.number('MR'), requestedById: w.userId, status: 'PAID', journalEntryId: material } });
      const log = await tx.gaVehicleServiceLog.create({ data: { assetId: vehicle.id, tanggal: date, jenisService: 'LAINNYA', deskripsi: 'IT-JSD', journalEntryId: service } });
      const bill = await tx.gaVehicleTax.create({ data: { assetId: vehicle.id, type: 'KIR', periodYear: Y, dueDate: date, status: 'PAID', journalEntryId: tax } });
      expect(await findJournalSourceDocuments(tx, [material, service, tax])).toEqual(new Map<string, unknown>([
        [material, doc('GaMaterialRequest', mr, mr.code, 'PAID', true)],
        [service, doc('GaVehicleServiceLog', log, vehicle.code, null, true)],
        [tax, doc('GaVehicleTax', bill, vehicle.code, 'PAID', true)],
      ]));

      // Paid by purchase invoice: the journal is the invoice's. Cancelled from the Purchase menu, it
      // leaves the GA record PAID and linked.
      const cancelled = await w.purchaseInvoice('Cancelled');
      const standing = await w.purchaseInvoice();
      const billed = async (invoice: typeof standing, link: (paid: { journalEntryId: string; purchaseInvoiceId: string }) => Promise<unknown>) => {
        // A plain number, so only the link can tell.
        const journalEntryId = await w.journal();
        await link({ journalEntryId, purchaseInvoiceId: invoice.id });
        return one(tx, journalEntryId);
      };
      for (const [invoice, active] of [[cancelled, false], [standing, true]] as const) {
        const expected = doc('PurchaseInvoice', invoice, invoice.invoiceNumber, invoice.status, active);
        expect(await billed(invoice, (paid) => tx.gaMaterialRequest.update({ where: { id: mr.id }, data: paid }))).toEqual(expected);
        expect(await billed(invoice, (paid) => tx.gaVehicleServiceLog.update({ where: { id: log.id }, data: paid }))).toEqual(expected);
        expect(await billed(invoice, (paid) => tx.gaVehicleTax.update({ where: { id: bill.id }, data: paid }))).toEqual(expected);
      }
    });
  });

  it('maps journals named after a document, satellites included', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const si = await w.salesInvoice();
      const pi = await w.purchaseInvoice();
      const maker = { ...w.own, createdById: w.userId };
      const stt = await tx.goodsReceipt.create({ data: { ...w.own, sttNumber: w.number('STT'), partyId: w.supplier.id, createdBy: w.userId, status: 'Cancelled' } });
      const sr = await tx.salesReturn.create({ data: { ...w.own, returnNumber: w.number('RN'), partyId: w.customer.id, salesInvoiceId: si.id, subtotal: 1, totalReturn: 1, createdBy: w.userId } });
      const pr = await tx.purchaseReturn.create({ data: { ...w.own, returnNumber: w.number('RB'), partyId: w.supplier.id, purchaseInvoiceId: pi.id, createdBy: w.userId } });
      const opname = await tx.stockOpname.create({ data: { ...maker, opnameNumber: w.number('SO') } });
      const run = await tx.productionRun.create({ data: { ...maker, runNumber: w.number('PR') } });
      const longer = await tx.productionRun.create({ data: { ...maker, runNumber: `${run.runNumber}-R1`, isCancelled: true } });
      const legacyPayment = await w.payment('Pay');

      const cases: Array<[string, unknown]> = [
        [si.invoiceNumber, doc('SalesInvoice', si, si.invoiceNumber, 'Submitted', true)],
        [`COGS-${si.invoiceNumber}`, doc('SalesInvoice', si, si.invoiceNumber, 'Submitted', true)],
        [`${pi.invoiceNumber}-REV-1-REL`, doc('PurchaseInvoice', pi, pi.invoiceNumber, 'Submitted', true)],
        [`${stt.sttNumber}-CXL`, doc('GoodsReceipt', stt, stt.sttNumber, 'Cancelled', false)],
        [`COGS-${sr.returnNumber}`, doc('SalesReturn', sr, sr.returnNumber, 'Submitted', true)],
        [pr.returnNumber, doc('PurchaseReturn', pr, pr.returnNumber, 'Submitted', true)],
        [opname.opnameNumber, doc('StockOpname', opname, opname.opnameNumber, 'Draft', false)],
        [`${run.runNumber}-R2`, doc('ProductionRun', run, run.runNumber, 'Active', true)],
        // The longest number wins, so a journal never lands on the shorter namesake.
        [longer.runNumber, doc('ProductionRun', longer, longer.runNumber, 'Cancelled', false)],
        [legacyPayment.paymentNumber, doc('Payment', legacyPayment, legacyPayment.paymentNumber, 'Submitted', true)],
        [w.number('SI'), UNKNOWN],
      ];
      for (const [name, expected] of cases) {
        expect(await one(tx, await w.journal({ entryNumber: `JV-${name}`, sourceType: null })), name).toEqual(expected);
      }
      // Two kinds of document with the same number: the journal does not say whose it is.
      const twin = w.number('X');
      await tx.salesInvoice.update({ where: { id: si.id }, data: { invoiceNumber: twin } });
      await tx.purchaseInvoice.update({ where: { id: pi.id }, data: { invoiceNumber: twin } });
      expect(await one(tx, await w.journal({ entryNumber: `JV-${twin}` }))).toEqual(UNKNOWN);
    });
  });

  it('reads the key when no row links the journal, and reports a document that is gone', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const pi = await w.purchaseInvoice();
      const deposit = await w.payment('CustomerDeposit', await w.journal());
      const year = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
      const cases: Array<[Parameters<typeof w.journal>[0], unknown]> = [
        [{ sourceKey: sourceKeys.purchaseRevision(pi.id, 'JV-X') }, doc('PurchaseInvoice', pi, pi.invoiceNumber, 'Submitted', true)],
        // An old refund posted as a journal only: the deposit's status does not say whether it stands.
        [{ sourceType: 'DEPOSIT_REFUND', sourceKey: sourceKeys.depositRefund(deposit.id) }, doc('Payment', deposit, deposit.paymentNumber, 'Submitted', null)],
        [{ sourceType: 'FY_CLOSE', sourceKey: sourceKeys.close(year.id) }, doc('FiscalYear', year, year.name, 'Open', false)],
        [{ sourceType: null, entryNumber: `CLOSE-${w.number('Y')}` }, doc('FiscalYear', year, year.name, 'Open', false)],
        [{ sourceKey: sourceKeys.guarantee('gone') }, doc('ProjectGuarantee', { id: 'gone' }, null, null, false)],
      ];
      for (const [over, expected] of cases) {
        expect(await one(tx, await w.journal(over)), over?.sourceKey ?? over?.entryNumber).toEqual(expected);
      }
    });
  });

  it('maps journals without a document to null, an untagged legacy one to Unknown', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      for (const sourceType of ['MANUAL', 'IMPORT', 'RECURRING', 'OPENING'] as const) {
        expect(await one(tx, await w.journal({ sourceType })), sourceType).toBeNull();
      }
      const remap = sourceKeys.remap('AR', w.accounts.cash.id, w.accounts.receivable.id, `${Y}-03-10`);
      expect(await one(tx, await w.journal({ sourceKey: remap }))).toBeNull();
      expect(await one(tx, await w.journal({ sourceType: null }))).toEqual(UNKNOWN);
      expect(await findJournalSourceDocuments(tx, [])).toEqual(new Map());
      expect(await findJournalSourceDocuments(tx, ['no-such-journal'])).toEqual(new Map());
    });
  });
});

d('journalSourceLink (finding 48)', () => {
  it('names the document a reader can open, the invoice for a small balance write-off', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const si = await w.salesInvoice();
      const invoiceJournal = await w.journal({ entryNumber: `JV-COGS-${si.invoiceNumber}` });
      expect(await journalSourceLink(tx, invoiceJournal)).toEqual({ type: 'SalesInvoice', id: si.id, number: si.invoiceNumber });

      const je = await w.journal();
      await tx.arAdjustment.create({
        data: { ...w.own, adjustmentNumber: w.number('ARJ'), salesInvoiceId: si.id, partyId: w.customer.id, amount: 1, accountId: w.accounts.expense.id, journalEntryId: je, createdBy: w.userId },
      });
      expect(await journalSourceLink(tx, je)).toEqual({ type: 'SalesInvoice', id: si.id, number: si.invoiceNumber });
    });
  });

  it('names nothing for a manual journal, one that cannot be told and a document that is gone', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      expect(await journalSourceLink(tx, await w.journal({ sourceType: 'MANUAL' }))).toBeNull();
      expect(await journalSourceLink(tx, await w.journal({ sourceType: null }))).toBeNull();
      expect(await journalSourceLink(tx, await w.journal({ sourceKey: sourceKeys.guarantee('gone') }))).toBeNull();
    });
  });
});
