// Depreciation schedules written before PR-10.A2 (E8-R2): skipped and doubled months of assets acquired
// on the 29th-31st, a schedule that misses the total by the rounding, entries of 0 that block the
// year-end close. Dry run by default: prints every change and finding and, with --out, writes them as
// CSV for the accountant. No journal is written or changed.
//   swap-seq               a posted and an unposted entry of one month exchange numbers, so the unposted one can move
//   shift-month            unposted entry moved to the month of its number (seq)
//   fix-rounding           last unposted entry takes the rounding rest
//   delete-zero            unposted entry of 0 removed
//   recompute-accumulated  stored accumulated depreciation = opening + posted entries with an active journal
//   recompute-book-value   stored book value = cost less that
// Reported only: double-month (posted entries never move), closed-year (unposted month of a closed fiscal
// year), missing-year (its right month has no fiscal year, so it stays in the open one), total-differs, unknown-schedule, salvage-above-cost, posted-without-journal, disposed-asset.
// --apply needs an approval of these rows (lib/plainApproval.ts); the approver goes on one audit row per changed asset (same
// transaction, with the old and new values), in the CSV, which --apply always writes (default file name
// when --out is not given), and on the console. The CSV is written once before the transaction
// (applied = no) so an unwritable path stops the run before anything commits. An asset that changed
// since the plan is skipped: run again. A second --apply changes nothing.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e10-depreciation-schedule.js [--out file.csv]
//   node dist/scripts/repair/e10-depreciation-schedule.js --apply --approval <id> [--out file.csv]
//   (or `npx tsx src/scripts/repair/e10-depreciation-schedule.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import {
  DEPRECIATION_SCHEDULE_REPAIR,
  SCHEDULE_REPAIR_CHANGES,
  SCHEDULE_REPAIR_REPORTS,
  applyDepreciationScheduleRepair,
  isScheduleRepairChange,
  planDepreciationScheduleRepair,
  type ScheduleRepairRow,
} from '../../services/assets/depreciationScheduleRepair';
import { requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainPlan } from './lib/plainApproval';

/** Rows printed on the console; the CSV has all of them. */
const SHOWN = 50;
/** One update per changed entry: a few hundred assets of 60 months take minutes on a slow disk. */
const TIMEOUT_MS = 600_000;

interface Options {
  apply: boolean;
  out: string | null;
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { apply: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--out') opts.out = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('Use either --apply or --dry-run.');
  return opts;
}

function writeCsv(file: string, rows: readonly ScheduleRepairRow[], applied: ReadonlySet<string>, approvedBy: string | null) {
  const header = 'asset_number,asset_name,action,seq,from,to,detail,entry_id,applied,approved_by';
  const lines = rows.map((r) => {
    const done = isScheduleRepairChange(r) && applied.has(r.assetId);
    return [r.assetNumber, r.assetName, r.action, r.seq, r.from, r.to, r.detail, r.entryId, done ? 'yes' : 'no', done ? approvedBy : null]
      .map(csvCell)
      .join(',');
  });
  writeFileSync(file, `${[header, ...lines].join('\n')}\n`, 'utf8');
  console.log(`CSV: ${file}`);
}

/** What an approval stands for: the changes, not the findings. */
const toWrite = (plan: readonly ScheduleRepairRow[]): PlainPlan<ScheduleRepairRow> => ({
  script: 'e10-depreciation-schedule', rows: plan.filter(isScheduleRepairChange),
  show: (r) => ({ key: r.entryId ?? r.assetId, action: r.action, document: `${r.assetNumber}${r.seq === null ? '' : ` #${r.seq}`}`, detail: `${r.from ?? '-'} -> ${r.to ?? '-'}` }),
});

async function main() {
  const { argv, approval } = takeApprovalFlags(process.argv.slice(2));
  const opts = parseArgs(argv);
  const plan = await planDepreciationScheduleRepair(prisma);
  const counts = (actions: readonly ScheduleRepairRow['action'][]) =>
    actions.map((a) => `${a} ${plan.filter((r) => r.action === a).length}`).join(', ');
  console.log(`Changes: ${counts(SCHEDULE_REPAIR_CHANGES)}`);
  console.log(`Reported only: ${counts(SCHEDULE_REPAIR_REPORTS)}`);
  for (const r of plan.slice(0, SHOWN)) {
    console.log(`  ${r.action.padEnd(22)} ${r.assetNumber} ${r.seq === null ? '' : `#${r.seq} `}${r.from ?? ''}${r.to === null ? '' : ` -> ${r.to}`}  ${r.detail}`);
  }

  const out = opts.out ?? (opts.apply ? `${DEPRECIATION_SCHEDULE_REPAIR}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv` : null);
  if (plan.length > SHOWN) console.log(`  … ${plan.length - SHOWN} more${out ? ' (see the CSV)' : ' (use --out)'}`);
  if (out) writeCsv(out, plan, new Set(), null);
  if (await requestPlainApproval(approval, toWrite(plan))) return;
  if (!opts.apply || !out) {
    console.log('Dry run: nothing written. Ask for an approval with --request-approval --operator-user <username>, then pass --apply --approval <id> to write the changes.');
    return;
  }
  const result = await withPlainApproval(approval, toWrite(plan), (tx, by) => applyDepreciationScheduleRepair(tx, plan, by), TIMEOUT_MS);
  console.log(`Changed ${result.applied.length} asset(s), approved by ${result.approvedBy}.`);
  if (result.skipped.length > 0) console.log(`Skipped (changed since the plan, run again): ${result.skipped.join(', ')}`);
  writeCsv(out, plan, new Set(result.applied), result.approvedBy);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
