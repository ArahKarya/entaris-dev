// Goods of a Customer processed for them (titipan maklon) kept on an own item and sent back on Surat Jalan at Rp 0
// before version 5 (owner decision 21). Dry run by default. The owner names the items in a file, the same one
// check-before-upgrade.mjs --consignment-items reads: "<item code>;<Customer name>" per line ("gratis" lines are left
// out). One row per item, default apply (see services/repair/consignmentConversion.ts): the item becomes that
// Customer's consignment item, its Rp 0 notes consignment returns without price, accrual or cost journal. Lists for
// the owner: Rp 0 notes to Customers not named, and open Sales Orders of such items. No journal, stock or balance
// changes. Runbook stage R5, before e12-delivery-cost-transition.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e12-consignment-conversion.js --items <owner file> --out <a>.csv
//   node dist/scripts/repair/e12-consignment-conversion.js --items <owner file> --out <b>.csv --request-approval --operator-user <username>
//   node dist/scripts/repair/e12-consignment-conversion.js --items <owner file> --apply --approved-plan <b>.manifest.json --approval <id> \
//     --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e12-consignment-conversion.js --undo <runId> --approval <id> --operator-user <username>

import {
  CONSIGNMENT_CONVERSION_SCRIPT, consignmentConversionStep, consignmentConversionUndo, planConsignmentConversion, readOwnerItemsFile, type OwnerItem,
} from '../../services/repair/consignmentConversion';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the owner's file (--items); tests give the lines themselves. */
export function consignmentConversionScript(given?: readonly OwnerItem[]): RepairScript {
  let entries: readonly OwnerItem[] = given ?? [];
  return {
    name: CONSIGNMENT_CONVERSION_SCRIPT,
    version: 1,
    flags: ['items'],
    plan: (tx, { now, options }) => {
      if (!given) entries = readOwnerItemsFile(options.items);
      return planConsignmentConversion(tx, entries, now);
    },
    step: consignmentConversionStep(() => entries),
    undo: consignmentConversionUndo,
  };
}

if (require.main === module) void repairMain(consignmentConversionScript());
