import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { cancelTrail } from '../utils/cancelClaim';
import { assertPeriodOpen, assertPeriodsOpen } from '../utils/periodGuard';
import { resolveWarehouseId } from '../utils/warehouseStock';
import type { ProductionPostingActor, SubmitProductionRunInput } from './productionRunSubmit';
import { dropBackfilledOutputPrices, keepsHppReason, runValueUnchanged, type RunValueSnapshot } from './productionRunLines';
import { assertManualHppAllowed, loadProductionCostContext, resolveConversionCosts } from './production/productionCostContext';
import { assertNoConsignedPrices, withConsignedOutputs } from './production/consignmentRun';
import { passHppApproval } from './production/hppPosting';
import {
  clearProductionRunDetails,
  clearProductionRunHeaderDetails,
  lockProductionStockInTx,
  persistProductionRunDetails,
  persistProductionRunHeaderDetails,
  postProductionEffectsInTx,
  recordAdhocCostAudit,
  reverseProductionEffectsInTx,
} from './production/productionPosting';

type Tx = Prisma.TransactionClient;

/** The run row's fields an edit sets that carry no value (header and OEE capture). */
function runHeaderData(body: SubmitProductionRunInput) {
  return {
    notes: body.notes || null,
    consignmentOwnerId: body.consignmentOwnerId || null,
    referenceType: body.referenceType || null,
    referenceId: body.referenceId || null,
    referenceNumber: body.referenceNumber || null,
    // OEE capture fields, cleared when omitted. Single machineId/startAt/endAt are
    // kept for backward compat only.
    machineId: body.machineId ?? null,
    shift: body.shift ?? null,
    shiftLead: body.shiftLead ?? null,
    manpowerCount: body.manpowerCount ?? null,
    startAt: body.startAt ? new Date(body.startAt) : null,
    endAt: body.endAt ? new Date(body.endAt) : null,
    plannedStart: body.plannedStart ? new Date(body.plannedStart) : null,
    plannedEnd: body.plannedEnd ? new Date(body.plannedEnd) : null,
    breakStart: body.breakStart ? new Date(body.breakStart) : null,
    breakEnd: body.breakEnd ? new Date(body.breakEnd) : null,
    // good_qty/reject_qty columns are unused; OEE quality/output is derived from
    // the run's item lines (persistOeeInTx).
  };
}

const sumQty = (lines: ReadonlyArray<{ quantity: number }>) => lines.reduce((s, l) => s + l.quantity, 0);

/**
 * Edit a production run. An edit that leaves everything the run is costed from as stored
 * (runValueUnchanged: machine, shift, notes, OEE times, processes) rewrites only the header and
 * OEE rows and keeps the posted stock and journal. Any other edit undoes its effects (movements
 * taken back at their values with the value true-up, journals voided, record kept), then posts the
 * new data through the value ledger, costed from the restored book, with a revision journal
 * JV-{runNumber}-R{n}: its outputs are received again at the edit, so when goods of an output went
 * out since, the true-up and the new rows set the average from the edit's book. Cancelled runs
 * are rejected. Balances move per journal line, through the cancel model and postJournal.
 * Conversion cost lines are costed at their standard's rate, except a stored line sent back
 * unchanged, which keeps its stored rate (E6-R6).
 */
export async function editProductionRunInTx(
  tx: Tx,
  runId: string,
  submitted: SubmitProductionRunInput,
  userId: string,
  actor: ProductionPostingActor = {},
) {
  const actingUserId = actor.actingUserId ?? userId;
  // Lock order (productionPosting.ts): the run row first, so a concurrent cancel or edit of the
  // same run waits here and then sees its outcome, then the items.
  await tx.$queryRaw`SELECT id FROM production_runs WHERE id = ${runId} FOR UPDATE`;
  const oldRun = await tx.productionRun.findUnique({ where: { id: runId } });
  if (!oldRun) throw new BusinessError('Data proses produksi tidak ditemukan.');
  if (oldRun.isCancelled) throw new BusinessError('Proses produksi yang sudah dibatalkan tidak bisa diubah.');

  // Not sent: the run stays the Customer's it was.
  const owned = await withConsignedOutputs(tx, {
    ...submitted, consignmentOwnerId: submitted.consignmentOwnerId === undefined ? oldRun.consignmentOwnerId : submitted.consignmentOwnerId,
  });

  // Back-filled prices the form sent back are dropped, so the new HPP refills them (E6-R8). Read
  // before the details are cleared; the run row is locked above.
  const oldLines = await tx.productionRunItem.findMany({
    where: { productionRunId: runId, lineType: 'Output' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { itemId: true, lineType: true, isByProduct: true, unitPrice: true, priceIsManual: true },
  });
  // Batches the run already took from stay pickable outside the production warehouse (runs from
  // before owner decision #10).
  const oldBatchLines = await tx.productionRunItem.findMany({
    where: { productionRunId: runId, lineType: 'Input', sourceMovementId: { not: null } },
    select: { sourceMovementId: true },
  });
  const keepBatchIds = new Set(oldBatchLines.map((l) => l.sourceMovementId!));
  const storedCosts = await tx.productionRunCost.findMany({
    where: { productionRunId: runId },
    select: { standardId: true, description: true, costSide: true, basis: true, rate: true, costAccountId: true },
  });
  const sentBody: SubmitProductionRunInput = {
    ...owned,
    outputs: dropBackfilledOutputPrices(
      owned.outputs,
      oldLines.map((l) => ({ ...l, unitPrice: l.unitPrice == null ? null : Number(l.unitPrice) })),
      oldRun.computedHpp == null ? null : Number(oldRun.computedHpp),
    ),
  };

  assertNoConsignedPrices(sentBody);

  // Old journals and auto-settle are voided and new ones posted on body.date: both periods must be
  // open. Checked before anything is reversed, and again here when an approved edit is executed.
  const txDate = new Date(sentBody.date);
  if (isNaN(txDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  await assertPeriodsOpen(tx, [{ date: oldRun.date }, { fiscalYearId: oldRun.fiscalYearId, date: oldRun.date }], 'produksi');
  const fiscalYear = await assertPeriodOpen(tx, { date: txDate }, 'produksi');

  const productionWarehouseId = await resolveWarehouseId(tx, sentBody.warehouseId);
  if (!productionWarehouseId) {
    throw new BusinessError(
      'Gudang produksi wajib dipilih. Pilih gudang di form atau jadikan salah satu gudang sebagai bawaan.',
    );
  }
  const conversion = await resolveConversionCosts(tx, sentBody.costs, {
    warehouseId: productionWarehouseId,
    inputItemIds: sentBody.inputs.map((l) => l.itemId),
    mainOutputItemIds: sentBody.outputs.filter((o) => !o.isByProduct).map((o) => o.itemId),
    actingUserId,
    storedCosts,
  });
  const storedLines = await loadValueLines(tx, runId);
  const stored: RunValueSnapshot = {
    date: oldRun.date, lines: storedLines, costs: storedCosts, hppOverridden: oldRun.hppOverridden, computedHpp: oldRun.computedHpp,
  };
  const costedBody: SubmitProductionRunInput = { ...sentBody, costs: conversion.costs };
  const valueKept = editKeepsValue(stored, { body: costedBody, txDate, warehouseId: productionWarehouseId });
  // A manual valuation kept with everything it is costed from keeps its reason and needs no new
  // check (E6-R7): its variance cannot move. Re-costing it, or a new reason, needs a reason and
  // the acting user's production.hpp_override.
  const keepsManual = valueKept && keepsHppReason(sentBody.hppOverrideReason, oldRun.hppOverrideReason);
  const body: SubmitProductionRunInput = {
    ...costedBody,
    hppOverrideReason: keepsManual ? oldRun.hppOverrideReason : sentBody.hppOverrideReason,
  };
  if (!keepsManual) await assertManualHppAllowed(tx, body, actingUserId);
  if (valueKept) {
    // Archived before the header update, so the revision holds the run as it was (E7-R14).
    await clearProductionRunHeaderDetails(tx, runId, { userId });
    await tx.productionRun.update({
      where: { id: runId },
      data: { ...runHeaderData(body), ...(oldRun.hppManualOverride ? { hppOverrideReason: body.hppOverrideReason?.trim() || null } : {}) },
    });
    await persistProductionRunHeaderDetails(tx, runId, body, {
      inputQty: sumQty(body.inputs),
      produkQty: sumQty(body.outputs.filter((o) => !o.isByProduct)),
      sampingQty: sumQty(body.outputs.filter((o) => o.isByProduct)),
    });
    return loadEditedRun(tx, runId);
  }

  // One lock for the old run's items and the new lines, before the reversal: the stock checked
  // after the reversal cannot change before commit.
  await lockProductionStockInTx(tx, { runId, warehouseId: productionWarehouseId, inputs: body.inputs, outputs: body.outputs });

  await reverseProductionEffectsInTx(tx, { id: runId, runNumber: oldRun.runNumber }, {
    mode: 'edit',
    allowNegativeStock: body.allowNegativeStock,
    negativeStockReason: body.negativeStockReason,
    userId,
    trail: cancelTrail(userId, 'Revisi produksi'),
  });
  // The old lines, costs, processes and OEE rows are archived to document_revisions first (E7-R14).
  await clearProductionRunDetails(tx, runId, { userId });

  // Loaded after the reversal, so inputs and batches are checked against the restored stock (the
  // run's own consumption is back in its batches); the ledger then values them from the restored book.
  const { itemMap, inputs: costedInputs } = await loadProductionCostContext(tx, body, {
    warehouseId: productionWarehouseId,
    context: 'productionRun.edit',
    userId,
    keepBatchIds,
  });

  await tx.productionRun.update({
    where: { id: runId },
    data: { ...runHeaderData(body), date: txDate, fiscalYearId: fiscalYear.id },
  });

  const costing = await postProductionEffectsInTx(tx, {
    run: { id: runId, runNumber: oldRun.runNumber },
    date: txDate,
    fiscalYearId: fiscalYear.id,
    warehouseId: productionWarehouseId,
    notes: body.notes || null,
    userId,
    inputs: body.inputs,
    outputs: body.outputs,
    costs: body.costs,
    hppOverride: body.hppOverride,
    costedInputs,
    itemMap,
    revision: true,
  });

  await passHppApproval(tx, {
    run: { id: runId, runNumber: oldRun.runNumber }, edits: true, variance: costing.loweredValue, reason: body.hppOverrideReason, userId, actor,
  });
  await persistProductionRunDetails(tx, runId, { body, warehouseId: productionWarehouseId, costedInputs, costing });
  await recordAdhocCostAudit(tx, { run: { id: runId, runNumber: oldRun.runNumber }, actingUserId, lines: conversion.adhoc });

  return loadEditedRun(tx, runId);
}

function loadEditedRun(tx: Tx, runId: string) {
  return tx.productionRun.findUnique({
    where: { id: runId },
    include: {
      items: { include: { item: { select: { id: true, name: true, unit: true, code: true } } } },
    },
  });
}

/** The stored lines runValueUnchanged compares against. */
function loadValueLines(tx: Tx, runId: string): Promise<RunValueSnapshot['lines']> {
  return tx.productionRunItem.findMany({
    where: { productionRunId: runId },
    select: {
      itemId: true, lineType: true, quantity: true, unitPrice: true, isByProduct: true,
      priceIsManual: true, sourceMovementId: true, warehouseId: true,
    },
  });
}

/** runValueUnchanged against the stored lines, cost lines and HPP override of the run. */
function editKeepsValue(
  stored: RunValueSnapshot,
  next: { body: SubmitProductionRunInput; txDate: Date; warehouseId: string },
): boolean {
  return runValueUnchanged(stored, {
    date: next.txDate,
    warehouseId: next.warehouseId,
    inputs: next.body.inputs,
    outputs: next.body.outputs,
    costs: next.body.costs,
    hppOverride: next.body.hppOverride,
  });
}
