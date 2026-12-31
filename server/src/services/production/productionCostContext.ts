import type { InventoryItem, Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { assertBatchSource } from '../inventory/batchSource';
import { assertBatchQuantities, type BatchNeed } from '../inventory/batchAvailability';
import { assertStockAvailable, STOCK_INSUFFICIENT } from '../inventory/stockLocks';
import { hasCap } from '../permissionService';
import { costLineKey, type CostKeyLine } from '../productionRunLines';
import { resolveWarehouseId } from '../../utils/warehouseStock';
import { hasManualValuation, type CostingCostLine, type CostingOutputLine } from './productionCosting';

type Tx = Prisma.TransactionClient;

/**
 * Read-only loader for production costing (E6-R1): the run's items with their validation, the
 * input stock check at the production warehouse and the picked batches through assertBatchSource.
 * It decides no cost: each input is valued by the ledger row that takes it out (postOutbound in
 * productionPosting.ts, E3-R6), and a picked batch is traceability only (E6-R3): its remaining
 * quantity and warehouse are checked (batchAvailability.ts), its cost is not used. Submit and edit
 * call it once, under lockProductionStockInTx and at the point where the stock they check is current
 * (edit: after its old movements are reversed).
 *
 * resolveConversionCosts (E6-R6) locks the conversion cost rates to the master standards, and
 * assertManualHppAllowed (E6-R7) holds a manual HPP or typed main price to its reason and right:
 * every path that posts or queues a run calls both with the user whose right counts (submit/edit:
 * the poster, approve: the approver, queue: the sender).
 */

export interface ContextInputLine {
  itemId: string;
  quantity: number;
  sourceMovementId?: string | null;
  /** Sent by old drafts and forms; ignored (E6-R3). */
  batchUnitCost?: number | null;
}

export interface ContextOutputLine {
  itemId: string;
  quantity: number;
  unitPrice?: number | null;
  isByProduct?: boolean;
}

export interface ProductionCostContextInput {
  inputs: ReadonlyArray<ContextInputLine>;
  outputs: ReadonlyArray<ContextOutputLine>;
  allowNegativeStock?: boolean;
  negativeStockReason?: string | null;
}

export interface CostedInput {
  /** The picked batch, null without one. */
  sourceMovementId: string | null;
}

/** Where the inputs are taken from, and who takes them (for the bypass log). */
export interface ProductionStockScope {
  warehouseId: string;
  /** Log context of the stock check, e.g. 'productionRun.submit'. */
  context: string;
  userId?: string;
  /** Batches the edited run already took from: kept even outside the production warehouse (old runs). */
  keepBatchIds?: ReadonlySet<string>;
}

export interface ProductionCostContext {
  itemMap: Map<string, InventoryItem>;
  /** One entry per input line, same order. */
  inputs: CostedInput[];
}

const qtyText = (n: { toNumber(): number }) => n.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 3 });

/** Inputs must exist and be active; outputs must exist, be active and carry a valid price. */
function validateItems(body: ProductionCostContextInput, itemMap: Map<string, InventoryItem>): void {
  for (const input of body.inputs) {
    const item = itemMap.get(input.itemId);
    if (!item) throw new BusinessError('Item input tidak ditemukan.');
    if (!item.isActive) throw new BusinessError(`Item '${item.name}' tidak aktif.`);
  }
  for (const output of body.outputs) {
    const item = itemMap.get(output.itemId);
    if (!item) throw new BusinessError('Item output tidak ditemukan.');
    if (!item.isActive) throw new BusinessError(`Item output '${item.name}' tidak aktif.`);
    // A main output price may be empty or 0 (back-filled from the loaded HPP); only by-products
    // need an explicit NRV, and no price may be negative.
    if (output.isByProduct && (output.unitPrice == null || output.unitPrice < 0)) {
      throw new BusinessError(`NRV '${item.name}' wajib diisi (minimal 0).`);
    }
    if (!output.isByProduct && output.unitPrice != null && output.unitPrice < 0) {
      throw new BusinessError(`Harga/HPP '${item.name}' tidak boleh negatif.`);
    }
  }
}

/**
 * The inputs, lines of one item summed, must be in stock at the production warehouse (E6-R4): stock
 * held in another warehouse does not count. allowNegativeStock (the caller passed the
 * negative-stock gate) logs the shortage instead, for our own goods only: those of a Customer never go below 0.
 */
async function assertInputStock(
  tx: Tx, body: ProductionCostContextInput, stock: ProductionStockScope, itemMap: ReadonlyMap<string, Pick<InventoryItem, 'consignmentOwnerId'>>,
): Promise<void> {
  const consigned = body.inputs.filter((i) => itemMap.get(i.itemId)?.consignmentOwnerId);
  if (body.allowNegativeStock && consigned.length > 0) {
    await assertInputStock(tx, { ...body, inputs: consigned, allowNegativeStock: false }, stock, itemMap);
  }
  await assertStockAvailable(
    tx,
    body.inputs.map((input) => ({ itemId: input.itemId, warehouseId: stock.warehouseId, quantity: input.quantity })),
    {
      context: stock.context,
      userId: stock.userId,
      allowNegative: body.allowNegativeStock,
      reason: body.negativeStockReason,
      error: (s) => new BusinessError(
        `Stok '${s.itemName}' di gudang ${s.warehouseName} tidak cukup. Tersedia: ${qtyText(s.available)} ${s.unit}, dibutuhkan: ${qtyText(s.needed)} ${s.unit}. Buat penerimaan/transfer dulu.`,
        STOCK_INSUFFICIENT,
      ),
    },
  );
}

/**
 * Batch link per input. The batch must be an active inbound movement of the same item
 * (assertBatchSource), sit in the production warehouse and still hold what the run's lines on it
 * ask for (assertBatchQuantities). The client's batchUnitCost is ignored: the batch never values
 * the input.
 */
async function batchInputs(
  tx: Tx,
  inputs: ReadonlyArray<ContextInputLine>,
  itemMap: Map<string, InventoryItem>,
  stock: ProductionStockScope,
): Promise<CostedInput[]> {
  const out: CostedInput[] = [];
  const needs: BatchNeed[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!;
    const item = itemMap.get(input.itemId)!;
    if (!input.sourceMovementId) {
      out.push({ sourceMovementId: null });
      continue;
    }
    const batch = await assertBatchSource(tx, {
      sourceMovementId: input.sourceMovementId,
      inventoryItemId: input.itemId,
      itemName: item.name,
      inputLine: i + 1,
    });
    out.push({ sourceMovementId: batch.id });
    needs.push({ inputLine: i + 1, sourceMovementId: batch.id, quantity: input.quantity });
  }
  await assertBatchQuantities(tx, needs, { warehouseId: stock.warehouseId, keepBatchIds: stock.keepBatchIds });
  return out;
}

/**
 * Loads and validates the run's items, checks the input stock at the production warehouse, then
 * resolves each input's batch. Call it under lockProductionStockInTx.
 */
export async function loadProductionCostContext(
  tx: Tx,
  body: ProductionCostContextInput,
  stock: ProductionStockScope,
): Promise<ProductionCostContext> {
  const allItemIds = [...body.inputs.map((i) => i.itemId), ...body.outputs.map((o) => o.itemId)];
  const allItems = await tx.inventoryItem.findMany({ where: { id: { in: allItemIds } } });
  const itemMap = new Map(allItems.map((i) => [i.id, i]));
  validateItems(body, itemMap);
  await assertInputStock(tx, body, stock, itemMap);
  return { itemMap, inputs: await batchInputs(tx, body.inputs, itemMap, stock) };
}

// ---------------------------------------------------------------------------------------------
// Conversion cost rates (E6-R6, owner decision #12)
// ---------------------------------------------------------------------------------------------

/** Error code (400): a cost line names a standard that is missing, inactive or out of its scope. */
export const PRODUCTION_COST_STANDARD_INVALID = 'PRODUCTION_COST_STANDARD_INVALID';
/** Error code (403): a cost line without a standard, and the acting user lacks production.cost_adhoc. */
export const PRODUCTION_COST_ADHOC_FORBIDDEN = 'PRODUCTION_COST_ADHOC_FORBIDDEN';
/** Capability for cost lines without a master standard (Admin by default). */
export const PRODUCTION_COST_ADHOC_CAP = 'production.cost_adhoc';

type CostDb = Pick<Tx, 'productionCostStandard' | 'user' | 'inventoryItem'>;

export interface ConversionCostScope {
  /** The production warehouse; null when none resolves (a standard scoped to a warehouse then fails). */
  warehouseId: string | null;
  inputItemIds: ReadonlyArray<string>;
  mainOutputItemIds: ReadonlyArray<string>;
  /** Subject of the production.cost_adhoc right: who posts, approves or queues the run, not its creator. */
  actingUserId: string;
  /** The edited run's stored cost lines: a line sent back unchanged keeps its stored rate, unchecked. */
  storedCosts?: ReadonlyArray<CostKeyLine>;
}

export interface ResolvedConversionCosts {
  /** The cost lines to cost the run with, same order as sent. */
  costs: CostingCostLine[];
  /** The new lines without a standard, which used production.cost_adhoc (the poster audits them). */
  adhoc: CostingCostLine[];
}

type StandardRow = {
  id: string; name: string; isActive: boolean; costSide: string; basis: string; defaultRate: Prisma.Decimal;
  itemId: string | null; warehouseId: string | null;
  item: { name: string } | null; warehouse: { name: string } | null;
};

const invalidStandard = (message: string) => new BusinessError(message, PRODUCTION_COST_STANDARD_INVALID);

/** The standard must exist, be active, and match the run's warehouse and, when scoped to an item, its side. */
function checkStandard(line: number, c: CostingCostLine, s: StandardRow | undefined, scope: ConversionCostScope): StandardRow {
  if (!s) throw invalidStandard(`Standar biaya baris ke-${line} ('${c.description}') tidak ditemukan. Pilih standar biaya dari master.`);
  if (!s.isActive) throw invalidStandard(`Standar biaya '${s.name}' tidak aktif. Pilih standar biaya yang aktif.`);
  if (s.warehouseId && s.warehouseId !== scope.warehouseId) {
    throw invalidStandard(`Standar biaya '${s.name}' hanya berlaku di gudang ${s.warehouse?.name ?? s.warehouseId}, bukan di gudang produksi run ini.`);
  }
  if (s.itemId) {
    const itemName = s.item?.name ?? s.itemId;
    if (s.costSide === 'InputSide' && !scope.inputItemIds.includes(s.itemId)) {
      throw invalidStandard(`Standar biaya '${s.name}' hanya berlaku untuk bahan input '${itemName}', yang tidak ada di run ini.`);
    }
    if (s.costSide !== 'InputSide' && !scope.mainOutputItemIds.includes(s.itemId)) {
      throw invalidStandard(`Standar biaya '${s.name}' hanya berlaku untuk hasil utama '${itemName}', yang tidak ada di run ini.`);
    }
  }
  return s;
}

/** A standard of an item also applies to that item held for a Customer. */
async function withBaseItems(db: CostDb, scope: ConversionCostScope): Promise<ConversionCostScope> {
  const variants = await db.inventoryItem.findMany({
    where: { id: { in: [...scope.inputItemIds, ...scope.mainOutputItemIds] }, baseItemId: { not: null } }, select: { id: true, baseItemId: true },
  });
  const baseOf = new Map(variants.map((v) => [v.id, v.baseItemId!]));
  const withBase = (ids: ReadonlyArray<string>) => ids.flatMap((id) => [id, ...(baseOf.has(id) ? [baseOf.get(id)!] : [])]);
  return { ...scope, inputItemIds: withBase(scope.inputItemIds), mainOutputItemIds: withBase(scope.mainOutputItemIds) };
}

/**
 * The cost lines a run is costed with (E6-R6). A line with standardId takes rate, side and basis from
 * that active standard of the run's warehouse (or all warehouses) and item (or any item): what the
 * client sent for them is ignored. A line without a standard is ad hoc and needs production.cost_adhoc
 * held by the acting user, else 403. An edit keeps a line it sends back unchanged at the stored rate,
 * even when its standard changed or was switched off since. Read-only.
 */
export async function resolveConversionCosts(
  db: CostDb,
  costs: ReadonlyArray<CostingCostLine> | undefined,
  scope: ConversionCostScope,
): Promise<ResolvedConversionCosts> {
  const sent = costs ?? [];
  const keep = (scope.storedCosts ?? []).map(costLineKey);
  const kept = sent.map((c) => {
    const at = keep.indexOf(costLineKey(c));
    if (at < 0) return false;
    keep.splice(at, 1);
    return true;
  });
  const ids = [...new Set(sent.flatMap((c, i) => (!kept[i] && c.standardId ? [c.standardId] : [])))];
  const rows: StandardRow[] = ids.length === 0 ? [] : await db.productionCostStandard.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, name: true, isActive: true, costSide: true, basis: true, defaultRate: true, itemId: true, warehouseId: true,
      item: { select: { name: true } }, warehouse: { select: { name: true } },
    },
  });
  const standards = new Map(rows.map((s) => [s.id, s]));
  const costScope = rows.some((s) => s.itemId) ? await withBaseItems(db, scope) : scope;
  let mayAdhoc: boolean | undefined;
  const out: CostingCostLine[] = [];
  const adhoc: CostingCostLine[] = [];
  for (let i = 0; i < sent.length; i++) {
    const c = sent[i]!;
    if (kept[i]) {
      out.push(c);
    } else if (c.standardId) {
      const s = checkStandard(i + 1, c, standards.get(c.standardId), costScope);
      out.push({
        ...c,
        costSide: s.costSide as CostingCostLine['costSide'],
        basis: s.basis as CostingCostLine['basis'],
        rate: Number(s.defaultRate),
      });
    } else {
      mayAdhoc ??= await actingUserHasCap(db, scope.actingUserId, PRODUCTION_COST_ADHOC_CAP);
      if (!mayAdhoc) {
        throw new BusinessError(
          `Baris biaya '${c.description}' tanpa standar biaya butuh hak Biaya produksi ad-hoc. Pilih standar biaya dari master.`,
          PRODUCTION_COST_ADHOC_FORBIDDEN,
          403,
        );
      }
      out.push(c);
      adhoc.push(c);
    }
  }
  return { costs: out, adhoc };
}

async function actingUserHasCap(db: Pick<Tx, 'user'>, userId: string, capability: string): Promise<boolean> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { role: true, isActive: true } });
  return !!user && user.isActive && (await hasCap(user.role, capability));
}

/** A payload's lines, as the cost scope reads them. */
export interface ScopedRunBody {
  warehouseId?: string | null;
  inputs: ReadonlyArray<{ itemId: string }>;
  outputs: ReadonlyArray<{ itemId: string; isByProduct?: boolean }>;
  costs?: ReadonlyArray<CostingCostLine>;
}

/**
 * resolveConversionCosts for a run body whose warehouse may still be the default one: the paths
 * that post or queue a run (draft save and post, edit, edit request, resubmit, approve).
 */
export async function resolveRunConversionCosts(
  db: CostDb & Pick<Tx, 'warehouse'>,
  body: ScopedRunBody,
  actor: { actingUserId: string; storedCosts?: ReadonlyArray<CostKeyLine> },
): Promise<ResolvedConversionCosts> {
  if (!body.costs?.length) return { costs: [], adhoc: [] };
  return resolveConversionCosts(db, body.costs, {
    warehouseId: await resolveWarehouseId(db as Tx, body.warehouseId),
    inputItemIds: body.inputs.map((l) => l.itemId),
    mainOutputItemIds: body.outputs.filter((o) => !o.isByProduct).map((o) => o.itemId),
    ...actor,
  });
}

// ---------------------------------------------------------------------------------------------
// Manual HPP and typed main output prices (E6-R7, owner decision #13)
// ---------------------------------------------------------------------------------------------

/** Error code (400): a manual HPP or typed main price without a reason of HPP_REASON_MIN_LENGTH characters. */
export const PRODUCTION_HPP_REASON_REQUIRED = 'PRODUCTION_HPP_REASON_REQUIRED';
/** Error code (403): a manual HPP or typed main price, and the acting user lacks production.hpp_override. */
export const PRODUCTION_HPP_OVERRIDE_FORBIDDEN = 'PRODUCTION_HPP_OVERRIDE_FORBIDDEN';
/** Capability for a manual HPP or a typed main output price (Admin by default). */
export const PRODUCTION_HPP_OVERRIDE_CAP = 'production.hpp_override';
export const HPP_REASON_MIN_LENGTH = 10;

export interface ManualHppBody {
  hppOverride?: number | null;
  hppOverrideReason?: string | null;
  outputs: ReadonlyArray<Pick<CostingOutputLine, 'unitPrice' | 'isByProduct'>>;
}

/**
 * A run whose main outputs are valued by hand (hasManualValuation) needs a reason of at least
 * HPP_REASON_MIN_LENGTH characters (400) and the acting user's production.hpp_override (403). The cap
 * itself (at most the computed cost) is computeProductionCosting's. Read-only; no-op otherwise.
 */
export async function assertManualHppAllowed(db: Pick<Tx, 'user'>, body: ManualHppBody, actingUserId: string): Promise<void> {
  if (!hasManualValuation(body)) return;
  if ((body.hppOverrideReason?.trim().length ?? 0) < HPP_REASON_MIN_LENGTH) {
    throw new BusinessError(
      'HPP manual atau harga hasil yang diketik wajib disertai alasan (minimal 10 karakter).',
      PRODUCTION_HPP_REASON_REQUIRED,
    );
  }
  if (!(await actingUserHasCap(db, actingUserId, PRODUCTION_HPP_OVERRIDE_CAP))) {
    throw new BusinessError(
      'HPP manual atau harga hasil yang diketik butuh hak Ubah HPP produksi. Kosongkan HPP manual dan harga hasil utama agar dihitung sistem.',
      PRODUCTION_HPP_OVERRIDE_FORBIDDEN,
      403,
    );
  }
}
