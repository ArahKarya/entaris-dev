// Brings the fixed asset register and the ledger together for old data (plan step 11 PR-11.A1, runbook R8 after
// e10-depreciation-schedule): the journal of assets disposed of before disposals were posted (E8-R3),
// depreciation journals posted twice (E8-R1), and what is left of accounts 1.6 and 1.7 against the register
// (E8-R4). Dry run by default; --apply needs the approval of the accountant and the owner.
//
//   node dist/scripts/repair/e11-fixed-asset-register.js --out <a>.csv
//     an old disposal is `review` until the accountant adds the answer columns to <a>.csv and fills them in
//     (services/repair/fixedAssetAnswers.ts), along with the decision column: catch-up for an asset, apply to
//     void a double depreciation, apply or counter:<account> for the rest of an account. An asset that was
//     `review` can only be decided together with its answers. An old disposal with nothing to journal (never in
//     the opening balance, or taken off by a manual journal) offers accept: it posts nothing, and from then on
//     the asset no longer counts as part of the ledger, for an import of the other assets for example.
//   node dist/scripts/repair/e11-fixed-asset-register.js --answers <a>.csv --decisions <a>.csv --out <b>.csv
//     the plan with its journals and the hash of the memo; --apply repeats --answers and --decisions
//
// A catch-up that posts depreciation along, and a voided depreciation, cannot be undone.

import { readFileSync } from 'node:fs';
import { parseAssetAnswers } from '../../services/repair/fixedAssetAnswers';
import { FIXED_ASSET_SCRIPT, planFixedAssetRegister, type AssetRegisterScope } from '../../services/repair/fixedAssetRegister';
import { fixedAssetImpact, fixedAssetRegisterStep, fixedAssetRegisterUndo, previewFixedAssetRow } from '../../services/repair/fixedAssetRegisterApply';
import { repairMain, type RepairScript } from './lib/repairCli';

/** `scope` limits the plan to the accounts of a test; the command line covers the whole register. */
export const fixedAssetRegisterScript = (scope: AssetRegisterScope = {}): RepairScript => ({
  name: FIXED_ASSET_SCRIPT, version: 1, flags: ['answers'],
  plan: (tx, { now, options: { answers } }) => planFixedAssetRegister(tx, answers ? parseAssetAnswers(readFileSync(answers, 'utf8')) : new Map(), now, scope),
  preview: previewFixedAssetRow, impact: fixedAssetImpact, step: fixedAssetRegisterStep, undo: fixedAssetRegisterUndo,
});

if (require.main === module) void repairMain(fixedAssetRegisterScript());
