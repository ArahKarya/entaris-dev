// VALIDATE of the CHECK constraints on sales document totals (E4-R12, plan step 11 PR-11.S5, runbook
// R6b), per table and only where no active document has a negative total. What each row means is in
// services/repair/salesTotalValidate.ts. Dry run by default; --apply needs the approval of the
// accountant and the owner (lib/repairCli.ts). There is no --undo: nothing is changed that could be restored.
//
//   node dist/scripts/repair/e11-sales-total-validate.js --out <a>.csv

import { SALES_TOTAL_SCRIPT, planSalesTotalValidate, salesTotalValidateStep } from '../../services/repair/salesTotalValidate';
import { repairMain, type RepairScript } from './lib/repairCli';

export const salesTotalValidateScript: RepairScript = { name: SALES_TOTAL_SCRIPT, version: 1, plan: planSalesTotalValidate, step: salesTotalValidateStep };

if (require.main === module) void repairMain(salesTotalValidateScript);
