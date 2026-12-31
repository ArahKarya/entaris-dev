// Surat Jalan billed on an invoice that left some of their lines out (E4-R4, E3-R13; plan step 11,
// PR-11.S3). Dry run by default. One line per note in the CSV; the first decision listed is the default:
//   repair             split | accept: the unbilled lines move to a new note of the same day that waits to be billed
//   closed-year,       accept | split-today: the new note has the day of the run and is billed in the
//   period-locked      current period; its cost keeps the day the goods left
//   review             skip | accept (and split on causes 'ledger-short' and 'free-invoice-line'): see `cause` and `note`
//   handled-elsewhere  a note made from its invoice, or one accepted by an earlier run
//   no-fiscal-year     no year holds the date of the note: create it first
// `accept` changes no data. It is recorded with the cost per line, and e12-delivery-cost-transition posts it.
// Runbook stage R5, after e11-cogs-queue-legacy, e11-inventory-value-correction and
// e11-cancelled-pi-revisions, before e12-delivery-cost-transition. The new notes are then billed from the menu.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-delivery-order-split.js --out <a>.csv
//   node dist/scripts/repair/e11-delivery-order-split.js --decisions <decisions>.csv --out <b>.csv --request-approval --operator-user <username>
//   node dist/scripts/repair/e11-delivery-order-split.js --apply --approved-plan <b>.manifest.json --approval <id> \
//     --decisions <decisions>.csv --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-delivery-order-split.js --undo <runId> --approval <id> --operator-user <username>

import {
  DELIVERY_ORDER_SPLIT_SCRIPT, deliveryOrderSplitStep, mergeDeliveryOrder, planDeliveryOrderSplit, splitImpact, type SplitScope,
} from '../../services/repair/deliveryOrderSplit';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their notes. */
export function deliveryOrderSplitScript(scope: SplitScope = {}): RepairScript {
  return {
    name: DELIVERY_ORDER_SPLIT_SCRIPT,
    version: 2,
    plan: (tx, { now }) => planDeliveryOrderSplit(tx, now, scope),
    impact: splitImpact,
    step: deliveryOrderSplitStep(),
    undo: { 'merge-delivery-order': mergeDeliveryOrder },
  };
}

if (require.main === module) void repairMain(deliveryOrderSplitScript());
