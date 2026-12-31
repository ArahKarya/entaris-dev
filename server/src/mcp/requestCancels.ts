// Summaries of the tools that cancel a document (requestFamilyTable.ts): party, day, lines and the value that
// is taken back, as the document has them now. A document without a journal has no value.

import type { PaymentType, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { listDepositRefunds, type DepositSide } from '../services/depositRefundCancel';
import { findDocumentJournals } from '../services/ledger/cancelJournals';
import { sourceKeys } from '../services/ledger/journalSource';
import { activeAccrualJournals, activeSettlementJournals } from '../services/paymentRequestJournals';
import { canViewRequest } from '../services/paymentRequestRules';
import { paymentRequestViewer } from '../services/paymentRequestViewer';
import { productionJournalBase } from '../services/production/productionPosting';
import { getTemporaryNote } from '../services/temporaryDeliveryNote';
import { businessDay } from '../utils/periodGuard';
import { goodsLine, ids, journalSummary, money, namesOf, oneLine, qtyText, refused, sum, type FamilyInput } from './requestFamilies';
import type { BoundFamily, BoundSummary } from './requestFamilyTable';
import type { SummaryLine } from './requestSummary';

type Amount = { toString(): string };
type Ref = { id: string; name: string };
/** `fixed` holds the ids behind the names: a document edited in place may keep its number, day and quantities. */
interface Doc extends Partial<Pick<BoundSummary, 'rujukan' | 'lines' | 'efekStok' | 'states' | 'warnings' | 'fixed'>> {
  status: string;
  date: Date;
  party?: Ref | null;
  /** What the cancel takes back; absent when no journal is behind it. */
  value?: Amount | null;
}
type Load = (id: string, args: Record<string, unknown>) => Promise<Doc | null>;

const PARTY = { select: { id: true, name: true } } as const;
const byId = (id: string) => ({ where: { id } });
const statusOf = (isCancelled: boolean): string => (isCancelled ? 'Cancelled' : 'Submitted');
const debits = (journals: readonly { items: readonly { debit: Amount }[] }[]): Decimal => sum(journals.flatMap((j) => j.items.map((i) => i.debit.toString())));

interface GoodsRow { inventoryItemId: string | null; itemName: string; unit: string; quantity: Amount; warehouse?: Ref | null }
/** Goods of a document: name and unit of the item; what somebody typed on the document only as text. */
async function goods(items: readonly GoodsRow[]): Promise<Pick<Doc, 'lines' | 'warnings' | 'fixed'>> {
  const names = await namesOf(null, ids(items.map((i) => i.inventoryItemId)), []);
  const shown = items.map((i) => goodsLine(names, { inventoryItemId: i.inventoryItemId, itemName: i.itemName, unit: i.unit, quantity: Number(i.quantity) }));
  return {
    lines: shown.map(({ line }, i) => ({ ...line, gudang: items[i].warehouse ? oneLine(items[i].warehouse!.name) : undefined })),
    warnings: shown.some((l) => l.otherUnit) ? ['satuan_beda'] : [],
    fixed: items.map((i) => [i.inventoryItemId ?? i.itemName, i.unit, i.warehouse?.id]),
  };
}

/** Read in one order, so the same lines give the same fingerprint. */
const orderBy = { id: 'asc' } as const;
const GOODS = { select: { inventoryItemId: true, itemName: true, unit: true, quantity: true, warehouse: PARTY }, orderBy } as const;
const STOCK_ITEM = { select: { name: true, unit: true } } as const;
const stockGoods = (item: { name: string; unit: string }, quantity: Amount): SummaryLine => ({ nama: oneLine(item.name), satuan: oneLine(item.unit), qty: qtyText(quantity.toString()) });

/** A payment of one of the types the tool cancels; any other one is refused by its route. */
const payment = (...types: PaymentType[]): Load => async (id) => {
  const p = await prisma.payment.findUnique({ ...byId(id), include: { party: PARTY, allocations: { where: { isCancelled: false }, select: { invoiceId: true, allocatedAmount: true } } } });
  if (!p || !types.includes(p.paymentType)) return null;
  const query = { where: { id: { in: p.allocations.map((a) => a.invoiceId) } }, select: { id: true, invoiceNumber: true } } as const;
  const numbers = new Map([...(await prisma.salesInvoice.findMany(query)), ...(await prisma.purchaseInvoice.findMany(query))].map((i) => [i.id, i.invoiceNumber]));
  return { ...p, value: p.amount, rujukan: p.allocations.map((a) => ({ jenis: 'Invoice', nomor: numbers.get(a.invoiceId) ?? '-', jumlah: money(a.allocatedAmount.toString()) })) };
};

const applied = (a: { isCancelled: boolean; appliedAt: Date; appliedAmount: Amount; depositPayment: { paymentNumber: string; party: Ref } }, invoiceNumber: string): Doc => ({
  status: statusOf(a.isCancelled), date: a.appliedAt, party: a.depositPayment.party, value: a.appliedAmount,
  rujukan: [{ jenis: 'Uang muka', nomor: a.depositPayment.paymentNumber }, { jenis: 'Invoice', nomor: invoiceNumber }],
});
const DEPOSIT = { select: { paymentNumber: true, party: PARTY } } as const;

/** A refund by its journal; a journal that is no refund of the deposit in the path is not told. */
const refundJournal = (side: DepositSide): Load => async (id, args) => {
  const [deposit, refunds] = await Promise.all([prisma.payment.findUnique({ ...byId(id), ...DEPOSIT }), listDepositRefunds(prisma, side, id)]);
  const refund = refunds?.find((r) => r.journalEntryId === args.journalId);
  // Without a clear deposit line the amount is 0, and the route refuses it.
  if (!deposit || !refund?.amount) return null;
  return {
    status: refund.status, date: refund.date, party: deposit.party, value: refund.amount, states: ['journalId'],
    rujukan: [{ jenis: 'Uang muka', nomor: deposit.paymentNumber }, { jenis: 'Jurnal', nomor: refund.entryNumber }],
  };
};

const depreciationEntry: Load = async (id, args) => {
  const entry = await prisma.depreciationEntry.findUnique({ ...byId(String(args.entryId)), include: { fixedAsset: { select: { id: true, assetNumber: true } }, journalEntry: { select: { entryNumber: true } } } });
  if (entry?.fixedAsset.id !== id || !entry.isPosted) return null;
  return {
    status: 'Submitted', date: entry.periodDate, value: entry.amount, states: ['entryId'],
    rujukan: [{ jenis: 'Aset tetap', nomor: entry.fixedAsset.assetNumber }, ...(entry.journalEntry ? [{ jenis: 'Jurnal', nomor: entry.journalEntry.entryNumber }] : [])],
  };
};

interface OfferRow { inventoryItemId: string | null; serviceItemId?: string | null; itemName: string; unit: string; quantity: Amount; rate?: Amount; estimatedRate?: Amount }
/** Quotation, Proforma Invoice, Sales Order and Purchase Order: nothing was posted, so their total is only named. */
const offer = (doc: { status: string; date: Date; grandTotal: Amount; items: readonly OfferRow[] } | null, party: Ref | null | undefined, jenis: string, nomor: string | undefined): Doc | null => doc && {
  status: doc.status, date: doc.date, party, rujukan: [{ jenis, nomor: nomor ?? '-', jumlah: money(doc.grandTotal.toString()) }],
  fixed: doc.items.map((i) => [i.inventoryItemId ?? i.serviceItemId ?? i.itemName, i.unit, i.quantity.toString(), (i.rate ?? i.estimatedRate)?.toString()]),
};

/** What the approver reads of a payment request is only for who may open it. */
async function assertMayRead({ args, requester }: FamilyInput): Promise<void> {
  const pr = await prisma.paymentRequest.findUnique({ ...byId(String(args.id)), include: { type: { select: { kind: true } } } });
  if (!pr || !canViewRequest(pr, await paymentRequestViewer({ userId: requester.id, role: requester.role }))) throw refused();
}

const paymentRequest = (posted: (pr: Prisma.PaymentRequestGetPayload<{ include: { party: typeof PARTY } }>) => Promise<Pick<Doc, 'value' | 'date' | 'fixed'>> | Pick<Doc, 'value' | 'date' | 'fixed'>): Load => async (id) => {
  const pr = await prisma.paymentRequest.findUnique({ ...byId(id), include: { party: PARTY } });
  return pr && { status: pr.status, party: pr.party, ...(await posted(pr)), rujukan: [{ jenis: 'Pengajuan Pembayaran', nomor: pr.number, jumlah: money(pr.totalAmount.toString()) }] };
};

const LOADERS: Readonly<Record<string, Load>> = {
  pay_cancel: payment('Receive', 'Pay', 'CustomerRefund', 'VendorRefund'),
  pay_rest_decision_cancel: async (id) => {
    const d = await prisma.paymentRestDecision.findUnique({ ...byId(id), include: { payment: { select: { paymentNumber: true, party: PARTY } }, resultPayment: { select: { paymentNumber: true } } } });
    return d && {
      status: statusOf(d.cancelledAt !== null), date: d.decidedAt, party: d.payment.party, value: d.decision === 'leave' ? null : d.amount, fixed: d.decision,
      rujukan: [
        { jenis: 'Pembayaran', nomor: d.payment.paymentNumber, jumlah: money(d.amount.toString()) }, ...(d.resultPayment ? [{ jenis: 'Hasil keputusan', nomor: d.resultPayment.paymentNumber }] : []),
      ],
    };
  },
  cdep_cancel: payment('CustomerDeposit'),
  vdep_cancel: payment('VendorDeposit'),
  cdep_refund_payment_cancel: payment('CustomerDepositRefund'),
  vdep_refund_payment_cancel: payment('VendorDepositRefund'),
  cdep_refund_cancel: refundJournal('customer'),
  vdep_refund_cancel: refundJournal('vendor'),
  cdep_apply_cancel: async (id) => {
    const a = await prisma.customerDepositApplication.findUnique({ ...byId(id), include: { depositPayment: DEPOSIT, salesInvoice: { select: { invoiceNumber: true } } } });
    return a && applied(a, a.salesInvoice.invoiceNumber);
  },
  vdep_apply_cancel: async (id) => {
    const a = await prisma.vendorDepositApplication.findUnique({ ...byId(id), include: { depositPayment: DEPOSIT, purchaseInvoice: { select: { invoiceNumber: true } } } });
    return a && applied(a, a.purchaseInvoice.invoiceNumber);
  },
  je_cancel: async (id) => {
    const j = await prisma.journalEntry.findUnique({ ...byId(id), include: { items: { orderBy: { id: 'asc' } } } });
    if (!j) return null;
    const { lines } = await journalSummary(j.items.map((i) => ({ ...i, debit: i.debit.toString(), credit: i.credit.toString() })));
    return { ...j, value: debits([j]), lines };
  },
  si_cancel: async (id) => {
    const d = await prisma.salesInvoice.findUnique({ ...byId(id), include: { customer: PARTY } });
    return d && { ...d, party: d.customer, value: d.grandTotal };
  },
  pi_cancel: async (id) => {
    const d = await prisma.purchaseInvoice.findUnique({ ...byId(id), include: { supplier: PARTY } });
    return d && { ...d, party: d.supplier, value: d.grandTotal };
  },
  sret_cancel: async (id) => {
    const d = await prisma.salesReturn.findUnique({ ...byId(id), include: { customer: PARTY, salesInvoice: { select: { invoiceNumber: true } }, deliveryOrder: { select: { doNumber: true } } } });
    if (!d?.deliveryOrder) return d && { ...d, party: d.customer, value: d.totalReturn, rujukan: d.salesInvoice ? [{ jenis: 'Invoice', nomor: d.salesInvoice.invoiceNumber }] : [] };
    // Goods back before their Invoice: no receivable, only the cost its journal put back.
    const booked = await prisma.journalEntry.findMany({
      where: { entryNumber: { in: [`JV-${d.returnNumber}`, `JV-COGS-${d.returnNumber}`] }, status: { not: 'Cancelled' } }, select: { items: { select: { debit: true } } },
    });
    return { ...d, party: d.customer, value: booked.length > 0 ? debits(booked) : null, rujukan: [{ jenis: 'Surat Jalan', nomor: d.deliveryOrder.doNumber }] };
  },
  pret_cancel: async (id) => {
    const d = await prisma.purchaseReturn.findUnique({ ...byId(id), include: { supplier: PARTY, items: GOODS } });
    return d && { ...d, party: d.supplier, value: sum([d.apReducedAmount, d.accrualReducedAmount, d.creditCreatedAmount].map(String)), efekStok: 'masuk', ...(await goods(d.items)) };
  },
  gr_cancel: async (id) => {
    const d = await prisma.goodsReceipt.findUnique({ ...byId(id), include: { supplier: PARTY, items: { include: { warehouse: PARTY, stockMovement: { select: { totalValue: true } } }, orderBy } } });
    return d && {
      ...d, party: d.supplier, efekStok: 'keluar', ...(await goods(d.items)),
      value: d.isCustomerOwned ? null : sum(d.items.map((i) => (i.stockMovement?.totalValue ?? 0).toString())),
    };
  },
  do_cancel: async (id) => {
    const d = await prisma.deliveryOrder.findUnique({ ...byId(id), include: { customer: PARTY, items: GOODS, cogsJournal: { select: { items: { select: { debit: true } } } } } });
    // The cost it took out of stock comes back; a note from before that cost was posted with it has none.
    return d && { ...d, party: d.customer, value: d.cogsJournal && debits([d.cogsJournal]), efekStok: 'masuk', ...(await goods(d.items)) };
  },
  tdn_cancel: async (id) => {
    const d = await getTemporaryNote(prisma, id);
    return d && { status: d.status, date: d.date, party: { id: d.partyId, name: d.customerName }, rujukan: [{ jenis: 'Surat Jalan Sementara', nomor: d.number }], ...(await goods(d.items)) };
  },
  stf_cancel: async (id) => {
    const d = await prisma.stockTransfer.findUnique({ ...byId(id), include: { items: { include: { item: STOCK_ITEM }, orderBy } } });
    return d && { ...d, lines: d.items.map((i) => stockGoods(i.item, i.quantity)) };
  },
  opn_cancel: async (id) => {
    const d = await prisma.stockOpname.findUnique({ ...byId(id), include: { warehouse: PARTY, items: { include: { item: STOCK_ITEM }, orderBy } } });
    const lines = d?.items.filter((i) => !i.difference.isZero()).map((i): SummaryLine => ({
      // The reversal: what was found too much goes out again.
      ...stockGoods(i.item, i.difference.abs()), arah: i.difference.gt(0) ? 'keluar' : 'masuk', gudang: d.warehouse ? oneLine(d.warehouse.name) : undefined, jumlah: money(i.totalValue.toString()),
    }));
    return d && { ...d, value: sum(d.items.map((i) => i.totalValue.toString())), lines };
  },
  inv_mov_cancel: async (id) => {
    const m = await prisma.stockMovement.findUnique({ ...byId(id), include: { item: STOCK_ITEM, warehouse: PARTY } });
    const wasIn = m?.movementType === 'In' || m?.movementType === 'AdjustmentIn';
    return m && {
      status: statusOf(m.isCancelled), date: m.date, value: m.totalValue, efekStok: wasIn ? 'keluar' : 'masuk', lines: [{ ...stockGoods(m.item, m.quantity), gudang: m.warehouse ? oneLine(m.warehouse.name) : undefined }],
    };
  },
  prod_run_cancel: async (id) => {
    const d = await prisma.productionRun.findUnique({ ...byId(id), include: { items: { include: { item: STOCK_ITEM }, orderBy } } });
    return d && {
      status: statusOf(d.isCancelled), date: d.date, value: debits(await findDocumentJournals(prisma, productionJournalBase(d.runNumber))),
      lines: d.items.map((i) => ({ ...stockGoods(i.item, i.quantity), arah: i.lineType === 'Input' ? 'masuk' as const : 'keluar' as const })),
      fixed: d.items.map((i) => [i.itemId, i.warehouseId]),
    };
  },
  pg_cancel: async (id) => {
    const g = await prisma.projectGuarantee.findUnique({ ...byId(id), include: { party: PARTY } });
    return g && { ...g, value: g.isOpening ? null : g.amount, rujukan: g.isOpening ? [{ jenis: 'Jaminan tanpa jurnal', nomor: g.guaranteeNumber, jumlah: money(g.amount.toString()) }] : [] };
  },
  pg_settlement_cancel: async (id) => {
    const s = await prisma.projectGuaranteeSettlement.findUnique({ ...byId(id), include: { guarantee: { select: { guaranteeNumber: true, party: PARTY } } } });
    return s && { status: statusOf(s.isCancelled), date: s.date, party: s.guarantee.party, value: s.returnAmount.plus(s.forfeitAmount), rujukan: [{ jenis: 'Uang jaminan', nomor: s.guarantee.guaranteeNumber }] };
  },
  fa_dispose_cancel: async (id) => {
    const a = await prisma.fixedAsset.findUnique({ ...byId(id), include: { disposalJournalEntry: { include: { items: true } }, buyerParty: PARTY } });
    return a?.disposalJournalEntry ? { ...a.disposalJournalEntry, party: a.buyerParty, value: debits([a.disposalJournalEntry]) } : null;
  },
  fa_cancel_registration: async (id) => {
    const a = await prisma.fixedAsset.findUnique({ ...byId(id), include: { acquisitionJournalEntry: { select: { sourceKey: true } } } });
    // Only the journal the registration itself made is taken back.
    const own = a?.acquisitionJournalEntry?.sourceKey === (a && sourceKeys.assetAcquisition(a.id));
    return a && { status: a.status, date: a.acquisitionDate, value: own ? a.acquisitionCost : null };
  },
  fa_depreciation_cancel: depreciationEntry,
  po_cancel: async (id) => {
    const d = await prisma.purchaseOrder.findUnique({ ...byId(id), include: { supplier: PARTY, items: { orderBy } } });
    return offer(d, d?.supplier, 'PO', d?.poNumber);
  },
  so_cancel: async (id) => {
    const d = await prisma.salesOrder.findUnique({ ...byId(id), include: { customer: PARTY, items: { orderBy } } });
    return offer(d, d?.customer, 'Sales Order', d?.soNumber);
  },
  quot_cancel: async (id) => {
    const d = await prisma.quotation.findUnique({ ...byId(id), include: { customer: PARTY, items: { orderBy } } });
    return offer(d, d?.customer, 'Penawaran', d?.quotationNumber);
  },
  proforma_cancel: async (id) => {
    const d = await prisma.proformaInvoice.findUnique({ ...byId(id), include: { customer: PARTY, items: { orderBy } } });
    return offer(d, d?.customer, 'Proforma Invoice', d?.proformaNumber);
  },
  payreq_cancel: paymentRequest(async (pr) => {
    // A reimbursement whose expense was booked when it was approved: the cancel voids those journals.
    const booked = await activeAccrualJournals(prisma, pr.id);
    return { date: pr.createdAt, value: booked.length > 0 ? debits(booked) : null, fixed: booked.map((j) => j.id) };
  }),
  payreq_cancel_payment: paymentRequest((pr) => ({ date: pr.paymentDate ?? pr.createdAt, value: pr.totalAmount })),
  payreq_settlement_cancel_posting: paymentRequest(async (pr) => ({ date: pr.settlementDate ?? pr.createdAt, value: debits(await activeSettlementJournals(prisma, pr)) })),
};

const GONE: ReadonlySet<string> = new Set(['Cancelled', 'CANCELLED', 'Dibatalkan']);

const cancelled = (load: Load): BoundFamily['read'] => async ({ args }): Promise<BoundSummary> => {
  const doc = await load(String(args.id), args);
  if (!doc || GONE.has(doc.status)) throw refused();
  const { value, party, date, rujukan, lines, efekStok, states = [], warnings = [], fixed = null } = doc;
  const minus = String(args.allowNegativeStock) === 'true';
  return {
    ...(value === undefined || value === null ? { state: 'tanpa_nilai' } : { state: 'rupiah', total: new Decimal(value.toString()) }),
    ...(party ? { pihak: oneLine(party.name) } : {}), tanggal: businessDay(date), ...(rujukan?.length ? { rujukan } : {}), lines, ...(efekStok ? { efekStok } : {}),
    warnings: [...warnings, ...(minus ? ['stok_minus' as const] : [])], fixed: [party?.id ?? null, fixed], states: [...states, 'allowNegativeStock'],
  };
};

export const CANCEL_FAMILIES: Readonly<Record<string, BoundFamily>> = Object.fromEntries(
  Object.entries(LOADERS).map(([tool, load]) => [tool, { read: cancelled(load), ...(tool.startsWith('payreq_') ? { mayRead: assertMayRead } : {}) }]),
);
