import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { resolveWarehouseId } from '../utils/warehouseStock';
import { assertManualHppAllowed, loadProductionCostContext, resolveConversionCosts } from './production/productionCostContext';
import { assertNoConsignedPrices, withConsignedOutputs } from './production/consignmentRun';
import { passHppApproval } from './production/hppPosting';
import {
  lockProductionStockInTx,
  persistProductionRunDetails,
  postProductionEffectsInTx,
  recordAdhocCostAudit,
} from './production/productionPosting';

type Tx = Prisma.TransactionClient;

export interface SubmitProductionRunInput {
  date: string;
  // Optional: when caller provides a warehouseId we use it as the production
  // location. Otherwise resolveWarehouseId falls back to the default. One of
  // the two must resolve, else the service throws.
  warehouseId?: string | null;
  // The Customer the run processes consigned goods for; without one it runs on own goods only.
  consignmentOwnerId?: string | null;
  // Optional batch tracking: sourceMovementId is the picked inbound batch, traceability only (its
  // remaining quantity is checked; the value ledger values every input). batchUnitCost is still
  // accepted from old drafts and ignored.
  inputs: Array<{
    itemId: string;
    quantity: number;
    sourceMovementId?: string | null;
    batchUnitCost?: number | null;
  }>;
  outputs: Array<{ itemId: string; quantity: number; unitPrice?: number | null; isByProduct?: boolean }>;
  // Cost components + HPP loading. A line with standardId is costed at that standard's rate, side
  // and basis (the sent ones are ignored); a line without one needs production.cost_adhoc (E6-R6).
  costs?: Array<{
    standardId?: string | null;
    description: string;
    costSide: 'InputSide' | 'OutputSide';
    basis: 'InputQty' | 'OutputQty' | 'Fixed';
    rate: number;
    costAccountId?: string | null;
  }>;
  hppOverride?: number | null;
  // Why the HPP was set by hand or a main price typed; required (>= 10 characters) with either (E6-R7).
  hppOverrideReason?: string | null;
  // Traceability: which master processes were run (multi-select, optional).
  processIds?: string[];
  notes?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  referenceNumber?: string | null;
  allowNegativeStock?: boolean;
  negativeStockReason?: string | null;
  // OEE tracking (all optional): run-level shift window + break (planned production time).
  plannedStart?: Date | string | null;
  plannedEnd?: Date | string | null;
  breakStart?: Date | string | null;
  breakEnd?: Date | string | null;
  // Machines running in parallel; OEE computed per machine + line aggregate.
  runMachines?: Array<{ machineId: string; startAt?: Date | string | null; endAt?: Date | string | null }>;
  shift?: string | null;
  shiftLead?: string | null;
  manpowerCount?: number | null;
  // OEE output is derived from the input/output item lines (no manual good/reject).
  downtimes?: Array<{ machineId?: string | null; category: string; reason?: string | null; durationMin: number }>;
  // Single-machine fields, ignored by the multi-machine OEE compute (kept nullable).
  machineId?: string | null;
  startAt?: Date | string | null;
  endAt?: Date | string | null;
}

/** Who the posting acts for, when that is not the run's creator. */
export interface ProductionPostingActor {
  /**
   * Subject of the rights the posting checks (production.cost_adhoc, production.hpp_override): the approver of a queued
   * run, the user who posts a draft. Defaults to `userId`, the creator the run is recorded under.
   */
  actingUserId?: string;
  /** Stops after costing with an HppPreview that carries the variance; the caller rolls everything back. */
  previewHpp?: boolean;
}

/**
 * Submit a production run: take its PR number, lock its items, load and check it
 * (productionCostContext, with the conversion cost rates from the master standards), create the
 * run, then post its stock through the value ledger, cost it from the values the inputs took out,
 * post the COGS auto-settle and journal JV-<runNumber> (productionPosting), and persist the costing.
 * A value typed below the cost needs the approver role (production/hppApproval.ts).
 */
export async function submitProductionRunInTx(
  tx: Tx,
  sent: SubmitProductionRunInput,
  userId: string,
  actor: ProductionPostingActor = {},
) {
  const actingUserId = actor.actingUserId ?? userId;
  const txDate = new Date(sent.date);
  const fiscalYear = await getOpenFiscalYear(tx, txDate, { label: 'produksi' });

  // A warehouse is required so inventory_stocks stays in sync with inventory_items.currentStock
  // (a null warehouse causes drift). Use sent.warehouseId, else the default, else reject.
  const productionWarehouseId = await resolveWarehouseId(tx, sent.warehouseId);
  if (!productionWarehouseId) {
    throw new BusinessError(
      'Gudang produksi wajib dipilih. Pilih gudang di form atau jadikan salah satu gudang sebagai bawaan.',
    );
  }

  // Lock order (productionPosting.ts): the PR number, then the items, then SM/JV numbers.
  const runNumber = await generateDocumentNumber(tx, 'PR', txDate, fiscalYear.id);
  const body = await withConsignedOutputs(tx, sent);
  assertNoConsignedPrices(body);
  await lockProductionStockInTx(tx, { warehouseId: productionWarehouseId, inputs: body.inputs, outputs: body.outputs });

  const { itemMap, inputs: costedInputs } = await loadProductionCostContext(tx, body, {
    warehouseId: productionWarehouseId,
    context: 'productionRun.submit',
    userId,
  });
  const conversion = await resolveConversionCosts(tx, body.costs, {
    warehouseId: productionWarehouseId,
    inputItemIds: body.inputs.map((l) => l.itemId),
    mainOutputItemIds: body.outputs.filter((o) => !o.isByProduct).map((o) => o.itemId),
    actingUserId,
  });
  await assertManualHppAllowed(tx, body, actingUserId);

  const run = await tx.productionRun.create({
    data: {
      runNumber,
      date: txDate,
      notes: body.notes || null,
      consignmentOwnerId: body.consignmentOwnerId || null,
      referenceType: body.referenceType || null,
      referenceId: body.referenceId || null,
      referenceNumber: body.referenceNumber || null,
      // OEE capture fields (optional). Single machineId/startAt/endAt are persisted for
      // backward compat but not used in the OEE compute below.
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
      fiscalYearId: fiscalYear.id,
      createdById: userId,
    },
  });

  const costing = await postProductionEffectsInTx(tx, {
    run: { id: run.id, runNumber },
    date: txDate,
    fiscalYearId: fiscalYear.id,
    warehouseId: productionWarehouseId,
    notes: body.notes || null,
    userId,
    inputs: body.inputs,
    outputs: body.outputs,
    costs: conversion.costs,
    hppOverride: body.hppOverride,
    costedInputs,
    itemMap,
    revision: false,
  });
  await passHppApproval(tx, {
    run: { id: run.id, runNumber }, edits: false, variance: costing.loweredValue, reason: body.hppOverrideReason, userId, actor,
  });
  await recordAdhocCostAudit(tx, { run: { id: run.id, runNumber }, actingUserId, lines: conversion.adhoc });

  await persistProductionRunDetails(tx, run.id, { body, warehouseId: productionWarehouseId, costedInputs, costing });

  return tx.productionRun.findUnique({
    where: { id: run.id },
    include: {
      items: {
        include: {
          item: { select: { id: true, name: true, unit: true, code: true } },
        },
      },
    },
  });
}
