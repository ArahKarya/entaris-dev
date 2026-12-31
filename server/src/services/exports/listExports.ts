/**
 * What each list writes to its Excel file: every row that matches the filters of the screen, in the
 * order of the screen, with the columns the browser used to write. The routes parse the filters with the
 * functions of the list itself and mount next to it, so the same rights apply.
 */
import { Prisma, type PaymentRequest } from '@prisma/client';
import { advanceAgeDays, SETTLEMENT_OVERDUE_DAYS } from '../paymentRequestSettlementRules';
import { cashLedgerPage, type CashLedgerFilter, type CashLedgerRow, type CashLedgerSortField } from '../paymentList';
import type { ScheduleRow } from '../reports/agingViews';
import type { AgingSide } from '../reports/agingAsOf';
import type { SortSpec } from '../../utils/listQuery';
import { startOfBusinessDay } from '../../utils/businessDate';
import type { Language } from '../../utils/language';
import { sumMoney } from '../../utils/sumMoney';
import { offsetPages, type Cell, type ExcelExport, type Pages, type Row } from './excelFile';
import { auditActionText, auditDocumentNumber, auditEntityText } from './auditText';
import { dateText, exportText, fillText, labelOf } from './exportText';

type DecimalLike = Prisma.Decimal | number | string | null | undefined;
const num = (v: DecimalLike): number => Number(v ?? 0);
/** A quantity or percentage that may be missing on the line. */
const optional = (v: DecimalLike): Cell => (v === null || v === undefined ? '' : Number(v));

/** Reads the cash ledger in larger pages: each one runs the whole union again. */
const CASH_PAGE_SIZE = 5_000;

async function* mapPages<T>(pages: Pages<T>, toRows: (item: T) => readonly Row[]): Pages<Row> {
  for await (const page of pages) yield page.flatMap(toRows);
}

export function cashLedgerExport(filter: CashLedgerFilter, sort: SortSpec<CashLedgerSortField>, lang: Language): ExcelExport {
  const x = exportText(lang).cash;
  const { date } = dateText(lang);
  const toRow = (r: CashLedgerRow): Row => [
    date(r.date), r.number, x.sources[r.source], labelOf(x.kinds, r.kind), x.directions[r.direction], r.partyName ?? '',
    r.accountName ? `${r.accountNumber ?? ''} ${r.accountName}`.trim() : '', r.notes ?? '', r.memo ?? '',
    r.direction === 'in' ? r.amount : '', r.direction === 'out' ? r.amount : '', labelOf(x.statuses, r.status),
  ];
  return {
    fileName: 'cash-ledger',
    headers: [x.date, x.number, x.source, x.type, x.direction, x.party, x.account, x.notes, x.reference, x.in, x.out, x.status],
    rows: (tx) => mapPages(offsetPages((skip, take) => cashLedgerPage(tx, filter, sort, { skip, take }), CASH_PAGE_SIZE), (r) => [toRow(r)]),
  };
}

interface SettledInvoice { status: string; grandTotal: DecimalLike; outstanding: DecimalLike }

/** Paid on an invoice: returns and adjustments also lower what is left, and a cancelled one has no payment. */
const amountPaid = (inv: SettledInvoice, settledOtherwise: number): number =>
  inv.status === 'Cancelled' ? 0 : new Prisma.Decimal(String(inv.grandTotal)).sub(String(inv.outstanding)).sub(settledOtherwise).toDecimalPlaces(2).toNumber();

function invoiceStatusText(lang: Language, now: Date) {
  const text = exportText(lang);
  return (inv: SettledInvoice & { dueDate: Date | null }): string => {
    const label = labelOf(text.invoiceStatus, inv.status);
    return inv.dueDate && inv.dueDate < now && num(inv.outstanding) > 0 ? fillText(text.overdueStatus, label) : label;
  };
}

/** One row per line; a document without lines still gets one. */
const linesOf = <T>(items: readonly T[]): ReadonlyArray<T | null> => (items.length > 0 ? items : [null]);

export function salesInvoiceExport(where: Prisma.SalesInvoiceWhereInput, orderBy: Prisma.SalesInvoiceOrderByWithRelationInput[], lang: Language): ExcelExport {
  const x = exportText(lang).sales;
  const { date } = dateText(lang);
  const statusOf = invoiceStatusText(lang, new Date());
  return {
    fileName: 'sales-invoices',
    headers: [
      x.date, x.documentNumber, x.customer, x.phone, x.dueDate, x.itemType, x.productName, x.description, x.qty, x.unit, x.unitPrice, x.discountPct,
      x.vatPct, x.pphPct, x.itemSubtotal, x.invoiceTotal, x.paid, x.returned, x.arAdjustment, x.outstanding, x.status, x.notes,
    ],
    rows: (tx) => mapPages(offsetPages((skip, take) => tx.salesInvoice.findMany({
      where, orderBy, skip, take,
      include: {
        customer: { select: { name: true, phone: true } }, items: true,
        returns: { where: { status: { not: 'Cancelled' } }, select: { arReducedAmount: true } },
        arAdjustments: { where: { status: { not: 'Cancelled' } }, select: { amount: true } },
      },
    })), (inv) => {
      const returned = Number(sumMoney(inv.returns.map((r) => r.arReducedAmount)));
      const adjusted = Number(sumMoney(inv.arAdjustments.map((a) => a.amount)));
      return linesOf(inv.items).map((it): Row => [
        date(inv.date), inv.invoiceNumber, inv.customer?.name ?? '', inv.customer?.phone ?? '', date(inv.dueDate),
        it ? (it.itemType === 'service' ? x.service : x.product) : '', it?.itemName ?? '', it?.description ?? '',
        optional(it?.quantity), it?.unit ?? '', optional(it?.rate), it ? num(it.discount) : '', it ? num(it.taxPct) : '', it ? num(it.pphPct) : '',
        optional(it?.amount), num(inv.grandTotal), amountPaid(inv, returned + adjusted), returned, adjusted, num(inv.outstanding), statusOf(inv), inv.notes ?? '',
      ]);
    }),
  };
}

export function purchaseInvoiceExport(where: Prisma.PurchaseInvoiceWhereInput, orderBy: Prisma.PurchaseInvoiceOrderByWithRelationInput[], lang: Language): ExcelExport {
  const x = exportText(lang).purchase;
  const { date } = dateText(lang);
  const statusOf = invoiceStatusText(lang, new Date());
  return {
    fileName: 'purchase-invoices',
    headers: [
      x.date, x.documentNumber, x.supplier, x.phone, x.dueDate, x.productName, x.description, x.qty, x.unit, x.unitPrice, x.discountPct, x.vatPct,
      x.vatTreatment, x.vatCredited, x.pphPct, x.itemDeduction, x.itemSubtotal, x.quality, x.refraction, x.truckWeight, x.receivedWeight, x.vehicleNo, x.invoiceTotal, x.paid,
      x.returned, x.outstanding, x.status, x.notes,
    ],
    rows: (tx) => mapPages(offsetPages((skip, take) => tx.purchaseInvoice.findMany({
      where, orderBy, skip, take,
      include: {
        supplier: { select: { name: true, phone: true } }, items: true,
        returns: { where: { status: { not: 'Cancelled' } }, select: { apReducedAmount: true } },
      },
    })), (inv) => {
      const returned = Number(sumMoney(inv.returns.map((r) => r.apReducedAmount)));
      return linesOf(inv.items).map((it): Row => [
        date(inv.date), inv.invoiceNumber, inv.supplier?.name ?? '', inv.supplier?.phone ?? '', date(inv.dueDate), it?.itemName ?? '', it?.description ?? '',
        optional(it?.quantity), it?.unit ?? '', optional(it?.rate), it ? num(it.discount) : '', it ? num(it.taxPct) : '',
        fillText(labelOf(x.treatments, it?.vatTreatment), num(it?.vatSharePct)), it ? num(it.vatCredited) : '', it ? num(it.pphPct) : '',
        it ? num(it.potonganItem) : '', optional(it?.amount), it?.kualitas ?? '', optional(it?.refaksi), optional(it?.timbanganTruk),
        optional(it?.timbanganDiterima), it?.nomorMobil ?? '', num(inv.grandTotal), amountPaid(inv, returned), returned, num(inv.outstanding),
        statusOf(inv), inv.notes ?? '',
      ]);
    }),
  };
}

export function quotationExport(where: Prisma.QuotationWhereInput, orderBy: Prisma.QuotationOrderByWithRelationInput[], lang: Language): ExcelExport {
  const x = exportText(lang).quotation;
  const { date } = dateText(lang);
  return {
    fileName: 'quotations',
    headers: [
      x.number, x.date, x.validUntil, x.customer, x.status, x.productName, x.qty, x.unit, x.unitPrice, x.discountPct, x.vatPct, x.pphPct,
      x.itemSubtotal, x.grandTotal, x.salesInvoice, x.notes,
    ],
    rows: (tx) => mapPages(offsetPages((skip, take) => tx.quotation.findMany({
      where, orderBy, skip, take,
      include: { customer: { select: { name: true } }, items: true, salesInvoice: { select: { invoiceNumber: true } } },
    })), (q) => linesOf(q.items).map((it): Row => [
      q.quotationNumber, date(q.date), date(q.validUntil), q.customer?.name ?? '', labelOf(x.statuses, q.status), it?.itemName ?? '',
      optional(it?.quantity), it?.unit ?? '', optional(it?.rate), it ? num(it.discount) : '', it ? num(it.taxPct) : '', it ? num(it.pphPct) : '',
      optional(it?.amount), num(q.grandTotal), q.salesInvoice?.invoiceNumber ?? '', q.notes ?? '',
    ])),
  };
}

/** Field names as headers, so the file can be imported again. */
export function partyExport(where: Prisma.PartyWhereInput, orderBy: Prisma.PartyOrderByWithRelationInput[]): ExcelExport {
  return {
    fileName: 'parties',
    headers: ['name', 'partyType', 'phone', 'email', 'address', 'taxId', 'outstandingAmount', 'depositBalance', 'customerDepositBalance'],
    rows: (tx) => mapPages(offsetPages((skip, take) => tx.party.findMany({ where, orderBy, skip, take })), (p): Row[] => [[
      p.name, p.partyType, p.phone ?? '', p.email ?? '', p.address ?? '', p.taxId ?? '',
      num(p.outstandingAmount), num(p.depositBalance), num(p.customerDepositBalance),
    ]]),
  };
}

export interface ItemExportRow {
  code: string; name: string; unit: string; category: string | null; description: string | null; currentStock: DecimalLike; minimumStock: DecimalLike;
}

/** Stock items are sorted in memory by their list, so the rows come in ready. Import headers, like partyExport. */
export function itemExport(items: readonly ItemExportRow[]): ExcelExport {
  return {
    fileName: 'items',
    headers: ['code', 'name', 'unit', 'category', 'description', 'currentStock', 'minimumStock', 'openingQty', 'openingPrice'],
    rows: () => mapPages(offsetPages(async (skip, take) => items.slice(skip, skip + take)), (i): Row[] => [[
      i.code, i.name, i.unit, i.category ?? '', i.description ?? '', num(i.currentStock), num(i.minimumStock), '', '',
    ]]),
  };
}

const PAYMENT_REQUEST_SELECT = {
  number: true, createdAt: true, purpose: true, payeeName: true, neededBy: true, totalAmount: true, status: true, paidAt: true, paymentDate: true,
  settlementStatus: true, requester: { select: { fullName: true } }, type: { select: { name: true } },
} satisfies Prisma.PaymentRequestSelect;
type PaymentRequestRow = Pick<PaymentRequest, 'number' | 'createdAt' | 'purpose' | 'payeeName' | 'neededBy' | 'totalAmount' | 'status' | 'paidAt' | 'paymentDate' | 'settlementStatus'>
  & { requester: { fullName: string }; type: { name: string } };

export function paymentRequestExport(
  where: Prisma.PaymentRequestWhereInput, orderBy: Prisma.PaymentRequestOrderByWithRelationInput[], advances: boolean, lang: Language,
): ExcelExport {
  const text = exportText(lang);
  const x = text.paymentRequest;
  const { date } = dateText(lang);
  const requestRow = (r: PaymentRequestRow): Row => [
    r.number, date(r.createdAt), r.requester.fullName, r.type.name, r.purpose, r.payeeName, date(r.neededBy), num(r.totalAmount),
    labelOf(x.statuses, r.status), date(r.paidAt),
  ];
  const advanceRow = (r: PaymentRequestRow): Row => {
    const age = advanceAgeDays(r.paymentDate);
    return [
      r.requester.fullName, r.number, r.type.name, r.purpose, num(r.totalAmount), date(r.paymentDate), age,
      age > SETTLEMENT_OVERDUE_DAYS ? text.yes : text.no, labelOf(x.settlementStatuses, r.settlementStatus),
    ];
  };
  return {
    fileName: advances ? 'employee-advances' : 'payment-requests',
    headers: advances
      ? [x.requester, x.number, x.type, x.purpose, x.advanceAmount, x.paidAt, x.age, fillText(x.overdue, SETTLEMENT_OVERDUE_DAYS), x.settlementStatus]
      : [x.number, x.date, x.requester, x.type, x.purpose, x.payee, x.neededBy, x.total, x.status, x.paidAt],
    rows: (tx) => mapPages(
      offsetPages((skip, take) => tx.paymentRequest.findMany({ where, orderBy, skip, take, select: PAYMENT_REQUEST_SELECT })),
      (r) => [advances ? advanceRow(r) : requestRow(r)],
    ),
  };
}

export function auditLogExport(where: Prisma.AuditLogWhereInput, orderBy: Prisma.AuditLogOrderByWithRelationInput[], lang: Language): ExcelExport {
  const x = exportText(lang).audit;
  const { dateTime } = dateText(lang);
  const json = (v: Prisma.JsonValue): string => (v ? JSON.stringify(v) : '—');
  return {
    fileName: 'audit-trail',
    headers: [x.time, x.user, x.email, x.action, x.actionCode, x.entity, x.documentNumber, x.entityId, x.ipAddress, x.oldValues, x.newValues],
    rows: (tx) => mapPages(offsetPages((skip, take) => tx.auditLog.findMany({
      where, orderBy, skip, take, include: { user: { select: { fullName: true, email: true } } },
    })), (l): Row[] => [[
      dateTime(l.createdAt), l.user?.fullName ?? '—', l.user?.email ?? '—', auditActionText(lang, l.action), l.action, auditEntityText(lang, l.entityType),
      auditDocumentNumber(l) ?? '—', l.entityId, l.ipAddress ?? '—', json(l.oldValues), json(l.newValues),
    ]]),
  };
}

export function scheduleExport(rows: readonly ScheduleRow[], side: AgingSide, lang: Language): ExcelExport {
  const x = exportText(lang).schedule;
  const { date } = dateText(lang);
  const day = (d: string | null) => (d ? date(startOfBusinessDay(d)) : '');
  return {
    fileName: side === 'RECEIVABLE' ? 'receivable-schedule' : 'payable-schedule',
    headers: [x.number, side === 'RECEIVABLE' ? x.customer : x.supplier, x.date, x.dueDate, x.invoiceTotal, x.outstanding, x.daysLeft, x.status],
    rows: () => mapPages(offsetPages(async (skip, take) => rows.slice(skip, skip + take)), (r): Row[] => [[
      r.invoiceNumber, r.partyName, day(r.date), day(r.dueDate), r.grandTotal, r.outstanding, r.daysUntilDue, x.statuses[r.status],
    ]]),
  };
}



const FIXED_ASSET_INCLUDE = {
  assetAccount: { select: { accountNumber: true, name: true } },
  depreciationAccount: { select: { accountNumber: true, name: true } },
  accumulatedDepAccount: { select: { accountNumber: true, name: true } },
} satisfies Prisma.FixedAssetInclude;

/** Field names as headers, the columns the register file always had first. */
export function fixedAssetExport(where: Prisma.FixedAssetWhereInput, orderBy: Prisma.FixedAssetOrderByWithRelationInput[]): ExcelExport {
  // Empty for an asset without depreciation, which has no depreciation accounts.
  const account = (a: { accountNumber: string; name: string } | null): string => (a ? `${a.accountNumber} ${a.name}` : '');
  return {
    fileName: 'fixed-assets',
    headers: [
      'asset_number', 'name', 'category', 'description', 'acquisition_date', 'acquisition_cost', 'useful_life_months', 'salvage_value',
      'accumulated_depreciation', 'book_value', 'status', 'asset_account', 'depreciation_account', 'accumulated_dep_account', 'acquisition_source',
      'depreciation_start', 'purchase_price', 'vat_pct', 'vat_amount', 'vat_treatment', 'vat_credited',
    ],
    rows: (tx) => mapPages(offsetPages((skip, take) => tx.fixedAsset.findMany({ where, orderBy, skip, take, include: FIXED_ASSET_INCLUDE })), (a): Row[] => [[
      a.assetNumber, a.name, a.category, a.description ?? '', a.acquisitionDate.toISOString().slice(0, 10), num(a.acquisitionCost), a.usefulLifeMonths,
      num(a.salvageValue), num(a.accumulatedDepreciation), num(a.bookValue), a.status, account(a.assetAccount), account(a.depreciationAccount),
      account(a.accumulatedDepAccount), a.acquisitionSource, a.depreciationStart, optional(a.purchasePrice), optional(a.vatPct),
      num(a.vatAmount), a.vatTreatment ?? '', num(a.vatCredited),
    ]]),
  };
}
