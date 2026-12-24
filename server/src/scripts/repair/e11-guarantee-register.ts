// Brings the project guarantee register and the ledger together for old data (plan step 11 PR-11.A2, runbook R8
// after e11-fixed-asset-register): guarantees marked completed with something left (E8-R7), the balance of
// account 1.8 nobody registered (E8-R8), and what is left of the account against the register. Dry run by
// default; --apply needs the approval of the accountant and the owner.
//
//   node dist/scripts/repair/e11-guarantee-register.js --out <a>.csv
//     reopens the completed ones, and shows the difference per account
//   node dist/scripts/repair/e11-guarantee-register.js --guarantees <g>.csv --decisions <a>.csv --out <b>.csv
//     <g>.csv names the guarantees from before the cut-over date (columns: services/repair/guaranteeLines.ts);
//     they are registered without a journal, within the balance nobody registered on the opening day and now.
//     --apply repeats --guarantees and --decisions.
//
// Sweep the former role accounts (Settings > System Accounts) before this script.

import { readFileSync } from 'node:fs';
import { parseGuaranteeLines } from '../../services/repair/guaranteeLines';
import { GUARANTEE_SCRIPT, planGuaranteeRegister, type GuaranteeRegisterScope } from '../../services/repair/guaranteeRegister';
import { guaranteeImpact, guaranteeRegisterStep, guaranteeRegisterUndo, previewGuaranteeRow } from '../../services/repair/guaranteeRegisterApply';
import { repairMain, type RepairScript } from './lib/repairCli';

/** `scope` limits the plan to the accounts of a test; the command line covers the whole register. */
export const guaranteeRegisterScript = (scope: GuaranteeRegisterScope = {}): RepairScript => ({
  name: GUARANTEE_SCRIPT, version: 1, flags: ['guarantees'],
  plan: (tx, { now, options: { guarantees } }) => planGuaranteeRegister(tx, guarantees ? parseGuaranteeLines(readFileSync(guarantees, 'utf8')) : [], now, scope),
  preview: previewGuaranteeRow, impact: guaranteeImpact, step: guaranteeRegisterStep, undo: guaranteeRegisterUndo,
});

if (require.main === module) void repairMain(guaranteeRegisterScript());
