// The daily families of requestSummary.ts: payment, goods receipt, sales invoice, delivery note, journal,
// cash book and paying a payment request. Every figure comes from the formula
// the tool's route posts with, and every name from the database. The other families are in requestStock.ts,
// requestFinance.ts and requestCancels.ts; requestFamilyTable.ts lists them all.

import Decimal from 'decimal.js';
import type { z } from 'zod';
import type { ToolDef } from '../ai/types';
import { prisma } from '../lib/prisma';
import { loadApprovalLookups, type AccountLabel } from '../services/approvalContextLookups';
import { dayString } from '../services/cashBookDraft';
import { isAdvanceRow } from '../services/cashBookEmployee';
import { isFreeGoodsNote } from '../services/deliveryCost';
import { estimateGoodsReceipt, type EstimatedReceiptLine } from '../services/goodsReceiptEstimate';
import { unconfirmedVendorBills } from '../services/paymentRequest/vendorBillDuplicate';
import { canViewRequest } from '../services/paymentRequestRules';
import { paymentRequestViewer } from '../services/paymentRequestViewer';
import { isOpeningDeposit } from '../services/paymentSubmit';
import { sameUnit } from '../services/purchasing/poPricing';
import { lineAmount, salesDocTotals } from '../services/salesDocTotals';
import { ownRevenueAccountId, ratedInvoiceItems } from '../services/salesInvoiceSubmit';
import { systemAccounts } from '../services/systemAccounts';
import { BusinessError } from '../utils/errors';
import { businessDay } from '../utils/periodGuard';
import {
  CreateDeliveryOrderSchema, CreateGoodsReceiptSchema, CreateJournalSchema, CreatePaymentSchema, CreateSalesInvoiceSchema, PaymentRequestPaySchema,
} from '../utils/schemas';
import { resolveWarehouseId } from '../utils/warehouseStock';
import { ArgsError, buildRequest } from './execute';
import { givenAwayValue } from './givenAwayValue';
import type { AmountState, Requester, RequestSummary, SummaryLine, WarningCode } from './requestSummary';

export interface FamilySummary extends Partial<Omit<RequestSummary, 'judul' | 'baris' | 'barisLain' | 'total' | 'kolom' | 'peringatan' | 'teksAgen'>> {
  state: AmountState;
  total?: Decimal;
  lines?: SummaryLine[];
  warnings?: WarningCode[];
  /** Arguments the summary states in full; describeRequest lists every other one by its name. */
  states?: string[];
}

export interface CallInput {
  tool: Pick<ToolDef, 'handler' | 'params'>;
  args: Record<string, unknown>;
}

/** Who asked is also who runs it once it is approved. */
export interface ReaderInput extends CallInput {
  requesterId: string;
}

export interface FamilyInput extends CallInput {
  /** What CONTENT_READERS read for this tool. */
  content: unknown;
  requester: Requester;
}

const MAX_TEXT = 200;
const MAX_PART = 100;

/** Free text on one line, without control characters, cut. */
export function oneLine(value: string, max: number = MAX_TEXT): string {
  const flat = value.slice(0, max * 4).replace(/[\p{C}\s]+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export const text = (...parts: (string | null | undefined)[]): string | undefined => oneLine(parts.filter(Boolean).join(' · ')) || undefined;
export const money = (v: Decimal.Value): string => new Decimal(v).toFixed(2);
export const qtyText = (v: Decimal.Value): string => new Decimal(v).toString();
export const sum = (values: readonly Decimal.Value[]): Decimal => values.reduce<Decimal>((total, v) => total.plus(v), new Decimal(0));
export const ids = (values: readonly (string | null | undefined)[]): string[] => [...new Set(values.filter((v): v is string => !!v))];

/** Its own route would refuse the request. Nobody reads this text: the summary only warns `tidak_lolos`. */
export const refused = (): BusinessError => new BusinessError('Isi permintaan tidak lolos pemeriksaan dan kemungkinan ditolak saat dijalankan.');

export type Family = (input: FamilyInput) => Promise<FamilySummary>;

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** The day a route posts on that reads its date with new Date(); undefined when it refuses it. */
export function postingDay(date: string): string | undefined {
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? undefined : businessDay(parsed);
}

/**
 * The summary with the day the document gets. new Date() takes more than dates: "2606-12-01 Jan" is a day
 * in January. Such a date says something else than it does, so the request has no known value.
 */
export const dated = <I extends CallInput, S extends FamilySummary>(family: (input: I) => Promise<S>) => async (input: I): Promise<S> => {
  const typed = String(input.args.date);
  const tanggal = postingDay(typed);
  if (!tanggal) throw new BusinessError('Format tanggal tidak valid.');
  const summary = { ...(await family(input)), tanggal };
  if (PLAIN_DATE.test(typed) && typed.startsWith(tanggal)) return summary;
  return { ...summary, state: 'tidak_diketahui', warnings: ['tanggal_tidak_baku', ...(summary.warnings ?? [])] };
};

/** The body as its route parses it, defaults and all. One it refuses is a BusinessError here too. */
export function parseBody<T>(schema: z.ZodType<T>, { tool, args }: CallInput): T {
  const parsed = schema.safeParse(buildRequest(tool as ToolDef, args).body ?? {});
  if (!parsed.success) throw new BusinessError(parsed.error.issues[0].message);
  return parsed.data;
}

export interface Names {
  party?: string;
  account: (id: string | null | undefined) => string | undefined;
  item: (id: string | null | undefined) => { nama: string; satuan: string } | undefined;
}

export async function namesOf(partyId: string | null | undefined, itemIds: readonly string[], accountIds: readonly string[]): Promise<Names> {
  const found = await loadApprovalLookups(prisma, { partyId, inputs: itemIds.map((itemId) => ({ itemId })), items: accountIds.map((accountId) => ({ accountId })) });
  const label = (a: AccountLabel | undefined) => a && oneLine(`${a.accountNumber} ${a.name}`);
  return {
    party: found.party ? oneLine(found.party.name) : undefined,
    account: (id) => (id ? label(found.accounts[id]) : undefined),
    item: (id) => (id && found.items[id] ? { nama: oneLine(found.items[id].name), satuan: oneLine(found.items[id].unit) } : undefined),
  };
}

export async function nameMap(rows: Promise<{ id: string; name: string }[]>): Promise<Map<string, string>> {
  return new Map((await rows).map((r) => [r.id, oneLine(r.name)]));
}

export const warehouseNames = (warehouseIds: string[]) => nameMap(prisma.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, name: true } }));

/** Stock lines: name and unit of the item; the name and unit the agent typed only when they differ. */
export function goodsLine(names: Names, line: { inventoryItemId?: string | null; itemName: string; unit?: string | null; quantity: number; description?: string | null }): { line: SummaryLine; otherUnit: boolean } {
  const item = names.item(line.inventoryItemId);
  const otherUnit = !!item && !!line.unit && !sameUnit(line.unit, item.satuan);
  const typedUnit = item && !otherUnit ? null : line.unit;
  return { otherUnit, line: { ...item, qty: qtyText(line.quantity), teks: text(line.itemName === item?.nama ? null : line.itemName, typedUnit, line.description) } };
}

const MONEY_IN: ReadonlySet<string> = new Set(['Receive', 'CustomerDeposit', 'VendorRefund']);

async function payment(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreatePaymentSchema, input);
  const { allocations, splits = [] } = body;
  const invoiceIds = (type: string) => (allocations ?? []).filter((a) => a.invoiceType === type).map((a) => a.invoiceId);
  const select = { id: true, invoiceNumber: true } as const;
  const refund = body.paymentType === 'VendorRefund' || body.paymentType === 'CustomerRefund';
  const [names, sales, purchases, refunded, order] = await Promise.all([
    namesOf(body.partyId, [], ids([body.accountId, ...splits.map((s) => s.accountId)])),
    prisma.salesInvoice.findMany({ where: { id: { in: invoiceIds('SalesInvoice') } }, select }),
    prisma.purchaseInvoice.findMany({ where: { id: { in: invoiceIds('PurchaseInvoice') } }, select }),
    refund && body.refundSourcePaymentId ? prisma.payment.findUnique({ where: { id: body.refundSourcePaymentId }, select: { paymentNumber: true } }) : null,
    body.paymentType === 'CustomerDeposit' && body.salesOrderId ? prisma.salesOrder.findUnique({ where: { id: body.salesOrderId }, select: { soNumber: true } }) : null,
  ]);
  const numbers = new Map([...sales, ...purchases].map((i) => [i.id, i.invoiceNumber]));
  const cash = names.account(body.accountId);
  const settles = body.paymentType === 'Receive' || body.paymentType === 'Pay';
  const opening = isOpeningDeposit(body);
  const toDeposit = settles && body.overpayment === 'deposit';
  return {
    state: 'rupiah',
    total: new Decimal(body.amount),
    pihak: names.party,
    // An opening balance moves no cash.
    ...(cash && !opening ? { akun: [{ akun: cash, arah: MONEY_IN.has(body.paymentType) ? 'masuk' as const : 'keluar' as const }] } : {}),
    rujukan: [
      ...(allocations ?? []).map((a) => ({ jenis: 'Invoice', nomor: numbers.get(a.invoiceId) ?? '-', jumlah: money(a.amount) })),
      ...(refunded ? [{ jenis: 'Pembayaran yang dikembalikan', nomor: refunded.paymentNumber }] : []),
      ...(order ? [{ jenis: 'Sales Order', nomor: order.soNumber }] : []),
    ],
    lines: splits.map((s) => ({ nama: names.account(s.accountId), jumlah: money(s.amount), teks: text(s.notes) })),
    warnings: [
      ...(opening ? ['saldo_awal' as const] : []),
      ...(settles && !allocations ? ['alokasi_otomatis' as const] : []),
      ...(toDeposit ? ['sisa_jadi_uang_muka' as const] : []),
    ],
    states: [
      'date', 'partyId', 'amount', 'paymentType', 'accountId',
      ...(allocations?.length ? ['allocations'] : []), ...(splits.length > 0 ? ['splits'] : []), ...(refunded ? ['refundSourcePaymentId'] : []), ...(order ? ['salesOrderId'] : []),
      ...(toDeposit ? ['overpayment'] : []), ...(opening || !body.isOpeningBalance ? ['isOpeningBalance'] : []),
    ],
  };
}

/** Lines and cost of a goods receipt as it would post now; null when its route would refuse the request itself. */
async function goodsReceiptContent(input: CallInput) {
  try {
    const body = parseBody(CreateGoodsReceiptSchema, input);
    return { own: !body.isCustomerOwned, lines: await estimateGoodsReceipt(prisma, body) };
  } catch (err) {
    if (err instanceof BusinessError || err instanceof ArgsError) return null;
    throw err;
  }
}
type GoodsReceiptContent = Awaited<ReturnType<typeof goodsReceiptContent>>;
const hasPrice = ({ line }: EstimatedReceiptLine): boolean => Number(line.lockedUnitCost ?? 0) > 0;

/**
 * The line values the approver reads when the request leaves a price to the PO or the average; those can
 * move while it waits. Also 0 for a line without any price yet, and no line at all when they cannot be
 * told: a request the approver was told will be refused does not post at a price that came later.
 */
function borrowedValues(content: GoodsReceiptContent): string[] | null {
  if (!content) return [];
  if (!content.own || content.lines.every(hasPrice)) return null;
  return content.lines.map((l) => money(l.value));
}

/** The same values but for the cents: every posting of the item rounds its stock value, which shifts the average. */
function sameButRounding(shown: unknown, content: unknown): boolean {
  const lines = (content as GoodsReceiptContent)?.lines ?? [];
  return Array.isArray(shown) && shown.length > 0 && shown.length === lines.length && lines.every((l, i) => l.value.minus(shown[i]).abs().lte(l.slack));
}

async function goodsReceipt(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateGoodsReceiptSchema, input);
  const content = input.content as GoodsReceiptContent;
  if (!content) return { state: 'tidak_diketahui', warnings: ['tidak_lolos'] };
  const { own } = content;
  const lines = content.lines.map((l) => l.line);
  const [names, warehouses, order] = await Promise.all([
    namesOf(body.partyId, ids(lines.map((l) => l.inventoryItemId)), []),
    warehouseNames(ids(lines.map((l) => l.warehouseId))),
    body.purchaseOrderId ? prisma.purchaseOrder.findUnique({ where: { id: body.purchaseOrderId }, select: { poNumber: true } }) : null,
  ]);
  const costed = content.lines.map((cost) => {
    const { line, otherUnit } = goodsLine(names, cost.line);
    return { cost, otherUnit, line: { ...line, gudang: warehouses.get(cost.line.warehouseId), ...(own ? { harga: money(cost.unitCost), jumlah: money(cost.value) } : {}) } };
  });
  // The route refuses own goods without any price.
  if (own && costed.some((c) => c.cost.unitCost.lte(0))) return { state: 'tidak_diketahui', warnings: ['tidak_lolos'] };
  return {
    state: own ? 'rupiah' : 'tanpa_nilai',
    ...(own ? { total: sum(costed.map((c) => c.cost.value)) } : {}),
    pihak: names.party,
    efekStok: 'masuk',
    rujukan: order ? [{ jenis: 'PO', nomor: order.poNumber }] : [],
    lines: costed.map((c) => c.line),
    warnings: [
      ...(own ? [] : ['barang_titipan' as const]),
      ...(own && !content.lines.every(hasPrice) ? ['nilai_perkiraan' as const] : []),
      ...(body.overReceiptReason ? ['melebihi_po' as const] : []),
      ...(costed.some((c) => c.otherUnit) ? ['satuan_beda' as const] : []),
    ],
    states: ['date', 'partyId', 'isCustomerOwned', 'items', ...(order ? ['purchaseOrderId'] : [])],
  };
}

async function salesInvoice(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateSalesInvoiceSchema, input);
  const [serviceItems, sales, serviceRevenue, notes] = await Promise.all([
    prisma.serviceItem.findMany({ where: { id: { in: ids(body.items.map((l) => l.serviceItemId)) } }, select: { id: true, name: true, accountId: true } }),
    systemAccounts.getAccountId('SALES'),
    systemAccounts.getAccountId('SERVICE_REVENUE'),
    prisma.deliveryOrder.findMany({ where: { items: { some: { id: { in: ids(body.items.map((l) => l.deliveryOrderItemId)) } } } }, select: { doNumber: true }, orderBy: { doNumber: 'asc' } }),
  ]);
  // A rate left out comes from the order, the Surat Jalan or the item, as when it posts.
  const rated = await ratedInvoiceItems(prisma, body);
  const amounts = rated.map((l) => ({ amount: lineAmount(l.quantity, l.rate, l.discount), taxPct: l.taxPct, pphPct: l.pphPct }));
  const totals = salesDocTotals(amounts, body.potongan, body.biayaLain);
  const parts = [
    { kode: 'subtotal' as const, jumlah: totals.subtotal }, { kode: 'ppn' as const, jumlah: totals.taxAmount }, { kode: 'pph' as const, jumlah: totals.pphAmount },
    { kode: 'potongan' as const, jumlah: new Decimal(body.potongan) }, { kode: 'biaya_lain' as const, jumlah: new Decimal(body.biayaLain) },
  ];
  const services = new Map(serviceItems.map((s) => [s.id, { name: oneLine(s.name), accountId: s.accountId }]));
  const own = body.items.map((l) => ownRevenueAccountId(l, services.get(l.serviceItemId ?? ''), { sales, serviceRevenue }));
  const accounts = body.items.map((l, i) => l.accountId || own[i]);
  const names = await namesOf(body.partyId, ids(body.items.map((l) => l.inventoryItemId)), ids(accounts));
  const shown = body.items.map((l) => goodsLine(names, l));
  return {
    state: 'rupiah',
    total: totals.grandTotal,
    pihak: names.party,
    rincian: parts.filter((p) => !p.jumlah.isZero()).map((p) => ({ ...p, jumlah: money(p.jumlah) })),
    rujukan: notes.map((n) => ({ jenis: 'Surat Jalan', nomor: n.doNumber })),
    lines: shown.map(({ line }, i) => ({
      nama: services.get(body.items[i].serviceItemId ?? '')?.name, ...line, harga: money(body.items[i].rate), jumlah: money(amounts[i].amount), akun: names.account(accounts[i]),
    })),
    warnings: [...(accounts.some((id, i) => id !== own[i]) ? ['akun_pendapatan_lain' as const] : []), ...(body.allowNegativeStock ? ['stok_minus' as const] : []), ...(shown.some((s) => s.otherUnit) ? ['satuan_beda' as const] : [])],
    states: ['date', 'partyId', 'items', 'potongan', 'biayaLain', 'allowNegativeStock'],
  };
}

/** Price of a Surat Jalan line for its Invoice later; the discount and rate stand next to it because the line has no room of its own for them. */
function notePrice(line: { price?: number | null; priceDiscount?: number | null; priceTaxPct?: number | null }): Pick<SummaryLine, 'harga'> & { terms?: string } {
  const terms = text(line.priceDiscount ? `diskon ${line.priceDiscount}%` : null, line.priceTaxPct === undefined || line.priceTaxPct === null ? null : `PPN ${line.priceTaxPct}%`);
  return { ...(line.price === undefined || line.price === null ? {} : { harga: money(line.price) }), terms };
}

/** Goods given away are worth what their journal debits: the cost, and the output VAT of a PKP company on it. */
async function givenAwayTotal(items: Parameters<typeof givenAwayValue>[0], date: string): Promise<Pick<FamilySummary, 'state' | 'total' | 'rincian'>> {
  const day = postingDay(date);
  if (!day) throw new BusinessError('Format tanggal tidak valid.');
  const { cost, vat } = await givenAwayValue(items, day);
  const rincian = vat.isZero() ? [] : [{ kode: 'subtotal' as const, jumlah: money(cost) }, { kode: 'ppn' as const, jumlah: money(vat) }];
  return { state: 'rupiah', total: cost.plus(vat), ...(rincian.length ? { rincian } : {}) };
}

/** A sale has no value until its Invoice; goods given away are decided on what their delivery posts. */
async function deliveryNote(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateDeliveryOrderSchema, input);
  const givenAway = isFreeGoodsNote(body.noteType ?? 'SALES');
  const from = await Promise.all(body.items.map((l) => (l.inventoryItemId ? resolveWarehouseId(prisma, l.warehouseId) : l.warehouseId ?? null)));
  const [names, warehouses] = await Promise.all([namesOf(body.partyId, ids(body.items.map((l) => l.inventoryItemId)), []), warehouseNames(ids(from))]);
  const shown = body.items.map((l) => goodsLine(names, l));
  return {
    ...(givenAway ? await givenAwayTotal(body.items, body.date) : { state: 'tanpa_nilai' as const }),
    pihak: names.party,
    efekStok: 'keluar',
    lines: shown.map(({ line }, i) => {
      const { terms, ...price } = notePrice(body.items[i]);
      return { ...line, gudang: warehouses.get(from[i] ?? ''), ...price, teks: text(terms, line.teks) };
    }),
    warnings: [...(givenAway ? ['nilai_perkiraan' as const] : []), ...(body.allowNegativeStock ? ['stok_minus' as const] : []), ...(shown.some((s) => s.otherUnit) ? ['satuan_beda' as const] : [])],
    states: ['date', 'partyId', 'items', 'allowNegativeStock'],
  };
}

interface JournalItemInput { accountId: string; partyId?: string | null; debit?: string | number | null; credit?: string | number | null; description?: string | null }

/** Value and lines of a journal, also of one a recurring template posts. */
export async function journalSummary(items: readonly JournalItemInput[]): Promise<FamilySummary> {
  const [names, parties] = await Promise.all([
    namesOf(null, [], ids(items.map((l) => l.accountId))),
    nameMap(prisma.party.findMany({ where: { id: { in: ids(items.map((l) => l.partyId)) } }, select: { id: true, name: true } })),
  ]);
  const amountOf = (v: string | number | null | undefined): Decimal => {
    if (!Number.isFinite(Number(v || 0))) throw new BusinessError('Jumlah harus berupa angka.');
    return new Decimal(String(v || 0).trim());
  };
  const lines = items.map((l) => ({ source: l, debit: amountOf(l.debit), credit: amountOf(l.credit) }));
  const total = sum(lines.map((l) => l.debit));
  return {
    state: 'rupiah',
    total,
    lines: lines.map(({ source, debit, credit }) => ({
      nama: names.account(source.accountId), pihak: parties.get(source.partyId ?? ''), arah: debit.isZero() ? 'kredit' as const : 'debit' as const,
      jumlah: money(debit.isZero() ? credit : debit), teks: text(source.description),
    })),
    warnings: total.eq(sum(lines.map((l) => l.credit))) ? [] : ['tidak_seimbang'],
  };
}

async function journal(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateJournalSchema, input);
  return { ...(await journalSummary(body.items)), tanggal: body.date, states: ['date', 'items'] };
}

/** What posting a cash book draft reads. Checks and confirmations of a row are not content: approving again after one is the point. */
async function cashBookContent(id: string) {
  const draft = await prisma.cashBookDraft.findUnique({ where: { id }, include: { rows: { orderBy: { idx: 'asc' } } } });
  return draft && {
    cashAccountId: draft.cashAccountId,
    rows: draft.rows.map((r) => ({
      idx: r.idx, skip: r.skip, posted: !!r.journalEntryId, day: dayString(r.rowDate), description: r.description, amount: money(r.amount.toString()),
      direction: r.direction, txnType: r.txnType, employeeId: r.employeeId, paymentRequestId: r.paymentRequestId,
      // An advance row posts to the account its role has at that moment, not to the one stored on it.
      accountId: isAdvanceRow(r) ? null : r.accountId,
    })),
  };
}

async function cashBook({ args, content }: FamilyInput): Promise<FamilySummary> {
  const draft = content as Awaited<ReturnType<typeof cashBookContent>>;
  if (!draft) throw new BusinessError('Draft buku kas tidak ditemukan.');
  const rows = draft.rows.filter((r) => !r.skip && !r.posted);
  const [names, employees, rowIds] = await Promise.all([
    namesOf(null, [], ids([draft.cashAccountId, ...rows.map((r) => r.accountId)])),
    prisma.user.findMany({ where: { id: { in: ids(rows.map((r) => r.employeeId)) } }, select: { id: true, fullName: true } }),
    prisma.cashBookDraftRow.findMany({ where: { draftId: String(args.id), skip: false, journalEntryId: null }, select: { id: true } }),
  ]);
  const lampiran = await prisma.transactionAttachment.count({ where: { referenceType: 'cash_book_draft_row', referenceId: { in: rowIds.map((r) => r.id) } } });
  const people = new Map(employees.map((u) => [u.id, oneLine(u.fullName)]));
  const side = (direction: string) => sum(rows.filter((r) => r.direction === direction).map((r) => r.amount));
  const cash = names.account(draft.cashAccountId);
  return {
    state: 'rupiah',
    total: sum(rows.map((r) => r.amount)),
    rincian: [{ kode: 'kas_masuk', jumlah: money(side('masuk')) }, { kode: 'kas_keluar', jumlah: money(side('keluar')) }],
    ...(lampiran ? { lampiran } : {}),
    akun: cash ? (['masuk', 'keluar'] as const).filter((arah) => !side(arah).isZero()).map((arah) => ({ akun: cash, arah })) : [],
    lines: rows.map((r) => ({
      nama: isAdvanceRow(r) ? 'Uang Muka Karyawan' : names.account(r.accountId), pihak: people.get(r.employeeId ?? ''),
      tanggal: r.day, arah: r.direction === 'masuk' ? 'masuk' as const : 'keluar' as const, jumlah: r.amount, teks: text(r.description),
    })),
    warnings: String(args.partial) === 'true' ? ['boleh_sebagian'] : [],
    states: ['partial'],
  };
}

/** What paying a payment request reads, and where the money goes. */
export async function paymentRequestContent(id: string) {
  const pr = await prisma.paymentRequest.findUnique({
    where: { id },
    select: {
      number: true, requesterId: true, typeId: true, payeeKind: true, partyId: true, payeeName: true, vendorInvoiceNo: true, purchaseInvoiceId: true,
      bankName: true, bankAccountNo: true, bankAccountHolder: true, purpose: true, currency: true, totalAmount: true, costCenterId: true,
      lines: { select: { lineNo: true, description: true, amount: true, expenseAccountId: true, costCenterId: true, expenseDate: true }, orderBy: [{ lineNo: 'asc' }, { id: 'asc' }] },
    },
  });
  return pr && {
    ...pr, totalAmount: money(pr.totalAmount.toString()),
    lines: pr.lines.map((l) => ({ ...l, amount: money(l.amount.toString()), expenseDate: l.expenseDate ? dayString(l.expenseDate) : null })),
  };
}

/** A name without its order, punctuation and company form: a bank writes "PT Sumber Padi" as "SUMBER PADI PT". */
function nameKey(name: string): string {
  const words = name.toLowerCase().replace(/\b([pcu])\.\s?([tvd])\b/g, '$1$2').split(/[^\p{L}\p{N}]+/u);
  return words.filter((w) => w && !['pt', 'cv', 'ud', 'tbk'].includes(w)).sort().join(' ');
}

async function payRequest(input: FamilyInput): Promise<FamilySummary> {
  const { requester } = input;
  const body = parseBody(PaymentRequestPaySchema, input);
  const pr = input.content as Awaited<ReturnType<typeof paymentRequestContent>>;
  const seen = await prisma.paymentRequest.findUnique({
    where: { id: String(input.args.id) },
    include: {
      type: { select: { kind: true } }, requester: { select: { fullName: true } }, purchaseInvoice: { select: { invoiceNumber: true } }, _count: { select: { attachments: { where: { scope: 'REQUEST' } } } },
    },
  });
  // The route answers "not found" to someone who may not open it, so its content is not told here either.
  if (!pr || !seen || !canViewRequest(seen, await paymentRequestViewer({ userId: requester.id, role: requester.role }))) throw new BusinessError('Pengajuan tidak ditemukan.');
  const { duplicateInvoices: waved = [], duplicateReason } = body;
  const [open, named] = await Promise.all([
    unconfirmedVendorBills(prisma, seen),
    prisma.purchaseInvoice.findMany({ where: { invoiceNumber: { in: waved }, partyId: pr.partyId ?? '' }, select: { invoiceNumber: true, outstanding: true } }),
  ]);
  const similar = new Map([...open, ...named].map((i) => [i.invoiceNumber, money(i.outstanding.toString())]));
  const unconfirmed = open.length > 0 && (!duplicateReason || open.some((i) => !waved.includes(i.invoiceNumber)));
  const names = await namesOf(pr.partyId, [], ids([body.cashAccountId, ...pr.lines.map((l) => l.expenseAccountId)]));
  const cash = names.account(body.cashAccountId);
  const account = pr.bankAccountNo?.trim() ?? '';
  const readable = /^[\d .-]{4,40}$/.test(account);
  const pihak = names.party ?? (pr.payeeKind === 'EMPLOYEE' ? oneLine(seen.requester.fullName) : undefined);
  const otherPayee = !!pihak && [pr.payeeName, pr.bankAccountHolder].some((n) => n?.trim() && nameKey(n) !== nameKey(pihak));
  return {
    state: 'rupiah',
    total: new Decimal(pr.totalAmount),
    pihak,
    // Each part is cut on its own, so that a long name cannot push the account out of what the approver reads.
    penerima: [...[pr.payeeName, pr.bankName, account, pr.bankAccountHolder].map((part) => oneLine(part ?? '', MAX_PART)), oneLine(pr.purpose)].filter(Boolean).join(' · '),
    tanggal: body.paymentDate,
    ...(cash ? { akun: [{ akun: cash, arah: 'keluar' as const }] } : {}),
    ...(readable ? { rekeningTujuan: account } : account ? { rekeningKetikan: oneLine(account) } : {}),
    lampiran: seen._count.attachments,
    rujukan: [
      { jenis: 'Pengajuan Pembayaran', nomor: pr.number }, ...(seen.purchaseInvoice ? [{ jenis: 'Invoice', nomor: seen.purchaseInvoice.invoiceNumber, jumlah: pr.totalAmount }] : []),
      ...[...similar].map(([nomor, jumlah]) => ({ jenis: 'Invoice yang mungkin sama', nomor, jumlah })),
    ],
    lines: pr.lines.map((l) => ({ nama: names.account(l.expenseAccountId), jumlah: l.amount, teks: text(l.description) })),
    warnings: [
      ...(account && !readable ? ['rekening_tidak_tampil' as const] : []), ...(otherPayee ? ['penerima_beda' as const] : []),
      ...(open.length > 0 || waved.length > 0 || duplicateReason ? ['kemungkinan_tagihan_ganda' as const] : []), ...(unconfirmed ? ['tidak_lolos' as const] : []),
    ],
    // A number that is no invoice of this Supplier stays text of the agent.
    states: ['cashAccountId', 'paymentDate', ...(waved.every((n) => similar.has(n)) ? ['duplicateInvoices'] : [])],
  };
}

export interface ContentReader {
  read: (input: ReaderInput) => Promise<unknown>;
  /** What must still be the same at the approval; null when nothing has to. */
  fixed: (content: unknown) => unknown;
  /** Whether content that is no longer what was `fixed` differs by rounding only. */
  sameButRounding?: (fixed: unknown, content: unknown) => boolean;
}
const byId = (read: (id: string) => Promise<unknown>): ContentReader => ({ read: ({ args }) => read(String(args.id ?? '')), fixed: (content) => content });

/** The rates an Invoice request leaves out as the approver reads them; null when all were sent. Their source can change while it waits. */
async function invoiceRates(input: CallInput): Promise<number[] | null> {
  try {
    const body = parseBody(CreateSalesInvoiceSchema, input);
    if (body.items.every((l) => l.taxPct !== undefined)) return null;
    return (await ratedInvoiceItems(prisma, body)).map((l) => l.taxPct);
  } catch (err) {
    if (err instanceof BusinessError || err instanceof ArgsError) return null;
    throw err;
  }
}

/** Per tool, what it only points at; null when that does not exist. A person or an agent can still change it while the request waits. */
export const DAILY_READERS: Readonly<Record<string, ContentReader>> = {
  gr_create: { read: goodsReceiptContent, fixed: (content) => borrowedValues(content as GoodsReceiptContent), sameButRounding },
  si_create: { read: invoiceRates, fixed: (content) => content },
  kas_draft_posting: byId(cashBookContent),
  payreq_pay: byId(paymentRequestContent),
};

export const DAILY_FAMILIES: Readonly<Record<string, Family>> = {
  pay_record: dated(payment),
  gr_create: dated(goodsReceipt),
  si_create: dated(salesInvoice),
  do_create: dated(deliveryNote),
  je_create: journal,
  kas_draft_posting: cashBook,
  payreq_pay: payRequest,
};

/**
 * Master data without a value of its own: what it sets is shown field by field. The chart of accounts,
 * taxes, fiscal years, cost standards and request types are not listed: they steer later postings, so they
 * are read on the screen.
 */
export const MASTER_DATA_TOOLS: ReadonlySet<string> = new Set(`
  party_create party_update party_delete inv_item_create inv_item_update inv_item_delete inv_items_vat_status svc_create svc_update svc_delete
  wh_create wh_update wh_delete mach_create mach_update mach_delete prod_proc_create prod_proc_update prod_proc_delete
  gam_asset_cat_create gam_asset_cat_update gam_asset_cat_delete gam_branch_create gam_branch_update gam_branch_delete
  gam_cost_center_create gam_cc_update gam_cc_delete gam_doctype_create gam_doctype_update gam_doctype_delete
  gam_invcat_create gam_invcat_update gam_invcat_delete gam_location_create gam_location_update gam_location_delete
`.trim().split(/\s+/));
