// Summaries of the stock families: count (also of a draft), transfer, manual movement, returns and posting or editing
// production (requestFamilyTable.ts). What they value at the stock average uses the ledger's own rule.

import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { consignmentOwner } from '../services/consignmentVariant';
import { DRAFT_TO_POST, opnameBodyOf } from '../services/inventory/opnameDraftPost';
import { isInbound, manualMovementValue } from '../services/inventory/manualMovement';
import type { submitOpnameInTx } from '../services/inventory/opnameSubmit';
import { qtyAsOf } from '../services/inventory/stockAsOf';
import { estimateStockOut, type EstimatedStockValue } from '../services/inventory/stockOutEstimate';
import type { ProductionCosting } from '../services/production/productionCosting';
import { estimateProductionRun } from '../services/production/productionEstimate';
import { parseDraftPayload } from '../services/productionRunDraft';
import type { SubmitProductionRunInput } from '../services/productionRunSubmit';
import { previewPurchaseReturnInTx } from '../services/purchaseReturnSubmit';
import { planDeliveryReturnInTx } from '../services/salesReturnDeliveryPlan';
import { invoiceReturn, isDeliveryReturn, planSalesReturnInTx, type DeliveryReturnInput } from '../services/salesReturnPlan';
import { CreateStockTransferSchema } from '../services/stockTransfer';
import {
  CreatePurchaseReturnSchema, CreateSalesReturnSchema, CreateStockMovementSchema, CreateStockOpnameSchema, PostOpnameDraftSchema, UpdateProductionRunSchema, UpdateStockMovementSchema,
} from '../utils/schemas';
import { resolveWarehouseId } from '../utils/warehouseStock';
import { dated, goodsLine, ids, money, namesOf, oneLine, parseBody, postingDay, qtyText, refused, sum, text, warehouseNames, type CallInput, type Names, type ReaderInput } from './requestFamilies';
import type { BoundFamily, BoundSummary } from './requestFamilyTable';
import type { SummaryLine } from './requestSummary';

const ZERO = new Decimal(0);

/** Names of the items; the route refuses one that does not exist. */
async function itemNames(itemIds: string[]): Promise<Names['item']> {
  const { item } = await namesOf(null, itemIds, []);
  if (itemIds.some((id) => !item(id))) throw refused();
  return item;
}

/** The route refuses a count whose stock moved by more than this since the agent read it. */
const COUNT_TOLERANCE = 0.0005;

/** The Customer whose goods are counted or worked on; the route refuses one that is none. */
async function ownerOf(ownerId: string | null | undefined): Promise<Pick<BoundSummary, 'pihak'>> {
  return ownerId ? { pihak: oneLine((await consignmentOwner(prisma, ownerId)).name) } : {};
}

/** Only the lines that differ post something; a surplus comes in at the average. */
async function countSummary(body: Parameters<typeof submitOpnameInTx>[1]): Promise<BoundSummary> {
  const itemIds = body.items.map((l) => l.itemId);
  const found = await prisma.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, averageCost: true } });
  const average = new Map(found.map((i) => [i.id, i.averageCost.toString()]));
  const [system, item, warehouses, owner] = await Promise.all([
    qtyAsOf(prisma, { warehouseId: body.warehouseId, itemIds, day: body.date }), itemNames(itemIds), warehouseNames([body.warehouseId]), ownerOf(body.ownerPartyId),
  ]);
  if (body.items.some((l) => system.get(l.itemId)!.minus(l.expectedSystemStock).abs().gt(COUNT_TOLERANCE))) throw refused();
  const counted = body.items
    .map((l) => ({ ...l, difference: new Decimal(l.actualStock).minus(system.get(l.itemId)!.toDecimalPlaces(3)).toDecimalPlaces(3) }))
    .filter((l) => !l.difference.isZero());
  const less = counted.filter((l) => l.difference.lt(0));
  const taken = new Map((await estimateStockOut(prisma, less.map((l) => ({ itemId: l.itemId, quantity: l.difference.abs() })))).map((v, i) => [less[i].itemId, v]));
  const values: EstimatedStockValue[] = counted.map((l) => taken.get(l.itemId) ?? { value: l.difference.times(average.get(l.itemId)!).toDecimalPlaces(2), slack: new Decimal(1) });
  return {
    state: 'rupiah',
    total: sum(values.map((v) => v.value)),
    ...owner,
    tanggal: body.date,
    lines: counted.map((l, i) => ({
      ...item(l.itemId), arah: l.difference.gt(0) ? 'masuk' : 'keluar', qty: qtyText(l.difference.abs()), gudang: warehouses.get(body.warehouseId), jumlah: money(values[i].value), teks: text(l.reason, l.notes),
    })),
    slack: values.map((v) => v.slack),
    warnings: counted.length > 0 ? ['nilai_perkiraan'] : [],
    states: ['date', 'items', 'ownerPartyId', ...(counted.length > 0 ? ['warehouseId'] : [])],
  };
}

const stockCount = async (input: CallInput): Promise<BoundSummary> => countSummary(parseBody(CreateStockOpnameSchema, input));

/** The draft at the version in the arguments. Once it has another one the route refuses, and says what changed. */
async function stockCountDraft(input: ReaderInput): Promise<BoundSummary> {
  const { versi } = parseBody(PostOpnameDraftSchema, input);
  const draft = await prisma.stockOpnameDraft.findFirst({ where: { id: String(input.args.id), version: versi, status: 'Draft' }, include: DRAFT_TO_POST });
  if (!draft?.items.length) throw refused();
  const count = await countSummary(opnameBodyOf(draft));
  return {
    ...count,
    rujukan: [{ jenis: 'Draft opname', nomor: `${draft.draftNumber}, versi ${versi}, ${draft.items.length} baris` }],
    warnings: [
      ...(count.warnings ?? []),
      ...(draft.items.some((l) => l.changedById !== input.requesterId) ? ['baris_orang_lain' as const] : []),
      ...(draft.items.some((l) => l.recheckedAt) ? ['hitungan_dipastikan' as const] : []),
    ],
    states: ['versi'],
  };
}

async function transfer(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(CreateStockTransferSchema, input);
  const item = await itemNames(ids(body.items.map((l) => l.itemId)));
  // Both warehouses are listed by the name of their argument.
  return { state: 'tanpa_nilai', lines: body.items.map((l) => ({ ...item(l.itemId), qty: qtyText(l.quantity), teks: text(l.description) })), states: ['date', 'items'] };
}

type MovementType = Parameters<typeof isInbound>[0] & Parameters<typeof manualMovementValue>[0];
interface MovementRow { itemId: string; warehouseId: string | null; type: MovementType; quantity: number; unitCost?: number }

/** `cost` is absent when it cannot be told what the goods will be worth. */
async function movementSummary(row: MovementRow, cost: EstimatedStockValue | undefined): Promise<BoundSummary> {
  const [item, warehouses] = await Promise.all([itemNames([row.itemId]), warehouseNames(ids([row.warehouseId]))]);
  const comesIn = isInbound(row.type);
  return {
    state: cost ? 'rupiah' : 'tidak_diketahui',
    total: cost?.value,
    efekStok: comesIn ? 'masuk' : 'keluar',
    lines: [{
      ...item(row.itemId), arah: comesIn ? 'masuk' : 'keluar', qty: qtyText(row.quantity), gudang: warehouses.get(row.warehouseId ?? ''),
      ...(comesIn ? { harga: money(row.unitCost ?? 0) } : {}), ...(cost ? { jumlah: money(cost.value) } : {}),
    }],
    slack: cost && [cost.slack],
    warnings: comesIn || !cost ? [] : ['nilai_perkiraan'],
    fixed: row.warehouseId,
    states: ['date', 'itemId', 'quantity', ...(comesIn ? ['unitCost'] : [])],
  };
}

const typedCost = (row: MovementRow): EstimatedStockValue => ({ value: manualMovementValue(row.type, row.quantity, row.unitCost, 0).totalValue, slack: ZERO });

async function movement(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(CreateStockMovementSchema, input);
  const row = { ...body, type: body.movementType, warehouseId: await resolveWarehouseId(prisma, body.warehouseId) };
  return movementSummary(row, isInbound(row.type) ? typedCost(row) : (await estimateStockOut(prisma, [row]))[0]);
}

/** Goods going out are valued after the old row was taken back, which revalues what left since: that value is not known before. */
async function movementEdit(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(UpdateStockMovementSchema, input);
  const old = await prisma.stockMovement.findUnique({ where: { id: String(input.args.id) } });
  if (!old || old.isCancelled) throw refused();
  const row = { ...body, type: body.movementType, itemId: old.itemId, warehouseId: old.warehouseId };
  return {
    ...(await movementSummary(row, isInbound(row.type) ? typedCost(row) : undefined)),
    rujukan: [{ jenis: 'Mutasi stok yang diganti', nomor: `${old.movementNumber}, ${qtyText(old.quantity.toString())}`, jumlah: money(old.totalValue.toString()) }],
  };
}

/** Goods back from a Surat Jalan that is not billed: worth their cost, never a receivable. */
async function deliveryReturn(body: DeliveryReturnInput): Promise<BoundSummary> {
  const plan = await planDeliveryReturnInTx(prisma, body, { lock: false });
  const [names, warehouses] = await Promise.all([namesOf(plan.note.partyId, ids(plan.lines.map((l) => l.inventoryItemId)), []), warehouseNames(ids(plan.lines.map((l) => l.warehouseId)))]);
  // Only goods taken back into stock come off the cost, with the VAT of each line (salesReturnDeliverySubmit.ts).
  const total = plan.stockValue.plus(plan.taxAmount);
  return {
    ...(total.isZero() ? { state: 'tanpa_nilai' as const } : { state: 'rupiah' as const, total }),
    pihak: names.party,
    ...(plan.lines.some((l) => l.restock) ? { efekStok: 'masuk' as const } : {}),
    rujukan: [{ jenis: 'Surat Jalan', nomor: plan.note.doNumber }],
    lines: plan.lines.map((l) => ({
      ...goodsLine(names, l).line, jumlah: money((l.restock ? l.value : new Decimal(0)).plus(l.taxAmount)),
      ...(l.restock ? { arah: 'masuk' as const, gudang: warehouses.get(l.warehouseId ?? '') } : {}),
    })),
    states: ['date', 'deliveryOrderId', 'items'],
  };
}

async function salesReturn(input: CallInput): Promise<BoundSummary> {
  const body = invoiceReturn(parseBody(CreateSalesReturnSchema, input));
  if (isDeliveryReturn(body)) return deliveryReturn(body);
  const plan = await planSalesReturnInTx(prisma, body, { lock: false });
  const [names, warehouses] = await Promise.all([namesOf(plan.invoice.partyId, ids(plan.lines.map((l) => l.inventoryItemId)), []), warehouseNames(ids(plan.lines.map((l) => l.warehouseId)))]);
  return {
    state: 'rupiah',
    total: plan.totalReturn,
    pihak: names.party,
    ...(plan.lines.some((l) => l.restock) ? { efekStok: 'masuk' as const } : {}),
    rujukan: [{ jenis: 'Invoice', nomor: plan.invoice.invoiceNumber }],
    lines: plan.lines.map((l) => ({ ...goodsLine(names, l).line, jumlah: money(l.total), ...(l.restock ? { arah: 'masuk' as const, gudang: warehouses.get(l.warehouseId ?? '') } : {}) })),
    states: ['date', 'salesInvoiceId', 'items'],
  };
}

async function purchaseReturn(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(CreatePurchaseReturnSchema, input);
  const { amount, source } = await prisma.$transaction((tx) => previewPurchaseReturnInTx(tx, body));
  const [names, warehouses] = await Promise.all([namesOf(source.partyId, ids(source.lines.map((l) => l.itemId)), []), warehouseNames(ids(source.lines.map((l) => l.warehouseId)))]);
  return {
    state: 'rupiah',
    total: amount,
    pihak: names.party,
    tanggal: body.date,
    efekStok: 'keluar',
    rujukan: [{ jenis: source.kind === 'invoice' ? 'Invoice' : 'STT', nomor: source.number }],
    lines: source.lines.map((l) => ({
      ...goodsLine(names, { ...l, inventoryItemId: l.itemId, quantity: l.quantity.toNumber() }).line, gudang: warehouses.get(l.warehouseId), jumlah: money(l.apAmount),
    })),
    states: ['date', 'purchaseInvoiceId', 'goodsReceiptId', 'items'],
  };
}

/** Lines of a production run: the materials out and the results in, with their value when it is known. */
async function productionLines(body: Pick<SubmitProductionRunInput, 'inputs' | 'outputs'>, warehouseId: string | null, costing?: ProductionCosting): Promise<SummaryLine[]> {
  const [names, warehouses] = await Promise.all([namesOf(null, ids([...body.inputs, ...body.outputs].map((l) => l.itemId)), []), warehouseNames(ids([warehouseId]))]);
  const lineOf = (arah: 'keluar' | 'masuk', costs?: readonly { totalValue: number }[]) => (l: { itemId: string; quantity: number }, i: number): SummaryLine => ({
    ...names.item(l.itemId), arah, qty: qtyText(l.quantity), gudang: warehouses.get(warehouseId ?? ''), ...(costs ? { jumlah: money(costs[i].totalValue) } : {}),
  });
  return [...body.inputs.map(lineOf('keluar', costing?.inputLines)), ...body.outputs.map(lineOf('masuk', costing?.outputLines))];
}

/** The draft holds neither the rate of a cost standard nor the default warehouse: both are read again when it is posted. */
async function productionDraft({ args, requesterId }: ReaderInput): Promise<BoundSummary> {
  const draft = await prisma.productionRunDraft.findUnique({ where: { id: String(args.id) }, select: { payload: true } });
  if (!draft) throw refused();
  const body = parseDraftPayload(draft.payload);
  const { warehouseId, costing, costs, slack, total } = await estimateProductionRun(prisma, body, requesterId);
  return {
    state: 'rupiah', total, ...(await ownerOf(body.consignmentOwnerId)), tanggal: postingDay(body.date), lines: await productionLines(body, warehouseId, costing),
    // The results carry the value of all materials together.
    slack: [...slack, ...body.outputs.map(() => sum(slack))],
    warnings: ['nilai_perkiraan', ...(body.allowNegativeStock ? ['stok_minus' as const] : [])],
    fixed: { payload: draft.payload, warehouseId, costs: costs.map((c) => [c.costSide, c.basis, c.rate]) },
  };
}

/** The new lines. Their value depends on the stock after the old run was taken back, so it is not known before. */
async function productionEdit(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(UpdateProductionRunSchema, input);
  const run = await prisma.productionRun.findUnique({ where: { id: String(input.args.id) }, select: { isCancelled: true, updatedAt: true } });
  if (!run || run.isCancelled) throw refused();
  return {
    state: 'tidak_diketahui', ...(await ownerOf(body.consignmentOwnerId)), lines: await productionLines(body, await resolveWarehouseId(prisma, body.warehouseId)), warnings: body.allowNegativeStock ? ['stok_minus'] : [],
    states: ['date', 'allowNegativeStock', 'consignmentOwnerId'], fixed: run.updatedAt.toISOString(),
  };
}

export const STOCK_FAMILIES: Readonly<Record<string, BoundFamily>> = {
  opn_create: { read: stockCount, rounded: true },
  opn_draft_post: { read: stockCountDraft, rounded: true },
  stf_create: { read: dated(transfer) },
  inv_mov_create: { read: dated(movement), rounded: true },
  inv_mov_update: { read: dated(movementEdit) },
  sret_create: { read: dated(salesReturn) },
  pret_create: { read: purchaseReturn },
  prod_draft_post: { read: productionDraft, rounded: true },
  prod_run_update: { read: dated(productionEdit) },
};
