/**
 * Sales return values (E4-R5/E4-R6, plan step 8 §2.10): what a return of the given lines would post,
 * read from the invoice. One place for the submit (services/salesReturnSubmit.ts), the preview
 * route and the value of a return queued for approval, so the three never differ.
 *
 * - Each line takes the quantity share of its invoice line's amount, of its share of the invoice
 *   potongan and biaya lain (DPP neto), and of the PPN and PPh the invoice header posted
 *   (services/salesInvoiceMath.ts); the return that closes a line takes what is left of each. An
 *   invoice from before per-line PPN booked its header PPN as revenue, so its return does too.
 * - The return value lowers AR down to the invoice outstanding, then becomes a Customer credit up
 *   to the money received on the invoice; a value past both is refused (owner decision #6).
 * - A restocked line goes back to the warehouse given on the return line, else the one its
 *   delivery note took it from, else the invoice line's warehouse (E4-R6).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { BusinessError } from '../utils/errors';
import type { CreateSalesReturnSchema } from '../utils/schemas';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { lockArThenSalesInvoiceInTx } from './salesInvoiceStatus';
import { assertNoActiveArAdjustment, SALES_RETURN_HAS_AR_ADJUSTMENT } from './arAdjustment';
import { UNIT_COST_DP, VALUE_DP } from './inventory/inventoryValueMath';
import { noteCostAccount } from './deliveryCost';
import { cogsAccountFor } from './ledger/systemRoleAccounts';
import { returnLineValue, type ReturnedFromDelivery } from './salesReturnLines';
import {
  allocateInvoiceAdjustments, postedInvoiceAdjustments, salesReturnValues, splitReturnCredit, type InvoiceAdjustments, type ReturnedOfLine,
} from './salesInvoiceMath';

type Tx = Prisma.TransactionClient;

/** Error code (400): a return request lists the same invoice line twice. */
export const SALES_RETURN_DUPLICATE_LINE = 'SALES_RETURN_DUPLICATE_LINE';
/** Error code (400): a restocked line has no warehouse on the return, its delivery note or its invoice line. */
export const SALES_RETURN_WAREHOUSE_REQUIRED = 'SALES_RETURN_WAREHOUSE_REQUIRED';
/** Error code (400): the return value is above the invoice outstanding plus the money received on it. */
export const SALES_RETURN_EXCEEDS_RECEIVED = 'SALES_RETURN_EXCEEDS_RECEIVED';
/** Error code (400): the invoice grand total does not match its lines and header (not a pre-per-line-PPN invoice). */
export const SALES_RETURN_INVOICE_TOTAL_MISMATCH = 'SALES_RETURN_INVOICE_TOTAL_MISMATCH';

/** A reader that only knows returns of an Invoice was given one of a Surat Jalan (services/salesReturnDeliveryPlan.ts). */
export const SALES_RETURN_BEFORE_BILLING = 'SALES_RETURN_BEFORE_BILLING';

interface ReturnHead {
  date: string;
  reason?: string | null;
  notes?: string | null;
  /** Number of the buyer's own return note (Nota Retur). */
  buyerNoteNumber?: string | null;
}
interface ReturnedLine {
  quantity: number;
  restock?: boolean;
  warehouseId?: string | null;
}

/** Goods an Invoice billed. */
export interface InvoiceReturnInput extends ReturnHead {
  salesInvoiceId: string;
  items: Array<ReturnedLine & { salesInvoiceItemId: string }>;
}

/** Goods of a Surat Jalan that no Invoice bills yet. */
export interface DeliveryReturnInput extends ReturnHead {
  deliveryOrderId: string;
  items: Array<ReturnedLine & { deliveryOrderItemId: string }>;
}

export type SubmitSalesReturnInput = InvoiceReturnInput | DeliveryReturnInput;

export const isDeliveryReturn = (input: SubmitSalesReturnInput): input is DeliveryReturnInput => 'deliveryOrderId' in input;

/** The request as a return of its one source, an Invoice or a Surat Jalan; the schema already checked that it has one. */
export function invoiceReturn(request: z.infer<typeof CreateSalesReturnSchema>): SubmitSalesReturnInput {
  const { salesInvoiceId, deliveryOrderId, items, ...head } = request;
  if (deliveryOrderId) {
    return { ...head, deliveryOrderId, items: items.flatMap(({ deliveryOrderItemId, salesInvoiceItemId: _, ...line }) => (deliveryOrderItemId ? [{ ...line, deliveryOrderItemId }] : [])) };
  }
  if (!salesInvoiceId) throw new BusinessError('Retur merujuk tepat satu dokumen: Invoice Penjualan atau Surat Jalan.');
  return { ...head, salesInvoiceId, items: items.flatMap(({ salesInvoiceItemId, deliveryOrderItemId: _, ...line }) => (salesInvoiceItemId ? [{ ...line, salesInvoiceItemId }] : [])) };
}

export interface SalesReturnPlanLine {
  salesInvoiceItemId: string;
  inventoryItemId: string | null;
  /** The inventory item's own account (null: the INVENTORY role, services/inventory/itemMasterGuard.ts). */
  itemAccountId: string | null;
  /** Credited for `value`: the account the note's cost was debited to (3.2 for a closed year), else COGS; null for a line without stock. */
  costAccountId: string | null;
  warehouseId: string | null;
  accountId: string;
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  discount: number;
  taxPct: number;
  restock: boolean;
  unitCostLoaded: number | null;
  /** What the restock puts into the book and the COGS reversal debits to inventory (2 dp). */
  value: Decimal;
  /** Quantity share of the invoice line amount (before the header adjustments). */
  amount: Decimal;
  /** Share of the invoice's biaya lain − potongan (negative for a discount). */
  adjustmentShare: Decimal;
  /** amount + adjustmentShare: DPP neto, debited to Retur Penjualan. */
  netAmount: Decimal;
  taxAmount: Decimal;
  pphAmount: Decimal;
  /** netAmount + taxAmount − pphAmount. */
  total: Decimal;
  /** Potongan/PPh this closing return leaves untaken after returns posted before E4-R5 (0 otherwise). */
  residual: Decimal;
}

export interface SalesReturnPlan {
  date: Date;
  fiscalYearId: string;
  invoice: { id: string; invoiceNumber: string; partyId: string; customerName: string };
  lines: SalesReturnPlanLine[];
  /** Σ line amount before the header adjustments. */
  grossAmount: Decimal;
  /** Σ adjustmentShare. */
  adjustment: Decimal;
  /** Σ netAmount (DPP neto): DR Retur Penjualan. */
  subtotal: Decimal;
  taxAmount: Decimal;
  pphAmount: Decimal;
  totalReturn: Decimal;
  residual: Decimal;
  outstanding: Decimal;
  /** Σ active allocations to the invoice plus Σ its active Uang Muka applications. */
  received: Decimal;
  /** Σ credit earlier active returns of the invoice gave. */
  alreadyCredited: Decimal;
  arReduce: Decimal;
  credit: Decimal;
}

const ZERO = new Decimal(0);
const dec = (v: Prisma.Decimal | null | undefined): Decimal => new Decimal(v?.toString() ?? 0);

/** Goods of one note line may be billed by several invoices: what came back is counted per note line. */
const deliveredLineKey = (line: { id: string; deliveryOrderItemId: string | null }): string => line.deliveryOrderItemId ?? line.id;

/**
 * Σ quantity and value_delta of the active restocked returns, by deliveredLineKey: of the invoice lines, of
 * the other invoices of the same note lines, and of those note lines before billing.
 */
export async function returnedFromDelivery(tx: Tx, invoiceLines: readonly { id: string; deliveryOrderItemId: string | null }[]): Promise<Map<string, ReturnedFromDelivery>> {
  const noteLineIds = invoiceLines.flatMap((l) => l.deliveryOrderItemId ?? []);
  const prior = await tx.salesReturnItem.findMany({
    where: {
      restock: true, stockMovementId: { not: null }, salesReturn: { status: { not: 'Cancelled' } },
      OR: [
        { salesInvoiceItemId: { in: invoiceLines.map((l) => l.id) } },
        { salesInvoiceItem: { deliveryOrderItemId: { in: noteLineIds } } },
        { deliveryOrderItemId: { in: noteLineIds } },
      ],
    },
    select: { stockMovementId: true, deliveryOrderItemId: true, salesInvoiceItem: { select: { id: true, deliveryOrderItemId: true } } },
  });
  const movements = await tx.stockMovement.findMany({
    where: { id: { in: prior.map((p) => p.stockMovementId!) }, isCancelled: false },
    select: { id: true, quantity: true, valueDelta: true },
  });
  const byId = new Map(movements.map((m) => [m.id, m]));
  const out = new Map<string, ReturnedFromDelivery>();
  for (const p of prior) {
    const m = byId.get(p.stockMovementId!);
    const key = p.deliveryOrderItemId ?? (p.salesInvoiceItem && deliveredLineKey(p.salesInvoiceItem));
    if (!m || !key) continue;
    const sum = out.get(key) ?? { quantity: new Decimal(0), value: new Decimal(0) };
    out.set(key, {
      quantity: sum.quantity.plus(m.quantity.toString()), value: sum.value.plus(m.valueDelta.toString()),
    });
  }
  return out;
}

/** What earlier active returns took from each invoice line (quantity and the E4-R5 values). */
async function returnedOfLines(tx: Tx, invoiceItemIds: string[]): Promise<Map<string, ReturnedOfLine>> {
  const prior = await tx.salesReturnItem.groupBy({
    by: ['salesInvoiceItemId'],
    where: { salesInvoiceItemId: { in: invoiceItemIds }, salesReturn: { status: { not: 'Cancelled' } } },
    _sum: { quantity: true, amount: true, adjustmentShare: true, taxAmount: true, pphAmount: true },
  });
  return new Map(prior.flatMap((r) => (r.salesInvoiceItemId === null ? [] : [[r.salesInvoiceItemId, {
    quantity: dec(r._sum.quantity), amount: dec(r._sum.amount), adjustmentShare: dec(r._sum.adjustmentShare),
    taxAmount: dec(r._sum.taxAmount), pphAmount: dec(r._sum.pphAmount),
  }] as const])));
}

/**
 * Money received on the invoice (plan §2.10): Σ its active payment allocations (refund rows are
 * negative, so the sum is net; a cancelled payment keeps its rows with is_cancelled) plus Σ its
 * active Uang Muka applications, and the credit earlier active returns of it already gave back. An
 * AR adjustment is not money received.
 */
async function receivedOnInvoice(tx: Tx, invoiceId: string): Promise<{ received: Decimal; alreadyCredited: Decimal }> {
  const [allocated, applied, credited] = await Promise.all([
    tx.paymentAllocation.aggregate({
      where: { invoiceType: 'SalesInvoice', invoiceId, isCancelled: false, payment: { status: { not: 'Cancelled' } } },
      _sum: { allocatedAmount: true },
    }),
    tx.customerDepositApplication.aggregate({ where: { salesInvoiceId: invoiceId, isCancelled: false }, _sum: { appliedAmount: true } }),
    tx.salesReturn.aggregate({ where: { salesInvoiceId: invoiceId, status: { not: 'Cancelled' } }, _sum: { creditCreatedAmount: true } }),
  ]);
  return {
    received: dec(allocated._sum.allocatedAmount).plus(dec(applied._sum.appliedAmount)),
    alreadyCredited: dec(credited._sum.creditCreatedAmount),
  };
}

async function loadInvoice(tx: Tx, invoiceId: string) {
  const invoice = await tx.salesInvoice.findUnique({
    where: { id: invoiceId },
    include: {
      customer: { select: { name: true } },
      items: {
        orderBy: { id: 'asc' },
        include: {
          deliveryOrderItem: { include: { stockMovement: true } },
          inventoryItem: { select: { averageCost: true, accountId: true } },
        },
      },
    },
  });
  if (!invoice) throw new BusinessError('Invoice penjualan tidak ditemukan.');
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan, tidak bisa diretur.');
  if (invoice.status === 'Draft') throw new BusinessError('Invoice masih draft, belum bisa diretur.');
  return invoice;
}

type LoadedInvoice = Awaited<ReturnType<typeof loadInvoice>>;
type LoadedLine = LoadedInvoice['items'][number];

/**
 * Value of a restocked line: its share of the value the delivery note's Out took out of the book
 * (the note's cost), capped by what earlier restocked returns of any invoice left of it. A line billed without a
 * note (legacy direct sale) falls back to its loaded cost, then the current average.
 */
function lineStockValue(src: LoadedLine, quantity: number, returned: Map<string, ReturnedFromDelivery>): Decimal {
  const delivery = src.deliveryOrderItem?.stockMovement;
  if (delivery) {
    if (delivery.isCancelled) return new Decimal(0);
    const prior = returned.get(deliveredLineKey(src)) ?? { quantity: new Decimal(0), value: new Decimal(0) };
    return returnLineValue(quantity, { quantity: delivery.quantity.toString(), value: new Decimal(delivery.valueDelta.toString()).negated() }, prior);
  }
  if (!src.inventoryItemId) return new Decimal(0);
  const legacyCost = src.unitCostLoaded != null ? dec(src.unitCostLoaded) : Decimal.max(0, src.inventoryItem?.averageCost.toString() ?? 0);
  return legacyCost.times(quantity).toDecimalPlaces(VALUE_DP);
}

/** The account each stock line's cost was debited to, by invoice line id. */
async function costAccounts(tx: Tx, invoice: LoadedInvoice): Promise<Map<string, string>> {
  const stockLines = invoice.items.filter((l) => l.inventoryItemId);
  const noteIds = [...new Set(stockLines.flatMap((l) => l.deliveryOrderItem?.deliveryOrderId ?? []))];
  const byNote = new Map<string, string>();
  for (const id of noteIds) byNote.set(id, await noteCostAccount(tx, id));
  const direct = stockLines.some((l) => !l.deliveryOrderItem) ? (await cogsAccountFor(tx)).id : null;
  return new Map(stockLines.flatMap((l) => {
    const accountId = l.deliveryOrderItem ? byNote.get(l.deliveryOrderItem.deliveryOrderId) : direct;
    return accountId ? [[l.id, accountId] as const] : [];
  }));
}

function assertNoDuplicateLines(items: InvoiceReturnInput['items']): void {
  // One return line per invoice line: the qty guard and the value caps read earlier returns per
  // invoice line, and each return item is linked to its own In by invoice line.
  const seen = new Set<string>();
  for (const line of items) {
    if (seen.has(line.salesInvoiceItemId)) {
      throw new BusinessError('Satu baris invoice hanya boleh muncul sekali dalam satu retur.', SALES_RETURN_DUPLICATE_LINE);
    }
    seen.add(line.salesInvoiceItemId);
  }
}

/**
 * The invoice's values split over its lines as its revenue journal posted them
 * (postedInvoiceAdjustments, a pre-per-line-PPN drift included). Any other mismatch is refused,
 * since the return could not mirror what the invoice posted.
 */
function invoiceAdjustments(invoice: LoadedInvoice): InvoiceAdjustments {
  const lines = invoice.items.map((i) => ({ amount: i.amount.toString(), taxPct: i.taxPct.toString(), pphPct: i.pphPct.toString() }));
  const posted = postedInvoiceAdjustments({
    lines, potongan: invoice.potongan.toString(), biayaLain: invoice.biayaLain.toString(),
    headerTaxPct: invoice.taxPct.toString(), grandTotal: invoice.grandTotal.toString(),
  });
  if (posted) return posted;
  const computed = allocateInvoiceAdjustments({ lines, potongan: invoice.potongan.toString(), biayaLain: invoice.biayaLain.toString() }).grandTotal;
  throw new BusinessError(
    `Total Invoice ${invoice.invoiceNumber} (Rp ${dec(invoice.grandTotal).toFixed(2)}) tidak sama dengan jumlah barisnya (Rp ${computed.toFixed(2)}), sehingga retur tidak bisa dihitung. Minta akuntan memeriksa Invoice ini.`,
    SALES_RETURN_INVOICE_TOTAL_MISMATCH,
  );
}

type InvoiceLineSource = { warehouseId: string | null; deliveryOrderItem: { warehouseId: string | null; stockMovement: { warehouseId: string | null } | null } | null };

/** The warehouse the goods of an invoice line left; a restocked return goes back there unless its line names another. */
export const deliveredFromWarehouse = ({ deliveryOrderItem: delivery, warehouseId }: InvoiceLineSource): string | null =>
  delivery?.stockMovement?.warehouseId || delivery?.warehouseId || warehouseId || null;

function planLines(invoice: LoadedInvoice, body: InvoiceReturnInput, prior: Map<string, ReturnedOfLine>, returned: Map<string, ReturnedFromDelivery>, costAccountOf: ReadonlyMap<string, string>): SalesReturnPlanLine[] {
  const adjustments = invoiceAdjustments(invoice);
  return body.items.map((line) => {
    const index = invoice.items.findIndex((i) => i.id === line.salesInvoiceItemId);
    const src = invoice.items[index];
    if (!src) throw new BusinessError(`Baris invoice tidak ditemukan (id=${line.salesInvoiceItemId}).`);
    const before = prior.get(src.id);
    const remaining = dec(src.quantity).minus(before?.quantity ?? 0).toNumber();
    if (line.quantity > remaining + 1e-9) {
      throw new BusinessError(`Qty retur "${src.itemName}" (${line.quantity}) melebihi sisa yang bisa diretur (${remaining}).`);
    }
    const values = salesReturnValues({ ...adjustments.lines[index]!, quantity: src.quantity.toString() }, line.quantity, before);
    const restock = line.restock !== false && !!src.inventoryItemId;
    const value = lineStockValue(src, line.quantity, returned);
    const warehouseId = line.warehouseId || deliveredFromWarehouse(src);
    if (restock && !warehouseId) {
      throw new BusinessError(`Gudang retur untuk '${src.itemName}' wajib dipilih.`, SALES_RETURN_WAREHOUSE_REQUIRED);
    }
    return {
      salesInvoiceItemId: src.id,
      inventoryItemId: src.inventoryItemId,
      itemAccountId: src.inventoryItem?.accountId ?? null,
      costAccountId: costAccountOf.get(src.id) ?? null,
      warehouseId,
      accountId: src.accountId,
      itemName: src.itemName,
      quantity: line.quantity,
      unit: src.unit,
      rate: Number(src.rate),
      discount: Number(src.discount),
      taxPct: Number(src.taxPct),
      restock,
      unitCostLoaded: src.inventoryItemId && line.quantity > 0 ? value.div(line.quantity).toDecimalPlaces(UNIT_COST_DP).toNumber() : null,
      value,
      amount: values.amount,
      adjustmentShare: values.adjustmentShare,
      netAmount: values.netAmount,
      taxAmount: values.taxAmount,
      pphAmount: values.pphAmount,
      total: values.total,
      residual: values.residual,
    };
  });
}

const sumOf = (lines: SalesReturnPlanLine[], key: 'amount' | 'adjustmentShare' | 'netAmount' | 'taxAmount' | 'pphAmount' | 'total' | 'residual'): Decimal =>
  lines.reduce((s, l) => s.plus(l[key]), ZERO);

/**
 * The values and checks of a sales return without its writes. With `lock` (the submit) the AR row
 * and the invoice are locked first (lock order in services/inventory/stockLocks.ts), so the
 * outstanding and the money received cannot move before the return posts; the preview and the
 * approval queue read without locks. Throws the refusals the submit throws. A return of a Surat Jalan
 * has its own plan (services/salesReturnDeliveryPlan.ts).
 */
export async function planSalesReturnInTx(tx: Tx, body: SubmitSalesReturnInput, opts: { lock: boolean }): Promise<SalesReturnPlan> {
  if (isDeliveryReturn(body)) {
    throw new BusinessError('Retur Surat Jalan yang belum ditagih belum tersedia.', SALES_RETURN_BEFORE_BILLING);
  }
  const date = new Date(body.date);
  if (isNaN(date.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  const fiscalYear = await getOpenFiscalYear(tx, date);
  // Row lock before reading: a concurrent invoice cancel either finishes first (this return then
  // sees Cancelled) or waits for this one (and then sees an active return). AR row first, like
  // payment submit, so the two cannot deadlock.
  if (opts.lock) await lockArThenSalesInvoiceInTx(tx, body.salesInvoiceId);
  const invoice = await loadInvoice(tx, body.salesInvoiceId);
  // A closed remainder is no money received: the return credit split cannot account for it (plan
  // step 8 §2.10, PR-8.P8), so the adjustment is cancelled first. Read under the AR -> invoice locks
  // above when submitting.
  await assertNoActiveArAdjustment(tx, invoice, SALES_RETURN_HAS_AR_ADJUSTMENT);
  assertNoDuplicateLines(body.items);

  const itemIds = invoice.items.map((i) => i.id);
  const [prior, returned] = await Promise.all([returnedOfLines(tx, itemIds), returnedFromDelivery(tx, invoice.items)]);
  const lines = planLines(invoice, body, prior, returned, await costAccounts(tx, invoice));

  const totalReturn = sumOf(lines, 'total');
  // Retur qty-only (rate 0, mis. barang titipan pelanggan) valid selama minimal 1 baris punya
  // qty > 0: hanya mengembalikan stok fisik, tanpa nilai piutang/kredit.
  if (totalReturn.isZero() && !lines.some((l) => l.quantity > 0)) throw new BusinessError('Pilih minimal satu baris dengan qty > 0.');

  const outstanding = dec(invoice.outstanding);
  const { received, alreadyCredited } = await receivedOnInvoice(tx, invoice.id);
  const split = splitReturnCredit(totalReturn, outstanding, received, alreadyCredited);
  if (split.excess.gt(0)) {
    throw new BusinessError(
      `Nilai retur Rp ${totalReturn.toFixed(2)} melebihi sisa tagihan Invoice ${invoice.invoiceNumber} (Rp ${outstanding.toFixed(2)}) ditambah uang yang sudah diterima dan belum dikembalikan (Rp ${Decimal.max(received.minus(alreadyCredited), 0).toFixed(2)}). Kurangi qty retur atau minta akuntan memeriksa Invoice ini.`,
      SALES_RETURN_EXCEEDS_RECEIVED,
    );
  }

  return {
    date,
    fiscalYearId: fiscalYear.id,
    invoice: { id: invoice.id, invoiceNumber: invoice.invoiceNumber, partyId: invoice.partyId, customerName: invoice.customer.name },
    lines,
    grossAmount: sumOf(lines, 'amount'),
    adjustment: sumOf(lines, 'adjustmentShare'),
    subtotal: sumOf(lines, 'netAmount'),
    taxAmount: sumOf(lines, 'taxAmount'),
    pphAmount: sumOf(lines, 'pphAmount'),
    totalReturn,
    residual: sumOf(lines, 'residual'),
    outstanding,
    received,
    alreadyCredited,
    arReduce: split.arReduce,
    credit: split.credit,
  };
}

/** The plan as the preview route answers it: money as 2-dp strings. */
export function salesReturnPreviewBody(plan: SalesReturnPlan) {
  const money = (v: Decimal) => v.toFixed(2);
  return {
    invoice: plan.invoice,
    lines: plan.lines.map((l) => ({
      salesInvoiceItemId: l.salesInvoiceItemId, itemName: l.itemName, quantity: l.quantity, unit: l.unit,
      restock: l.restock, warehouseId: l.warehouseId,
      amount: money(l.amount), adjustmentShare: money(l.adjustmentShare), netAmount: money(l.netAmount),
      taxAmount: money(l.taxAmount), pphAmount: money(l.pphAmount), total: money(l.total),
    })),
    grossAmount: money(plan.grossAmount),
    adjustment: money(plan.adjustment),
    subtotal: money(plan.subtotal),
    taxAmount: money(plan.taxAmount),
    pphAmount: money(plan.pphAmount),
    totalReturn: money(plan.totalReturn),
    outstanding: money(plan.outstanding),
    received: money(plan.received),
    alreadyCredited: money(plan.alreadyCredited),
    arReduce: money(plan.arReduce),
    credit: money(plan.credit),
    residual: money(plan.residual),
  };
}
