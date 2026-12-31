// The inventory ledger brought to the value book, per account and component (E3-R15, E3-R13, E6-R3, E6-R10,
// E5-R10; plan step 11, PR-11.I2). Dry run by default. Afterwards the balance sheet shows on every inventory
// account the value of its items plus the goods delivered whose cost is not posted yet. Journals on the day of
// correctionTarget (rule 23: while 2026 is open, 31 December 2026 for a difference of 2026 or earlier), no stock
// movement. One line per account and component in the CSV; the first decision listed is the default:
//   repair             apply | skip | counter:<account number>. Default counter account: Retained Earnings for what
//                      is from a closed year or has no known document from before the valuation baseline, otherwise
//                      COGS (old settlement journals) or production conversion (old runs)
//   review             skip | counter:<account number>, where there is no default account: service lines of an open
//                      year, ledger rows without a journal, what arose after the baseline without a known cause, an
//                      earlier alignment that is no longer due, and an account that may hold no stock (it only
//                      shares a group with stock and cash); skip | apply | counter:<account number>, where
//                      components of the account go opposite ways, or an old settlement journal is from after the
//                      baseline; no decision for the rest: see `note`
//   handled-elsewhere  a component another script owns: it is not written and not swept into the rest
// A batch writes an account whole, and a change to one component after the dry run leaves the whole account out.
// `revisions_in_baseline`: price revisions dated after the baseline whose value it holds; counted before it.
// `also_in_value_book`: what old settlement journals hold beyond the gap; the value book has it too, so nothing is due.
// The dry run with decisions is refused when they take an account further from its value book.
// An apply is refused while an item differs from its warehouses, and while e11-cogs-queue-legacy,
// e11-cancelled-pi-revisions, e11-delivery-order-split or e12-delivery-cost-transition still has rows without a
// decision. Runbook stage R5, the last one, after e12-delivery-cost-transition. Those can only be undone after it.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-inventory-gl-align.js --out <a>.csv
//   node dist/scripts/repair/e11-inventory-gl-align.js --decisions <decisions>.csv --out <b>.csv --request-approval --operator-user <username>
//   node dist/scripts/repair/e11-inventory-gl-align.js --apply --approved-plan <b>.manifest.json --approval <id> \
//     --decisions <decisions>.csv --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-inventory-gl-align.js --undo <runId> --approval <id> --operator-user <username>

import { inventoryGlAlignRepair } from '../../services/repair/inventoryGlAlign';
import type { AlignScope } from '../../services/repair/inventoryGlAlignFacts';
import { INVENTORY_ALIGN_SCRIPT } from '../../services/repair/registry';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their accounts. */
export function inventoryGlAlignScript(scope: AlignScope = {}): RepairScript {
  return { name: INVENTORY_ALIGN_SCRIPT, version: 2, ...inventoryGlAlignRepair(scope) };
}

if (require.main === module) void repairMain(inventoryGlAlignScript());
