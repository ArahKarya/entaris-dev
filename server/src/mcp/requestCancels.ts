// Summaries of the tools that cancel a document (requestFamilyTable.ts): party, day, lines and the value that
// is taken back, as the document has them now. A document without a journal has no value.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { findDocumentJournals } from '../services/ledger/cancelJournals';
import { sourceKeys } from '../services/ledger/journalSource';
import { activeSettlementJournals } from '../services/paymentRequestJournals';
import { canViewRequest } from '../services/paymentRequestRules';
import { paymentRequestViewer } from '../services/paymentRequestViewer';
import { productionJournalBase } from '../services/production/productionPosting';
import { getTemporaryNote } from '../services/temporaryDeliveryNote';
import { businessDay } from '../utils/periodGuard';
import { journalSummary, money, oneLine, qtyText, refused, sum, text, type FamilyInput } from './requestFamilies';
import type { BoundFamily, BoundSummary } from './requestFamilyTable';
import type { SummaryLine } from './requestSummary';

type Amount = { toString(): string };
interface Doc extends Partial<Pick<BoundSummary, 'rujukan' | 'lines' | 'efekStok' | 'states'>> {
  status: string;
  date: Date;
  party?: { name: string } | null;
  /** What the cancel takes back; absent when no journal is behind it. */
  value?: Amount | null;
}
type Load = (id: string, args: Record<string, unknown>) => Promise<Doc | null>;

const PARTY = { select: { name: true } } as const;
const byId = (id: string) => ({ where: { id } });
const statusOf = (isCancelled: boolean): string => (isCancelled ? 'Cancelled' : 'Submitted');
const debits = (journals: readonly { items: readonly { debit: Amount }[] }[]): Decimal => sum(journals.flatMap((j) => j.items.map((i) => i.debit.toString())));

/** Goods of a document; the name is the one on the document, which somebody typed. */
const typedGoods = (items: readonly { itemName: string; unit: string; quantity: Amount; warehouse?: { name: string } | null }[]): SummaryLine[] =>
  items.map((i) => ({ qty: qtyText(i.quantity.toString()), satuan: oneLine(i.unit), gudang: i.warehouse ? oneLine(i.warehouse.name) : undefined, teks: text(i.itemName) }));

const GOODS = { select: { itemName: true, unit: true, quantity: true, warehouse: PARTY } } as const;
const STOCK_ITEM = { select: { name: true, unit: true } } as const;
const stockGoods = (item: { name: string; unit: string }, quantity: Amount): SummaryLine => ({ nama: oneLine(item.name), satuan: oneLine(item.unit), qty: qtyText(quantity.toString()) });

const payment: Load = async (id) => {
  const p = await prisma.payment.findUnique({ ...byId(id), include: { party: PARTY, allocations: { where: { isCancelled: false }, select: { invoiceId: true, allocatedAmount: true } } } });
  if (!p) return null;
  const query = { where: { id: { in: p.allocations.map((a) => a.invoiceId) } }, select: { id: true, invoiceNumber: true } } as const;
  const numbers = new Map([...(await prisma.salesInvoice.findMany(query)), ...(await prisma.purchaseInvoice.findMany(query))].map((i) => [i.id, i.invoiceNumber]));
  return { ...p, value: p.amount, rujukan: p.allocations.map((a) => ({ jenis: 'Invoice', nomor: numbers.get(a.invoiceId) ?? '-', jumlah: money(a.allocatedAmount.toString()) })) };
};

const applied = (a: { isCancelled: boolean; appliedAt: Date; appliedAmount: Amount; depositPayment: { paymentNumber: string; party: { name: string } } }, invoiceNumber: string): Doc => ({
  status: statusOf(a.isCancelled), date: a.appliedAt, party: a.depositPayment.party, value: a.appliedAmount,
  rujukan: [{ jenis: 'Uang muka', nomor: a.depositPayment.paymentNumber }, { jenis: 'Invoice', nomor: invoiceNumber }],
});
const DEPOSIT = { select: { paymentNumber: true, party: PARTY } } as const;

/** A refund by its journal, of the deposit in the path. */
const refundJournal: Load = async (id, args) => {
  const [deposit, journal] = await Promise.all([
    prisma.payment.findUnique({ ...byId(id), select: { paymentNumber: true, party: PARTY } }), prisma.journalEntry.findUnique({ ...byId(String(args.journalId)), include: { items: true } }),
  ]);
  return deposit && journal && {
    ...journal, party: deposit.party, value: debits([journal]), rujukan: [{ jenis: 'Uang muka', nomor: deposit.paymentNumber }, { jenis: 'Jurnal', nomor: journal.entryNumber }], states: ['journalId'],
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

/** Quotation, Proforma Invoice, Sales Order and Purchase Order: nothing was posted, so their total is only named. */
const offer = (doc: { status: string; date: Date; grandTotal: Amount } | null, party: { name: string } | null | undefined, jenis: string, nomor: string | undefined): Doc | null =>
  doc && { ...doc, party, rujukan: [{ jenis, nomor: nomor ?? '-', jumlah: money(doc.grandTotal.toString()) }] };

/** What the approver reads of a payment request is only for who may open it. */
async function assertMayRead({ args, requester }: FamilyInput): Promise<void> {
  const pr = await prisma.paymentRequest.findUnique({ ...byId(String(args.id)), include: { type: { select: { kind: true } } } });
  if (!pr || !canViewRequest(pr, await paymentRequestViewer({ userId: requester.id, role: requester.role }))) throw refused();
}

const paymentRequest = (posted: (pr: Prisma.PaymentRequestGetPayload<{ include: { party: typeof PARTY } }>) => Promise<Pick<Doc, 'value' | 'date'>> | Pick<Doc, 'value' | 'date'>): Load => async (id) => {
  const pr = await prisma.paymentRequest.findUnique({ ...byId(id), include: { party: PARTY } });
  return pr && { status: pr.status, party: pr.party, ...(await posted(pr)), rujukan: [{ jenis: 'Pengajuan Pembayaran', nomor: pr.number, jumlah: money(pr.totalAmount.toString()) }] };
};

const LOADERS: Readonly<Record<string, Load>> = {
  pay_cancel: payment,
  cdep_cancel: payment,
  vdep_cancel: payment,
  cdep_refund_payment_cancel: payment,
  vdep_refund_payment_cancel: payment,
  cdep_refund_cancel: refundJournal,
  vdep_refund_cancel: refundJournal,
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
    const d = await prisma.salesReturn.findUnique({ ...byId(id), include: { customer: PARTY, salesInvoice: { select: { invoiceNumber: true } } } });
    return d && { ...d, party: d.customer, value: d.totalReturn, rujukan: [{ jenis: 'Invoice', nomor: d.salesInvoice.invoiceNumber }] };
  },
  pret_cancel: async (id) => {
    const d = await prisma.purchaseReturn.findUnique({ ...byId(id), include: { supplier: PARTY, items: GOODS } });
    return d && { ...d, party: d.supplier, value: sum([d.apReducedAmount, d.accrualReducedAmount, d.creditCreatedAmount].map(String)), efekStok: 'masuk', lines: typedGoods(d.items) };
  },
  gr_cancel: async (id) => {
    const d = await prisma.goodsReceipt.findUnique({ ...byId(id), include: { supplier: PARTY, items: { include: { warehouse: PARTY, stockMovement: { select: { totalValue: true } } } } } });
    return d && {
      ...d, party: d.supplier, efekStok: 'keluar', lines: typedGoods(d.items),
      value: d.isCustomerOwned ? null : sum(d.items.map((i) => (i.stockMovement?.totalValue ?? 0).toString())),
    };
  },
  do_cancel: async (id) => {
    const d = await prisma.deliveryOrder.findUnique({ ...byId(id), include: { customer: PARTY, items: GOODS } });
    return d && { ...d, party: d.customer, efekStok: 'masuk', lines: typedGoods(d.items) };
  },
  tdn_cancel: async (id) => {
    const d = await getTemporaryNote(prisma, id);
    return d && { status: d.status, date: d.date, party: { name: d.customerName }, rujukan: [{ jenis: 'Surat Jalan Sementara', nomor: d.number }], lines: typedGoods(d.items) };
  },
  stf_cancel: async (id) => {
    const d = await prisma.stockTransfer.findUnique({ ...byId(id), include: { items: { include: { item: STOCK_ITEM } } } });
    return d && { ...d, lines: d.items.map((i) => stockGoods(i.item, i.quantity)) };
  },
  opn_cancel: async (id) => {
    const d = await prisma.stockOpname.findUnique({ ...byId(id), include: { warehouse: PARTY, items: { include: { item: STOCK_ITEM } } } });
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
    const d = await prisma.productionRun.findUnique({ ...byId(id), include: { items: { include: { item: STOCK_ITEM } } } });
    return d && {
      status: statusOf(d.isCancelled), date: d.date, value: debits(await findDocumentJournals(prisma, productionJournalBase(d.runNumber))),
      lines: d.items.map((i) => ({ ...stockGoods(i.item, i.quantity), arah: i.lineType === 'Input' ? 'masuk' as const : 'keluar' as const })),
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
    const d = await prisma.purchaseOrder.findUnique({ ...byId(id), include: { supplier: PARTY } });
    return offer(d, d?.supplier, 'PO', d?.poNumber);
  },
  so_cancel: async (id) => {
    const d = await prisma.salesOrder.findUnique({ ...byId(id), include: { customer: PARTY } });
    return offer(d, d?.customer, 'Sales Order', d?.soNumber);
  },
  quot_cancel: async (id) => {
    const d = await prisma.quotation.findUnique({ ...byId(id), include: { customer: PARTY } });
    return offer(d, d?.customer, 'Penawaran', d?.quotationNumber);
  },
  proforma_cancel: async (id) => {
    const d = await prisma.proformaInvoice.findUnique({ ...byId(id), include: { customer: PARTY } });
    return offer(d, d?.customer, 'Proforma Invoice', d?.proformaNumber);
  },
  payreq_cancel: paymentRequest((pr) => ({ date: pr.createdAt })),
  payreq_cancel_payment: paymentRequest((pr) => ({ date: pr.paymentDate ?? pr.createdAt, value: pr.totalAmount })),
  payreq_settlement_cancel_posting: paymentRequest(async (pr) => ({ date: pr.settlementDate ?? pr.createdAt, value: debits(await activeSettlementJournals(prisma, pr)) })),
};

const GONE: ReadonlySet<string> = new Set(['Cancelled', 'CANCELLED', 'Dibatalkan']);

const cancelled = (load: Load): BoundFamily['read'] => async ({ args }): Promise<BoundSummary> => {
  const doc = await load(String(args.id), args);
  if (!doc || GONE.has(doc.status)) throw refused();
  const { value, party, date, rujukan, lines, efekStok, states = [] } = doc;
  const minus = String(args.allowNegativeStock) === 'true';
  return {
    ...(value === undefined || value === null ? { state: 'tanpa_nilai' } : { state: 'rupiah', total: new Decimal(value.toString()) }),
    ...(party ? { pihak: oneLine(party.name) } : {}), tanggal: businessDay(date), ...(rujukan?.length ? { rujukan } : {}), lines, ...(efekStok ? { efekStok } : {}),
    warnings: minus ? ['stok_minus'] : [], states: [...states, 'allowNegativeStock'],
  };
};

export const CANCEL_FAMILIES: Readonly<Record<string, BoundFamily>> = Object.fromEntries(
  Object.entries(LOADERS).map(([tool, load]) => [tool, { read: cancelled(load), ...(tool.startsWith('payreq_') ? { mayRead: assertMayRead } : {}) }]),
);
