// Repair of the old deferred-COGS queue (E3-R17, plan step 11 PR-11.I1, runbook R5): queue rows of
// cancelled invoices, their active settlement journals, and the open rows of valid invoices. What each
// row means, and the year its cost goes to, is in services/repair/cogsQueueLegacy.ts. Dry run by default;
// --apply needs the approval of the accountant and the owner (lib/repairCli.ts), and an irreversible row the
// application stopped.
//
//   node dist/scripts/repair/e11-cogs-queue-legacy.js --out <a>.csv
//   node dist/scripts/repair/e11-cogs-queue-legacy.js --decisions <decided>.csv --out <b>.csv --request-approval --operator-user <username>

import { COGS_QUEUE_SCRIPT, type LegacyCogsScope } from '../../services/inventory/legacyCogsQueue';
import { cogsQueueRepair } from '../../services/repair/cogsQueueLegacyApply';
import { repairMain, type RepairScript } from './lib/repairCli';

/** `scope` limits the plan to the items of a test; the command line covers the whole book. */
export const cogsQueueLegacyScript = (scope?: LegacyCogsScope): RepairScript => ({ name: COGS_QUEUE_SCRIPT, version: 2, ...cogsQueueRepair(scope) });

if (require.main === module) void repairMain(cogsQueueLegacyScript());
