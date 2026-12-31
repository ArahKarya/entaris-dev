import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { journalFamilyWhere } from '../../utils/journalFamily';
import type { CancelTrail } from '../../utils/cancelClaim';
import type { JournalLineInput } from '../../utils/journalLineRules';
import { systemAccounts } from '../systemAccounts';
import { reverseCogsSettlementsByTrigger } from '../cogsBackfillReverse';
import { persistOeeInTx } from '../oee';
import { archiveDocumentRevisionInTx, DOCUMENT_REVISION_TYPES } from '../documentRevisions';
import { consignedItemIds } from '../consignmentVariant';
import { buildProductionRunLineItems } from '../productionRunLines';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { cancelJournalsInTx, findDocumentJournals } from '../ledger/cancelJournals';
import { postJournal } from '../ledger/postJournal';
import { productionDiffAccounts } from '../ledger/systemRoleAccounts';
import { assertStockAvailable, lockInventoryRows, STOCK_INSUFFICIENT, type StockShortage } from '../inventory/stockLocks';
import { postInbound, postOutbound, reverseDocumentMovements } from '../inventory/inventoryLedger';
import { postReversalValueJournals } from '../inventory/reversalValueJournal';
import { consumerDocumentList, findMovementConsumers } from '../inventory/movementConsumers';
import {
  computeProductionCosting,
  type CostingCostLine,
  type CostingOutputLine,
  type ProductionCosting,
  type ProductionJournalPlan,
} from './productionCosting';
import type { CostedInput } from './productionCostContext';

/**
 * Production posting (E6-R1): the one place a run's effects are written and undone. Submit and edit
 * post through postProductionEffectsInTx, edit and cancel undo through reverseProductionEffectsInTx,
 * and the journal goes through postJournal (owner decision #14: source SYSTEM_DOC, the document
 * account rule, balances applied per line). Stock and value move through the inventory value ledger
 * (E3-R6, PR-6.4e) in a fixed order: every input out through postOutbound (the ledger decides its
 * value), the actual values into computeProductionCosting, every output in through postInbound at its
 * line value (a by-product at NRV 0 included: it dilutes the average), then the journal of the same
 * amounts: the conversion total CR PRODUCTION_CONVERSION, a manual valuation's variance DR
 * PRODUCTION_VARIANCE (E6-R7), the rounding rest to COGS. Reversal takes every row back at its own
 * value (reverseDocumentMovements) with the value true-up of a cancel (E6-R10, PR-6.12).
 *
 * Lock order (services/inventory/stockLocks.ts): the run (submit: its PR number; edit: the run row;
 * cancel: the cancel claim), then lockProductionStockInTx once with every item of the run, old and
 * new, then the SM and JV numbers (true-up journals first) and the accounts postJournal locks.
 */

type Tx = Prisma.TransactionClient;

interface RunRef {
  id: string;
  runNumber: string;
}

interface MovementContext {
  run: RunRef;
  date: Date;
  fiscalYearId: string;
  warehouseId: string;
  notes: string | null;
  userId: string;
}

const PRODUCTION_REFERENCE = 'ProductionRun';

/** Journal base number of a run; edits post `<base>-R<n>` revisions under it. */
export const productionJournalBase = (runNumber: string): string => `JV-${runNumber}`;

/** Text that opens the conversion credit line (`<text>: <run number>`); the cost report finds the line by it after a remap. */
export const CONVERSION_LINE_TEXT = 'Biaya konversi dibebankan';

/**
 * Number of the next revision journal of `base`: `<base>-R<n>` with n one above the highest
 * existing `-R<n>` in its family (cancelled ones included), starting at 1. Counting cancelled
 * journals instead repeated -R1 for a run posted without an original journal (P2002).
 */
export async function nextRevisionNumber(tx: Tx, base: string): Promise<string> {
  const family = await tx.journalEntry.findMany({
    where: journalFamilyWhere(base),
    select: { entryNumber: true },
  });
  const prefix = `${base}-R`;
  const highest = family.reduce((max, { entryNumber }) => {
    const rest = entryNumber.startsWith(prefix) ? entryNumber.slice(prefix.length) : '';
    return /^\d+$/.test(rest) ? Math.max(max, Number(rest)) : max;
  }, 0);
  return `${prefix}${highest + 1}`;
}

// ---------------------------------------------------------------------------------------------
// Stock through the value ledger
// ---------------------------------------------------------------------------------------------

const movementFields = (ctx: MovementContext) => ({
  warehouseId: ctx.warehouseId,
  date: ctx.date,
  fiscalYearId: ctx.fiscalYearId,
  createdById: ctx.userId,
  referenceType: PRODUCTION_REFERENCE,
  referenceId: ctx.run.id,
  referenceNumber: ctx.run.runNumber,
  notes: ctx.notes,
});

/**
 * Takes every input out through postOutbound, in item id order (lines of one item in line order:
 * a later line takes the value the earlier one left, the last one up to the whole remainder), and
 * returns the value each line took out (−valueDelta), in line order. The picked batch is stored as
 * the row's back-link only.
 */
async function consumeInputs(
  tx: Tx,
  ctx: MovementContext,
  lines: ReadonlyArray<{ itemId: string; quantity: number; sourceMovementId: string | null }>,
): Promise<Decimal[]> {
  const order = lines.map((line, index) => ({ line, index }))
    .sort((a, b) => (a.line.itemId < b.line.itemId ? -1 : a.line.itemId > b.line.itemId ? 1 : a.index - b.index));
  const values: Decimal[] = new Array(lines.length);
  for (const { line, index } of order) {
    const posted = await postOutbound(tx, {
      ...movementFields(ctx),
      itemId: line.itemId,
      movementType: 'Out',
      quantity: line.quantity,
      // Batch back-link so /items/:id/batches can sum consumption from every source.
      sourceMovementId: line.sourceMovementId,
    });
    values[index] = posted.valueDelta.negated();
  }
  return values;
}

/**
 * Locks every item a production transaction touches, once and before its first stock write or SM/JV
 * number (stockLocks.ts LOCK ORDER): the items of the run's active movements (an edit or cancel
 * reverses them; their rows at the movement warehouse) and the new input and output lines at the
 * production warehouse. The cost context and the ledger read stock and value only after this.
 */
export async function lockProductionStockInTx(
  tx: Tx,
  args: {
    /** The run being edited or cancelled; omitted for a new run. */
    runId?: string;
    /** The production warehouse of the new lines; omitted for a cancel. */
    warehouseId?: string;
    inputs?: ReadonlyArray<{ itemId: string }>;
    outputs?: ReadonlyArray<{ itemId: string }>;
  },
): Promise<void> {
  const old = args.runId
    ? await tx.stockMovement.findMany({
      where: { referenceType: PRODUCTION_REFERENCE, referenceId: args.runId, isCancelled: false },
      select: { itemId: true, warehouseId: true },
    })
    : [];
  const newItemIds = [...(args.inputs ?? []), ...(args.outputs ?? [])].map((l) => l.itemId);
  const warehouseId = args.warehouseId;
  await lockInventoryRows(tx, {
    itemIds: [...old.map((m) => m.itemId), ...newItemIds],
    pairs: [
      ...old.flatMap((m) => (m.warehouseId ? [{ itemId: m.itemId, warehouseId: m.warehouseId }] : [])),
      ...(warehouseId ? newItemIds.map((itemId) => ({ itemId, warehouseId })) : []),
    ],
  });
}

export type ProductionReversalMode = 'edit' | 'cancel';

/** Error code: an output of the run is the picked batch of another document (sourceMovementId). */
export const PRODUCTION_OUTPUT_USED = 'PRODUCTION_OUTPUT_USED';

export interface ReverseRunOptions {
  /** Edit and cancel word the insufficient-stock error differently. */
  mode: ProductionReversalMode;
  /** Skip the guard that an output's stock still covers its reversal; logged instead. */
  allowNegativeStock?: boolean;
  negativeStockReason?: string | null;
  /** The user editing or cancelling, for the bypass log and the ledger reversal. */
  userId: string;
}

function outputUsedError(mode: ProductionReversalMode, s: StockShortage): BusinessError {
  const where = s.warehouseName ?? 'semua gudang';
  const available = s.available.toNumber();
  const needed = s.needed.toNumber();
  return new BusinessError(
    mode === 'edit'
      ? `Tidak dapat mengedit: stok '${s.itemName}' di ${where} tidak mencukupi untuk pembalikan output (tersedia ${available}, perlu ${needed}). Output sudah dipakai produksi/penjualan berikutnya.`
      : `Tidak dapat membatalkan: stok '${s.itemName}' di ${where} tidak mencukupi untuk pembalikan output (tersedia ${available}, perlu ${needed}). Output sudah dipakai produksi/penjualan berikutnya. Batalkan transaksi tersebut dulu.`,
    STOCK_INSUFFICIENT,
  );
}

const isInbound = (type: string) => type === 'In' || type === 'AdjustmentIn';

/**
 * Refuses an edit or cancel of a run whose output another document picked as its batch
 * (movementConsumers.ts): the reversal would leave that document pointing at a cancelled batch.
 * Not covered by the negative-stock bypass. The refusal names the documents.
 */
async function assertOutputBatchesUnused(
  tx: Tx,
  run: RunRef,
  outputIds: readonly string[],
  mode: ProductionReversalMode,
): Promise<void> {
  const consumers = await findMovementConsumers(tx, outputIds);
  if (consumers.length === 0) return;
  const refs = consumerDocumentList(consumers);
  throw new BusinessError(
    mode === 'edit'
      ? `Tidak dapat mengedit produksi ${run.runNumber}: hasil produksinya sudah dipakai sebagai batch di transaksi lain (${refs}). Batalkan transaksi tersebut dulu.`
      : `Tidak dapat membatalkan produksi ${run.runNumber}: hasil produksinya sudah dipakai sebagai batch di transaksi lain (${refs}). Batalkan transaksi tersebut dulu.`,
    PRODUCTION_OUTPUT_USED,
  );
}

/**
 * Takes the run's active stock movements back through the value ledger (reverseDocumentMovements
 * with trueUp 'replay' and sweepAtZero), then journals the value true-ups (postReversalValueJournals):
 * the inputs return the value they took out and the outputs take back the value they put in, which
 * is what the voided journal carried; when goods of an item went out since, what its row changed in
 * their value comes back against COGS on the day of the reversal (owner decision #3), and value left
 * at zero stock is swept to COGS. Those journals are numbered JV-YYYYMM-NNNN, not JV-<run>-*, so a
 * later edit or cancel of the run does not void them, and the true-up rows (Revaluation, same
 * document) are not reversed again. An output another document picked as its batch refuses first
 * (PRODUCTION_OUTPUT_USED). Reversing the outputs must not drive stock negative at the movement's
 * warehouse (lines of one item summed) unless bypassed, which is logged; a Customer's goods have no bypass. Call it under
 * lockProductionStockInTx.
 */
export async function reverseRunMovements(tx: Tx, run: RunRef, opts: ReverseRunOptions): Promise<void> {
  const movements = await tx.stockMovement.findMany({
    where: { referenceType: PRODUCTION_REFERENCE, referenceId: run.id, isCancelled: false },
  });
  const outputs = movements.filter((m) => isInbound(m.movementType));
  await assertOutputBatchesUnused(tx, run, outputs.map((m) => m.id), opts.mode);
  const consigned = opts.allowNegativeStock ? await consignedItemIds(tx, outputs.map((m) => m.itemId)) : new Set<string>();
  const covered = (rows: typeof outputs, allowNegative: boolean | undefined) => assertStockAvailable(
    tx,
    rows.map((m) => ({ itemId: m.itemId, warehouseId: m.warehouseId, quantity: m.quantity.toString() })),
    {
      context: `productionRun.${opts.mode}`,
      userId: opts.userId,
      allowNegative,
      reason: opts.negativeStockReason,
      error: (s) => outputUsedError(opts.mode, s),
    },
  );
  await covered(outputs.filter((m) => consigned.has(m.itemId)), false);
  await covered(outputs.filter((m) => !consigned.has(m.itemId)), opts.allowNegativeStock);
  const reversed = await reverseDocumentMovements(tx, { referenceType: PRODUCTION_REFERENCE, referenceId: run.id }, {
    userId: opts.userId, trueUp: 'replay', sweepAtZero: true, forEdit: opts.mode === 'edit',
  });
  await postReversalValueJournals(tx, reversed, { userId: opts.userId, documentLabel: `Produksi ${run.runNumber}` });
}

// ---------------------------------------------------------------------------------------------
// Accounts and journal
// ---------------------------------------------------------------------------------------------

export interface ProductionAccounts {
  /** Account per input line (same order): the item's own, else the INVENTORY mapping. */
  inputs: string[];
  /** Account per output line (same order). */
  outputs: string[];
  /** COGS, needed only for a rounding rest or a loss. */
  cogsId: string | null;
  /** PRODUCTION_CONVERSION, needed only for a conversion credit. */
  conversionId: string | null;
  /** PRODUCTION_VARIANCE, needed only for a variance. */
  varianceId: string | null;
}

/** Accounts the run's journal posts to. The account rule itself is postJournal's (DOCUMENT_RULE). */
export async function resolveProductionAccounts(
  tx: Tx,
  args: {
    plan: ProductionJournalPlan;
    inputs: ReadonlyArray<{ itemId: string }>;
    outputs: ReadonlyArray<{ itemId: string }>;
    itemMap: ReadonlyMap<string, { accountId: string | null }>;
  },
): Promise<ProductionAccounts> {
  const defaultInventoryId = (await systemAccounts.getAccount('INVENTORY')).id;
  const accountOf = (line: { itemId: string }) => args.itemMap.get(line.itemId)?.accountId || defaultInventoryId;
  const diff = await productionDiffAccounts(tx, args.plan);
  return {
    inputs: args.inputs.map(accountOf),
    outputs: args.outputs.map(accountOf),
    cogsId: diff.cogs?.id ?? null,
    conversionId: diff.conversion?.id ?? null,
    varianceId: diff.variance?.id ?? null,
  };
}

/**
 * Journal lines of a run from its costing plan: CR each input and DR each output on its account,
 * then the difference to PRODUCTION_CONVERSION / PRODUCTION_VARIANCE / COGS. Pure; an empty plan
 * gives no lines.
 */
export function productionJournalLines(args: {
  plan: ProductionJournalPlan;
  accounts: ProductionAccounts;
  inputNames: ReadonlyArray<string>;
  outputNames: ReadonlyArray<string>;
  runNumber: string;
}): JournalLineInput[] {
  const { plan, accounts, runNumber } = args;
  const lines: JournalLineInput[] = [
    ...plan.inputCredits.map(({ index, amount }) => ({
      accountId: accounts.inputs[index]!,
      debit: 0,
      credit: amount,
      description: `Bahan baku keluar ${args.inputNames[index] ?? ''}: ${runNumber}`,
    })),
    ...plan.outputDebits.map(({ index, amount }) => ({
      accountId: accounts.outputs[index]!,
      debit: amount,
      credit: 0,
      description: `Produksi masuk ${args.outputNames[index] ?? ''}: ${runNumber}`,
    })),
  ];
  if (plan.toConversion > 0) {
    lines.push({ accountId: accounts.conversionId!, debit: 0, credit: plan.toConversion, description: `${CONVERSION_LINE_TEXT}: ${runNumber}` });
  }
  if (plan.toVariance > 0) {
    lines.push({ accountId: accounts.varianceId!, debit: plan.toVariance, credit: 0, description: `Varians produksi (HPP manual): ${runNumber}` });
  }
  if (plan.toCogs > 0) {
    lines.push({ accountId: accounts.cogsId!, debit: 0, credit: plan.toCogs, description: `Selisih pembulatan produksi: ${runNumber}` });
  }
  if (plan.loss > 0) {
    lines.push({ accountId: accounts.cogsId!, debit: plan.loss, credit: 0, description: `HPP rugi produksi: ${runNumber}` });
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Post and reverse
// ---------------------------------------------------------------------------------------------

export interface ProductionEffectsInput {
  run: RunRef;
  date: Date;
  /** The year the caller checked for `date`; postJournal verifies the journal lands in it. */
  fiscalYearId: string;
  warehouseId: string;
  notes: string | null;
  userId: string;
  inputs: ReadonlyArray<{ itemId: string; quantity: number }>;
  outputs: ReadonlyArray<CostingOutputLine & { itemId: string }>;
  costs?: ReadonlyArray<CostingCostLine>;
  hppOverride?: number | null;
  /** The batch link per input (same order), from the cost context. */
  costedInputs: ReadonlyArray<CostedInput>;
  /** The run's items; `unit` puts each line on the kg basis (E6-R5). */
  itemMap: ReadonlyMap<string, { name: string; unit: string | null; accountId: string | null }>;
  /** true for an edit: the journal is the next `-R<n>` revision. */
  revision: boolean;
}

/**
 * Puts every output into stock through postInbound at its line value. The legacy auto-settlement of
 * earlier negative-stock sales (cogsBackfillService) no longer runs here (owner decision #6); the
 * settlements older runs triggered are still reversed with them (reverseProductionEffectsInTx).
 */
async function receiveOutputs(tx: Tx, ctx: MovementContext, input: ProductionEffectsInput, costing: ProductionCosting): Promise<void> {
  for (let i = 0; i < input.outputs.length; i++) {
    const output = input.outputs[i]!;
    const { totalValue, unitCostLoaded } = costing.outputLines[i]!;
    await postInbound(tx, {
      ...movementFields(ctx),
      itemId: output.itemId,
      movementType: 'In',
      quantity: output.quantity,
      value: totalValue,
      unitCostLoaded,
    });
  }
}

/**
 * Posts a run's effects in the ledger order of the header: inputs out (valued by the ledger), the
 * costing of those values, outputs in at their line values, then one journal through postJournal of the same amounts. A plan with no value posts
 * no journal. Returns the costing, which the caller persists.
 */
export async function postProductionEffectsInTx(tx: Tx, input: ProductionEffectsInput): Promise<ProductionCosting> {
  const { run } = input;
  const ctx: MovementContext = {
    run,
    date: input.date,
    fiscalYearId: input.fiscalYearId,
    warehouseId: input.warehouseId,
    notes: input.notes,
    userId: input.userId,
  };

  const consumed = await consumeInputs(tx, ctx, input.inputs.map((line, i) => ({
    itemId: line.itemId,
    quantity: line.quantity,
    sourceMovementId: input.costedInputs[i]!.sourceMovementId,
  })));
  const unitOf = (line: { itemId: string }) => input.itemMap.get(line.itemId)?.unit ?? null;
  const costing = computeProductionCosting({
    inputs: input.inputs.map((line, i) => ({ quantity: line.quantity, unit: unitOf(line), value: consumed[i]! })),
    outputs: input.outputs.map((line) => ({ ...line, unit: unitOf(line) })),
    costs: input.costs,
    hppOverride: input.hppOverride,
  });
  await receiveOutputs(tx, ctx, input, costing);

  const nameOf = (line: { itemId: string }) => input.itemMap.get(line.itemId)?.name || '';
  const inputNames = input.inputs.map(nameOf);
  const outputNames = input.outputs.map(nameOf);
  const accounts = await resolveProductionAccounts(tx, {
    plan: costing.journalPlan,
    inputs: input.inputs,
    outputs: input.outputs,
    itemMap: input.itemMap,
  });
  const lines = productionJournalLines({ plan: costing.journalPlan, accounts, inputNames, outputNames, runNumber: run.runNumber });
  if (lines.length === 0) return costing;

  const base = productionJournalBase(run.runNumber);
  await postJournal(tx, {
    date: input.date,
    narration: `Produksi${input.revision ? ' (revisi)' : ''}: ${run.runNumber} (${inputNames.join(', ')} → ${outputNames.join(', ')})`,
    lines,
    sourceType: 'SYSTEM_DOC',
    entryNumber: input.revision ? await nextRevisionNumber(tx, base) : base,
    createdBy: input.userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'off',
    expectFiscalYearId: input.fiscalYearId,
  });
  return costing;
}

export interface ReverseProductionOptions extends ReverseRunOptions {
  /** Stored on each voided journal. */
  trail?: CancelTrail;
}

/**
 * Undoes a run's effects for an edit or a cancel: reverse the legacy COGS auto-settlements it
 * triggered, take its movements back at their own values through the ledger with the value true-up
 * (reverseRunMovements; an edit trues up only here, its new rows are posted afresh), then void its
 * journals (JV-<run> and its revisions, balances reversed per line; the true-up journals stay).
 */
export async function reverseProductionEffectsInTx(tx: Tx, run: RunRef, opts: ReverseProductionOptions): Promise<void> {
  // The COGS settlements the run triggered first: they were posted on the book its outputs left.
  await reverseCogsSettlementsByTrigger(tx, PRODUCTION_REFERENCE, run.id);
  await reverseRunMovements(tx, run, opts);
  await cancelJournalsInTx(tx, await findDocumentJournals(tx, productionJournalBase(run.runNumber)), {
    label: 'produksi',
    trail: opts.trail,
  });
}

// ---------------------------------------------------------------------------------------------
// Run details
// ---------------------------------------------------------------------------------------------

export interface ProductionRunDetailsBody {
  inputs: ReadonlyArray<{ itemId: string; quantity: number }>;
  outputs: ReadonlyArray<{ itemId: string; quantity: number; isByProduct?: boolean }>;
  processIds?: string[];
  plannedStart?: Date | string | null;
  plannedEnd?: Date | string | null;
  breakStart?: Date | string | null;
  breakEnd?: Date | string | null;
  runMachines?: Array<{ machineId: string; startAt?: Date | string | null; endAt?: Date | string | null }>;
  downtimes?: Array<{ machineId?: string | null; category: string; reason?: string | null; durationMin: number }>;
  /** Why the HPP was set by hand or a main price typed (E6-R7); stored only with a manual valuation. */
  hppOverrideReason?: string | null;
}

/** Who replaces a run's detail rows: the archived revision is written under this user (E7-R14). */
export interface ClearRunDetailsBy {
  userId: string;
}

const byCreation = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

/**
 * Archives the run row and the detail rows an edit is about to delete into document_revisions
 * (E7-R14). `lines`: the material and cost lines go too (a full edit); a header-only edit
 * replaces only processes and OEE rows.
 */
async function archiveRunDetails(tx: Tx, runId: string, by: ClearRunDetailsBy, lines: boolean): Promise<void> {
  const where = { productionRunId: runId };
  // One query at a time: an interactive transaction runs on one connection.
  const run = await tx.productionRun.findUniqueOrThrow({ where: { id: runId } });
  const processes = await tx.productionRunProcess.findMany({ where, orderBy: byCreation });
  const downtimes = await tx.productionDowntime.findMany({ where, orderBy: byCreation });
  const machines = await tx.productionRunMachine.findMany({ where, orderBy: byCreation });
  const items = lines ? await tx.productionRunItem.findMany({ where, orderBy: byCreation }) : null;
  const costs = lines ? await tx.productionRunCost.findMany({ where, orderBy: byCreation }) : null;
  await archiveDocumentRevisionInTx(tx, {
    documentType: DOCUMENT_REVISION_TYPES.productionRun,
    documentId: runId,
    rows: { run, processes, downtimes, machines, ...(lines ? { items, costs } : {}) },
    createdBy: by.userId,
  });
}

/**
 * Deletes the detail rows persistProductionRunDetails writes, before an edit re-persists them,
 * after archiving them (E7-R14).
 */
export async function clearProductionRunDetails(tx: Tx, runId: string, by: ClearRunDetailsBy): Promise<void> {
  await archiveRunDetails(tx, runId, by, true);
  await tx.productionRunItem.deleteMany({ where: { productionRunId: runId } });
  await tx.productionRunCost.deleteMany({ where: { productionRunId: runId } });
  await deleteRunHeaderDetails(tx, runId);
}

/** Deletes the rows persistProductionRunHeaderDetails writes (processes and OEE), after archiving them. */
export async function clearProductionRunHeaderDetails(tx: Tx, runId: string, by: ClearRunDetailsBy): Promise<void> {
  await archiveRunDetails(tx, runId, by, false);
  await deleteRunHeaderDetails(tx, runId);
}

async function deleteRunHeaderDetails(tx: Tx, runId: string): Promise<void> {
  await tx.productionRunProcess.deleteMany({ where: { productionRunId: runId } });
  await tx.productionDowntime.deleteMany({ where: { productionRunId: runId } });
  await tx.productionRunMachine.deleteMany({ where: { productionRunId: runId } });
}

/**
 * Persists the rows of a run that do not carry value: OEE (quality/output from the given line
 * quantities) and the selected processes. A header-only edit rewrites only these.
 */
export async function persistProductionRunHeaderDetails(
  tx: Tx,
  runId: string,
  body: ProductionRunDetailsBody,
  qty: { inputQty: number; produkQty: number; sampingQty: number },
): Promise<void> {
  await persistOeeInTx(tx, runId, {
    plannedStart: body.plannedStart,
    plannedEnd: body.plannedEnd,
    breakStart: body.breakStart,
    breakEnd: body.breakEnd,
    runMachines: body.runMachines,
    downtimes: body.downtimes,
    ...qty,
  });

  // Traceability: the master processes run (junction). Dedupe defensively.
  if (body.processIds && body.processIds.length > 0) {
    await tx.productionRunProcess.createMany({
      data: [...new Set(body.processIds)].map((processId) => ({ productionRunId: runId, processId })),
      skipDuplicates: true,
    });
  }
}

/** audit_trail action of a run posted with cost lines that had no master standard (E6-R6). */
export const PRODUCTION_COST_ADHOC_AUDIT_ACTION = 'PRODUCTION_COST_ADHOC';

/**
 * One audit_trail row per posting that used production.cost_adhoc, under the user whose right it
 * was (the poster, or the approver of a queued run). Lines an edit kept as stored are not in `lines`.
 */
export async function recordAdhocCostAudit(
  tx: Tx,
  args: { run: RunRef; actingUserId: string; lines: ReadonlyArray<CostingCostLine> },
): Promise<void> {
  if (args.lines.length === 0) return;
  await tx.auditLog.create({
    data: {
      userId: args.actingUserId,
      action: PRODUCTION_COST_ADHOC_AUDIT_ACTION,
      entityType: 'ProductionRun',
      entityId: args.run.id,
      newValues: {
        runNumber: args.run.runNumber,
        lines: args.lines.map((c) => ({ description: c.description, costSide: c.costSide, basis: c.basis, rate: c.rate })),
      },
    },
  });
}

/**
 * Persists what the run records besides its stock and journal: line items, cost component
 * snapshots, OEE rows (quality/output derived from the item lines), the yield and HPP breakdown on
 * the run, and the selected processes.
 */
export async function persistProductionRunDetails(
  tx: Tx,
  runId: string,
  args: {
    body: ProductionRunDetailsBody;
    warehouseId: string;
    costedInputs: ReadonlyArray<CostedInput>;
    costing: ProductionCosting;
  },
): Promise<void> {
  const { body, costing } = args;
  await tx.productionRunItem.createMany({
    data: buildProductionRunLineItems({
      runId,
      warehouseId: args.warehouseId,
      inputs: body.inputs,
      outputs: body.outputs,
      batchSnapshots: args.costedInputs,
      inputCosting: costing.inputLines,
      outputCosting: costing.outputLines,
    }),
  });

  if (costing.resolvedCosts.length > 0) {
    await tx.productionRunCost.createMany({
      data: costing.resolvedCosts.map((c) => ({
        productionRunId: runId,
        standardId: c.standardId ?? null,
        description: c.description,
        costSide: c.costSide,
        basis: c.basis,
        rate: c.rate,
        qtyBasis: c.qtyBasis.toDecimalPlaces(3).toNumber(),
        totalAmount: c.totalAmount.toNumber(),
        costAccountId: c.costAccountId ?? null,
      })),
    });
  }

  await tx.productionRun.update({
    where: { id: runId },
    data: {
      yieldPct: costing.yieldPct,
      totalMaterialCost: costing.totalMaterialCost.toDecimalPlaces(4).toNumber(),
      totalCostInputSide: costing.totalCostInputSide.toDecimalPlaces(4).toNumber(),
      totalCostOutputSide: costing.totalCostOutputSide.toDecimalPlaces(4).toNumber(),
      totalByproductValue: costing.totalByproductValue.toDecimalPlaces(4).toNumber(),
      computedHpp: costing.computedHpp ? costing.computedHpp.toNumber() : null,
      hppManualOverride: costing.manualValuation,
      hppOverridden: costing.hppOverridden,
      hppOverrideReason: costing.manualValuation ? body.hppOverrideReason?.trim() || null : null,
    },
  });

  await persistProductionRunHeaderDetails(tx, runId, body, {
    inputQty: costing.totalInputQty,
    produkQty: costing.totalMainOutputQty,
    sampingQty: costing.byProductQty,
  });
}
