// The daily families of requestSummary.ts: payment, goods receipt, sales invoice, delivery note, journal,
// cash book and paying a payment request. Every figure comes from the formula the tool's route posts with,
// and every name from the database. What else can be summarised follows in 13.A1b.

import Decimal from 'decimal.js';
import type { z } from 'zod';
import type { ToolDef } from '../ai/types';
import { prisma } from '../lib/prisma';
import { loadApprovalLookups, type AccountLabel } from '../services/approvalContextLookups';
import { dayString } from '../services/cashBookDraft';
import { isAdvanceRow } from '../services/cashBookEmployee';
import { linkedToPoLines, provisionalCost } from '../services/goodsReceiptSubmit';
import { canViewRequest } from '../services/paymentRequestRules';
import { paymentRequestViewer } from '../services/paymentRequestViewer';
import { sameUnit } from '../services/purchasing/poPricing';
import { lineAmount, salesDocTotals } from '../services/salesDocTotals';
import { BusinessError } from '../utils/errors';
import {
  CreateDeliveryOrderSchema, CreateGoodsReceiptSchema, CreateJournalSchema, CreatePaymentSchema, CreateSalesInvoiceSchema, PaymentRequestPaySchema,
} from '../utils/schemas';
import { resolveWarehouseId } from '../utils/warehouseStock';
import { buildRequest } from './execute';
import type { AmountState, Requester, RequestSummary, SummaryLine, WarningCode } from './requestSummary';

export interface FamilySummary extends Partial<Omit<RequestSummary, 'judul' | 'baris' | 'barisLain' | 'total' | 'kolom' | 'peringatan' | 'teksAgen'>> {
  state: AmountState;
  total?: Decimal;
  lines?: SummaryLine[];
  warnings?: WarningCode[];
}

interface FamilyInput {
  tool: Pick<ToolDef, 'handler' | 'params'>;
  args: Record<string, unknown>;
  /** What CONTENT_READERS read for this tool. */
  content: unknown;
  requester: Requester;
}

const MAX_TEXT = 200;

/** Free text on one line, without control characters, cut. */
export function oneLine(value: string): string {
  const flat = value.slice(0, MAX_TEXT * 4).replace(/[\p{C}\s]+/gu, ' ').trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

const text = (...parts: (string | null | undefined)[]): string | undefined => oneLine(parts.filter(Boolean).join(' · ')) || undefined;
const day = (date: string): string | undefined => /^\d{4}-\d{2}-\d{2}/.exec(date)?.[0];
const money = (v: Decimal.Value): string => new Decimal(v).toFixed(2);
const qtyText = (v: Decimal.Value): string => new Decimal(v).toString();
const sum = (values: readonly Decimal.Value[]): Decimal => values.reduce<Decimal>((total, v) => total.plus(v), new Decimal(0));
const ids = (values: readonly (string | null | undefined)[]): string[] => [...new Set(values.filter((v): v is string => !!v))];

/** The body as its route parses it, defaults and all. One it refuses is a BusinessError here too. */
function parseBody<T>(schema: z.ZodType<T>, { tool, args }: FamilyInput): T {
  const parsed = schema.safeParse(buildRequest(tool as ToolDef, args).body ?? {});
  if (!parsed.success) throw new BusinessError(parsed.error.issues[0].message);
  return parsed.data;
}

interface Names {
  party?: string;
  account: (id: string | null | undefined) => string | undefined;
  item: (id: string | null | undefined) => { nama: string; satuan: string } | undefined;
}

async function namesOf(partyId: string | null | undefined, itemIds: readonly string[], accountIds: readonly string[]): Promise<Names> {
  const found = await loadApprovalLookups(prisma, { partyId, inputs: itemIds.map((itemId) => ({ itemId })), items: accountIds.map((accountId) => ({ accountId })) });
  const label = (a: AccountLabel | undefined) => a && oneLine(`${a.accountNumber} ${a.name}`);
  return {
    party: found.party ? oneLine(found.party.name) : undefined,
    account: (id) => (id ? label(found.accounts[id]) : undefined),
    item: (id) => (id && found.items[id] ? { nama: oneLine(found.items[id].name), satuan: oneLine(found.items[id].unit) } : undefined),
  };
}

async function nameMap(rows: Promise<{ id: string; name: string }[]>): Promise<Map<string, string>> {
  return new Map((await rows).map((r) => [r.id, oneLine(r.name)]));
}

const warehouseNames = (warehouseIds: string[]) => nameMap(prisma.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, name: true } }));

/** Stock lines: name and unit of the item; the name and unit the agent typed only when they differ. */
function goodsLine(names: Names, line: { inventoryItemId?: string | null; itemName: string; unit?: string | null; quantity: number; description?: string | null }): { line: SummaryLine; otherUnit: boolean } {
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
  const [names, sales, purchases] = await Promise.all([
    namesOf(body.partyId, [], ids([body.accountId, ...splits.map((s) => s.accountId)])),
    prisma.salesInvoice.findMany({ where: { id: { in: invoiceIds('SalesInvoice') } }, select }),
    prisma.purchaseInvoice.findMany({ where: { id: { in: invoiceIds('PurchaseInvoice') } }, select }),
  ]);
  const numbers = new Map([...sales, ...purchases].map((i) => [i.id, i.invoiceNumber]));
  const cash = names.account(body.accountId);
  const settles = body.paymentType === 'Receive' || body.paymentType === 'Pay';
  return {
    state: 'rupiah',
    total: new Decimal(body.amount),
    pihak: names.party,
    tanggal: day(body.date),
    // An opening balance moves no cash.
    ...(cash && !body.isOpeningBalance ? { akun: [{ akun: cash, arah: MONEY_IN.has(body.paymentType) ? 'masuk' as const : 'keluar' as const }] } : {}),
    rujukan: (allocations ?? []).map((a) => ({ jenis: 'Invoice', nomor: numbers.get(a.invoiceId) ?? '-', jumlah: money(a.amount) })),
    lines: splits.map((s) => ({ nama: names.account(s.accountId), jumlah: money(s.amount), teks: text(s.notes) })),
    warnings: [
      ...(body.isOpeningBalance ? ['saldo_awal' as const] : []),
      ...(settles && !allocations ? ['alokasi_otomatis' as const] : []),
      ...(settles && body.overpayment === 'deposit' ? ['sisa_jadi_uang_muka' as const] : []),
    ],
  };
}

async function goodsReceipt(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateGoodsReceiptSchema, input);
  const own = !body.isCustomerOwned;
  const lines = body.purchaseOrderId ? await linkedToPoLines(prisma, body.purchaseOrderId, body.items) : body.items;
  const [names, warehouses, stock, order, poRows] = await Promise.all([
    namesOf(body.partyId, ids(lines.map((l) => l.inventoryItemId)), []),
    warehouseNames(ids(lines.map((l) => l.warehouseId))),
    prisma.inventoryItem.findMany({ where: { id: { in: ids(lines.map((l) => l.inventoryItemId)) } }, select: { id: true, averageCost: true } }),
    body.purchaseOrderId ? prisma.purchaseOrder.findUnique({ where: { id: body.purchaseOrderId }, select: { poNumber: true } }) : null,
    prisma.purchaseOrderItem.findMany({
      where: { id: { in: ids(lines.map((l) => l.purchaseOrderItemId)) }, purchaseOrderId: body.purchaseOrderId ?? '' },
      select: { id: true, estimatedRate: true, discount: true, unit: true, inventoryItemId: true },
    }),
  ]);
  const averages = new Map(stock.map((i) => [i.id, new Decimal(i.averageCost.toString())]));
  const poLines = new Map(poRows.map((p) => [p.id, p]));
  const costed = lines.map((l) => {
    const { line, otherUnit } = goodsLine(names, l);
    const cost = provisionalCost(l, { id: l.inventoryItemId, averageCost: averages.get(l.inventoryItemId) ?? new Decimal(0) }, poLines.get(l.purchaseOrderItemId ?? ''));
    return { cost, otherUnit, line: { ...line, gudang: warehouses.get(l.warehouseId), ...(own ? { harga: money(cost.unitCost), jumlah: money(cost.value) } : {}) } };
  });
  // The route refuses own goods without any price.
  if (own && costed.some((c) => c.cost.unitCost.lte(0))) return { state: 'tidak_diketahui', warnings: ['tidak_lolos'] };
  return {
    state: own ? 'rupiah' : 'tanpa_nilai',
    ...(own ? { total: sum(costed.map((c) => c.cost.value)) } : {}),
    pihak: names.party,
    tanggal: day(body.date),
    efekStok: 'masuk',
    rujukan: order ? [{ jenis: 'PO', nomor: order.poNumber }] : [],
    lines: costed.map((c) => c.line),
    warnings: [
      ...(own ? [] : ['barang_titipan' as const]),
      ...(own && lines.some((l) => !(Number(l.lockedUnitCost ?? 0) > 0)) ? ['nilai_perkiraan' as const] : []),
      ...(body.overReceiptReason ? ['melebihi_po' as const] : []),
      ...(costed.some((c) => c.otherUnit) ? ['satuan_beda' as const] : []),
    ],
  };
}

async function salesInvoice(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateSalesInvoiceSchema, input);
  const [names, services, notes] = await Promise.all([
    namesOf(body.partyId, ids(body.items.map((l) => l.inventoryItemId)), []),
    nameMap(prisma.serviceItem.findMany({ where: { id: { in: ids(body.items.map((l) => l.serviceItemId)) } }, select: { id: true, name: true } })),
    prisma.deliveryOrder.findMany({ where: { items: { some: { id: { in: ids(body.items.map((l) => l.deliveryOrderItemId)) } } } }, select: { doNumber: true }, orderBy: { doNumber: 'asc' } }),
  ]);
  const amounts = body.items.map((l) => ({ amount: lineAmount(l.quantity, l.rate, l.discount), taxPct: l.taxPct, pphPct: l.pphPct }));
  const totals = salesDocTotals(amounts, body.potongan, body.biayaLain);
  const parts = [
    { kode: 'subtotal' as const, jumlah: totals.subtotal }, { kode: 'ppn' as const, jumlah: totals.taxAmount }, { kode: 'pph' as const, jumlah: totals.pphAmount },
    { kode: 'potongan' as const, jumlah: new Decimal(body.potongan) }, { kode: 'biaya_lain' as const, jumlah: new Decimal(body.biayaLain) },
  ];
  const shown = body.items.map((l) => goodsLine(names, l));
  return {
    state: 'rupiah',
    total: totals.grandTotal,
    pihak: names.party,
    tanggal: day(body.date),
    rincian: parts.filter((p) => !p.jumlah.isZero()).map((p) => ({ ...p, jumlah: money(p.jumlah) })),
    rujukan: notes.map((n) => ({ jenis: 'Surat Jalan', nomor: n.doNumber })),
    lines: shown.map(({ line }, i) => ({ nama: services.get(body.items[i].serviceItemId ?? ''), ...line, harga: money(body.items[i].rate), jumlah: money(amounts[i].amount) })),
    warnings: shown.some((s) => s.otherUnit) ? ['satuan_beda'] : [],
  };
}

async function deliveryNote(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateDeliveryOrderSchema, input);
  const from = await Promise.all(body.items.map((l) => (l.inventoryItemId ? resolveWarehouseId(prisma, l.warehouseId) : l.warehouseId ?? null)));
  const [names, warehouses] = await Promise.all([namesOf(body.partyId, ids(body.items.map((l) => l.inventoryItemId)), []), warehouseNames(ids(from))]);
  const shown = body.items.map((l) => goodsLine(names, l));
  return {
    state: 'tanpa_nilai',
    pihak: names.party,
    tanggal: day(body.date),
    efekStok: 'keluar',
    lines: shown.map(({ line }, i) => ({ ...line, gudang: warehouses.get(from[i] ?? '') })),
    warnings: [...(body.allowNegativeStock ? ['stok_minus' as const] : []), ...(shown.some((s) => s.otherUnit) ? ['satuan_beda' as const] : [])],
  };
}

async function journal(input: FamilyInput): Promise<FamilySummary> {
  const body = parseBody(CreateJournalSchema, input);
  const [names, parties] = await Promise.all([
    namesOf(null, [], ids(body.items.map((l) => l.accountId))),
    nameMap(prisma.party.findMany({ where: { id: { in: ids(body.items.map((l) => l.partyId)) } }, select: { id: true, name: true } })),
  ]);
  const amountOf = (v: string | number | null | undefined): Decimal => {
    if (!Number.isFinite(Number(v || 0))) throw new BusinessError('Jumlah harus berupa angka.');
    return new Decimal(String(v || 0).trim());
  };
  const lines = body.items.map((l) => ({ source: l, debit: amountOf(l.debit), credit: amountOf(l.credit) }));
  const total = sum(lines.map((l) => l.debit));
  return {
    state: 'rupiah',
    total,
    tanggal: body.date,
    lines: lines.map(({ source, debit, credit }) => ({
      nama: names.account(source.accountId), pihak: parties.get(source.partyId ?? ''), arah: debit.isZero() ? 'kredit' as const : 'debit' as const,
      jumlah: money(debit.isZero() ? credit : debit), teks: text(source.description),
    })),
    warnings: total.eq(sum(lines.map((l) => l.credit))) ? [] : ['tidak_seimbang'],
  };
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
  const [names, employees] = await Promise.all([
    namesOf(null, [], ids([draft.cashAccountId, ...rows.map((r) => r.accountId)])),
    prisma.user.findMany({ where: { id: { in: ids(rows.map((r) => r.employeeId)) } }, select: { id: true, fullName: true } }),
  ]);
  const people = new Map(employees.map((u) => [u.id, oneLine(u.fullName)]));
  const side = (direction: string) => sum(rows.filter((r) => r.direction === direction).map((r) => r.amount));
  const cash = names.account(draft.cashAccountId);
  return {
    state: 'rupiah',
    total: sum(rows.map((r) => r.amount)),
    rincian: [{ kode: 'kas_masuk', jumlah: money(side('masuk')) }, { kode: 'kas_keluar', jumlah: money(side('keluar')) }],
    akun: cash ? (['masuk', 'keluar'] as const).filter((arah) => !side(arah).isZero()).map((arah) => ({ akun: cash, arah })) : [],
    lines: rows.map((r) => ({
      nama: isAdvanceRow(r) ? 'Uang Muka Karyawan' : names.account(r.accountId), pihak: people.get(r.employeeId ?? ''),
      tanggal: r.day, arah: r.direction === 'masuk' ? 'masuk' as const : 'keluar' as const, jumlah: r.amount, teks: text(r.description),
    })),
    warnings: String(args.partial) === 'true' ? ['boleh_sebagian'] : [],
  };
}

/** What paying a payment request reads, and where the money goes. */
async function paymentRequestContent(id: string) {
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

async function payRequest(input: FamilyInput): Promise<FamilySummary> {
  const { requester } = input;
  const body = parseBody(PaymentRequestPaySchema, input);
  const pr = input.content as Awaited<ReturnType<typeof paymentRequestContent>>;
  const seen = await prisma.paymentRequest.findUnique({
    where: { id: String(input.args.id) },
    select: {
      status: true, requesterId: true, supervisorId: true, directorRole: true, settlementSupervisorId: true,
      requester: { select: { fullName: true } }, purchaseInvoice: { select: { invoiceNumber: true } }, _count: { select: { attachments: { where: { scope: 'REQUEST' } } } },
    },
  });
  // The route answers "not found" to someone who may not open it, so its content is not told here either.
  if (!pr || !seen || !canViewRequest(seen, await paymentRequestViewer({ userId: requester.id, role: requester.role }))) throw new BusinessError('Pengajuan tidak ditemukan.');
  const names = await namesOf(pr.partyId, [], ids([body.cashAccountId, ...pr.lines.map((l) => l.expenseAccountId)]));
  const cash = names.account(body.cashAccountId);
  const account = pr.bankAccountNo?.trim() ?? '';
  return {
    state: 'rupiah',
    total: new Decimal(pr.totalAmount),
    pihak: names.party ?? (pr.payeeKind === 'EMPLOYEE' ? oneLine(seen.requester.fullName) : undefined),
    penerima: text(pr.payeeName, pr.bankName, account, pr.bankAccountHolder, pr.purpose),
    tanggal: day(body.paymentDate),
    ...(cash ? { akun: [{ akun: cash, arah: 'keluar' as const }] } : {}),
    ...(/^[\d .-]{4,40}$/.test(account) ? { rekeningTujuan: account } : {}),
    lampiran: seen._count.attachments,
    rujukan: [{ jenis: 'Pengajuan Pembayaran', nomor: pr.number }, ...(seen.purchaseInvoice ? [{ jenis: 'Invoice', nomor: seen.purchaseInvoice.invoiceNumber, jumlah: pr.totalAmount }] : [])],
    lines: pr.lines.map((l) => ({ nama: names.account(l.expenseAccountId), jumlah: l.amount, teks: text(l.description) })),
  };
}

/** The content of a production draft is its whole body; its summary follows with the production family (13.A1b). */
async function productionDraftContent(id: string) {
  const draft = await prisma.productionRunDraft.findUnique({ where: { id }, select: { payload: true } });
  return draft && { payload: draft.payload };
}

/** Per tool, what it only points at; null when that does not exist. A person or an agent can still change it while the request waits. */
export const CONTENT_READERS: Readonly<Record<string, (id: string) => Promise<unknown>>> = {
  kas_draft_posting: cashBookContent,
  payreq_pay: paymentRequestContent,
  prod_draft_post: productionDraftContent,
};

export const FAMILIES: Readonly<Record<string, (input: FamilyInput) => Promise<FamilySummary>>> = {
  pay_record: payment,
  gr_create: goodsReceipt,
  si_create: salesInvoice,
  do_create: deliveryNote,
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
  party_create party_update party_delete inv_item_create inv_item_update inv_item_delete svc_create svc_update svc_delete
  wh_create wh_update wh_delete mach_create mach_update mach_delete prod_proc_create prod_proc_update prod_proc_delete
  gam_asset_cat_create gam_asset_cat_update gam_asset_cat_delete gam_branch_create gam_branch_update gam_branch_delete
  gam_cost_center_create gam_cc_update gam_cc_delete gam_doctype_create gam_doctype_update gam_doctype_delete
  gam_invcat_create gam_invcat_update gam_invcat_delete gam_location_create gam_location_update gam_location_delete
`.trim().split(/\s+/));
