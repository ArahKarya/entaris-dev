import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { resolveWarehouseId } from '../../utils/warehouseStock';
import { estimateStockOut } from '../inventory/stockOutEstimate';
import type { SubmitProductionRunInput } from '../productionRunSubmit';
import { assertConsignmentRun, withFreeByProducts } from './consignmentRun';
import { assertManualHppAllowed, loadProductionCostContext, resolveRunConversionCosts } from './productionCostContext';
import { computeProductionCosting, type CostingCostLine, type ProductionCosting } from './productionCosting';

type Tx = Prisma.TransactionClient;

export interface ProductionEstimate {
  warehouseId: string;
  costing: ProductionCosting;
  /** Conversion costs at the rate, side and basis they are posted with. */
  costs: CostingCostLine[];
  /** Per input, how far rounding alone may move its value. */
  slack: Decimal[];
  /** One side of the journal: the materials and the conversion cost. */
  total: Decimal;
}

/** The costing of `body` with the inputs at what the stock ledger would take out now, and how far rounding may move each. */
export async function estimateCosting(db: Tx, body: SubmitProductionRunInput, costs: CostingCostLine[]): Promise<Pick<ProductionEstimate, 'costing' | 'slack'>> {
  const consumed = await estimateStockOut(db, body.inputs);
  const items = await db.inventoryItem.findMany({ where: { id: { in: [...body.inputs, ...body.outputs].map((l) => l.itemId) } }, select: { id: true, unit: true } });
  const units = new Map(items.map((i) => [i.id, i.unit]));
  const costing = computeProductionCosting({
    inputs: body.inputs.map((line, i) => ({ quantity: line.quantity, unit: units.get(line.itemId) ?? null, value: consumed[i].value })),
    outputs: body.outputs.map((line) => ({ ...line, unit: units.get(line.itemId) ?? null })),
    costs,
    hppOverride: body.hppOverride,
  });
  return { costing, slack: consumed.map((c) => c.slack) };
}

/**
 * What submitProductionRunInTx would post now, without posting or locking: the same checks and costing,
 * with the inputs at what the stock ledger would take out. Throws the same BusinessError as it.
 */
export async function estimateProductionRun(db: Tx, sent: SubmitProductionRunInput, actingUserId: string): Promise<ProductionEstimate> {
  const body = withFreeByProducts(sent);
  const warehouseId = await resolveWarehouseId(db, body.warehouseId);
  if (!warehouseId) throw new BusinessError('Gudang produksi wajib dipilih. Pilih gudang di form atau jadikan salah satu gudang sebagai bawaan.');
  await assertConsignmentRun(db, body);
  await loadProductionCostContext(db, body, { warehouseId, context: 'productionRun.estimate', userId: actingUserId });
  const conversion = await resolveRunConversionCosts(db, { ...body, warehouseId }, { actingUserId });
  await assertManualHppAllowed(db, body, actingUserId);
  const { costing, slack } = await estimateCosting(db, body, conversion.costs);
  const { inputCredits, toConversion, toCogs } = costing.journalPlan;
  return { warehouseId, costing, costs: conversion.costs, slack, total: inputCredits.reduce((sum, l) => sum.plus(l.amount), new Decimal(toConversion).plus(toCogs)) };
}
