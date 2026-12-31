// One-time capture of the year-close checklist baseline (E1-R8, PR-8b). Ledger mismatches that
// already exist at release (checks ledger-balanced and ale-vs-journal, plus any later
// baseline-aware check) are written to close_check_baselines, so they no longer block a year close;
// a new mismatch, or a known one that grew or changed sign, still blocks. Run it once at release, after
// the STT legacy-data fix (PR-6b) and after the accountant has reviewed the dry-run list.
//
// Dry run by default: it lists what would be captured and writes nothing. --apply writes the rows in one
// transaction. It needs an approval of exactly these rows (lib/plainApproval.ts) and --reason, at least 10
// characters; both are kept on every row. A second --apply is refused while the baseline already has rows,
// because a later capture would hide mismatches made after the release. A baseline-aware check that
// another epic registers later is captured on its own: --check <id> (repeatable) limits the run to
// the named checks, which must have no rows yet, and --allow-existing (only with --check)
// acknowledges the rows of the other checks, which stay as they are.
//
// A key without a year keeps the first amount stored, oldest year first. The checks that compare balances
// as of the year end under such a key (yearEndAmounts: the four register checks) are not captured for a
// closed year. With several open years and different amounts in the CSV, name the year with --fy.
//
// --prune is another mode (plan step 11, PR-11.X1): after the data repairs it lowers the rows to the differences
// that are left and removes those of 0 (services/repair/baselinePrune.ts). A month lock and a year close
// lower it by themselves (services/closeBaselineRatchet.ts); the prune also reaches the other years. It is a repair run on the framework
// of lib/repairCli.ts, with its dry run, approval and undo; a capture never uses it. --undo and --close take a
// prune run back or end it, without --prune.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e1-close-baseline.js [--fy <name>] [--check <id> ...] [--out file.csv]
//     [--reason "<why these are accepted>" (--request-approval --operator-user <username> | --apply --approval <id> [--allow-existing])]
//   node dist/scripts/repair/e1-close-baseline.js --prune [--decisions <csv>] [--out file.csv]
//   node dist/scripts/repair/e1-close-baseline.js --prune --apply --approved-plan <manifest> --approval <id>
//     [--decisions <csv>] --operator-user <username> [--out file.csv]
//   node dist/scripts/repair/e1-close-baseline.js --undo <runId> --approval <id> --operator-user <username>
//   (or `npx tsx src/scripts/repair/e1-close-baseline.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma, type FiscalYear } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import {
  assertBaselineCaptureAllowed,
  BASELINE_REASON_MIN,
  baselineCaptureChecks,
  baselineKeysOf,
  captureCloseBaseline,
  skippedInCapture,
  type BaselineAcceptance,
  type BaselineCapture,
} from '../../services/fiscalYearClose';
// The checks other modules register (ar-subledger, customer-deposit-subledger, ap-subledger, inventory-vs-gl,
// fixed-asset-register, guarantee-register, employee-advance-register, reimbursement-payable-register), so --check knows them.
import '../../services/closeCheckPlugins';
import { assertNeverPruned, baselinePruneStep, baselinePruneUndo, planBaselinePrune } from '../../services/repair/baselinePrune';
import type { BaselineScope } from '../../services/repair/baselineAmounts';
import { assertApprovedRows, requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainPlan } from './lib/plainApproval';
import { repairMain, type RepairScript } from './lib/repairCli';

const TIMEOUT_MS = 600_000;

/** The prune as a repair script; `scope` limits it to some baseline rows, for tests. */
export function pruneScript(scope: BaselineScope = {}): RepairScript {
  return {
    name: 'e1-close-baseline', version: 1, switches: ['prune'],
    plan: (tx) => planBaselinePrune(tx, scope), step: baselinePruneStep(scope), undo: baselinePruneUndo,
  };
}

/** The arguments of a prune run; everything else is the capture. */
export const isPrune = (argv: readonly string[]): boolean => argv.some((a) => ['--prune', '--undo', '--close'].includes(a));

interface Options {
  apply: boolean;
  allowExisting: boolean;
  /** Only these checks; undefined = every baseline-aware check. */
  checks: string[] | undefined;
  fy: string | null;
  out: string | null;
  /** Why the differences are accepted; stored on every row. */
  reason: string | null;
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { apply: false, allowExisting: false, checks: undefined, fy: null, out: null, reason: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--allow-existing') opts.allowExisting = true;
    else if (a === '--check') {
      const id = argv[++i];
      if (!id) throw new Error('--check needs a check id');
      opts.checks = [...(opts.checks ?? []), id];
    } else if (a === '--fy') opts.fy = argv[++i] ?? null;
    else if (a === '--out') opts.out = argv[++i] ?? null;
    else if (a === '--reason') opts.reason = argv[++i]?.trim() || null;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.allowExisting && !opts.apply) throw new Error('--allow-existing only goes with --apply');
  if (opts.allowExisting && !opts.checks) throw new Error('--allow-existing only goes with --check <id>');
  return opts;
}

interface Row extends BaselineCapture {
  fiscalYear: string;
}

/** What an approval stands for: the differences taken into the baseline, per year, and the reason. */
const toWrite = (rows: readonly Row[], reason: string) => ({
  script: 'e1-close-baseline', options: { reason },
  rows: rows.filter((r) => r.added).map((r) => ({
    fiscalYear: r.fiscalYear, checkId: r.checkId, key: r.item.key, label: r.item.label, amount: new Prisma.Decimal(r.item.amount ?? 0).toFixed(2),
  })),
  show: (r) => ({ key: r.key, action: r.checkId, document: `${r.fiscalYear} ${r.label}`, amount: r.amount, detail: reason }),
}) satisfies PlainPlan<{ fiscalYear: string; checkId: string; key: string; label: string; amount: string }>;

/**
 * The differences of the years; with `acceptance` they are stored. An item of an earlier year keeps its key, so
 * the same key in a later year is not added, in a dry run either: the approved list is what gets written.
 */
export async function captureYears(tx: Prisma.TransactionClient, years: readonly FiscalYear[], checks: string[] | undefined, acceptance?: BaselineAcceptance): Promise<Row[]> {
  const rows: Row[] = [];
  const taken = new Set<string>();
  const idsOf = (c: BaselineCapture): string[] => baselineKeysOf(c.item).map((key) => `${c.checkId}/${key}`);
  for (const y of years) {
    const captured = await captureCloseBaseline(tx, y, acceptance !== undefined, checks, acceptance);
    rows.push(...captured.map((c) => ({ ...c, fiscalYear: y.name, added: c.added && !idsOf(c).some((id) => taken.has(id)) })));
    for (const c of captured) if (c.added) taken.add(`${c.checkId}/${c.item.key}`);
  }
  return rows;
}

/** Stores what the approval of `preview` stands for: a difference that came up or changed since then rolls the run back. */
export async function captureApproved(
  tx: Prisma.TransactionClient, years: readonly FiscalYear[], checks: string[] | undefined, preview: readonly Row[], acceptance: BaselineAcceptance,
): Promise<Row[]> {
  const rows = await captureYears(tx, years, checks, acceptance);
  assertApprovedRows(toWrite(preview, acceptance.reason), toWrite(rows, acceptance.reason));
  return rows;
}

async function main() {
  const { argv, approval } = takeApprovalFlags(process.argv.slice(2));
  const opts = parseArgs(argv);
  const reason = opts.reason ?? '';
  if ((opts.apply || approval.requestApproval) && reason.length < BASELINE_REASON_MIN) {
    throw new Error(`--reason needs at least ${BASELINE_REASON_MIN} characters: why these differences are accepted`);
  }
  const years = await prisma.fiscalYear.findMany({
    where: opts.fy ? { name: opts.fy } : {},
    orderBy: { startDate: 'asc' },
  });
  if (opts.fy && years.length === 0) throw new Error(`No fiscal year named ${opts.fy}`);

  const checks = baselineCaptureChecks(opts.checks);
  const checkIds = checks.map((c) => c.id);
  const existing = await prisma.closeCheckBaseline.count();
  if (opts.apply) {
    await assertBaselineCaptureAllowed(prisma, { checkIds: opts.checks, allowExisting: opts.allowExisting });
    await assertNeverPruned(prisma, checkIds);
  }

  const preview = await prisma.$transaction((tx) => captureYears(tx, years, opts.checks), { timeout: TIMEOUT_MS });
  const rows = !opts.apply ? preview : await withPlainApproval(approval, toWrite(preview, reason), (tx, _by, permit) => (
    captureApproved(tx, years, opts.checks, preview, { reason, approvedById: permit.approvedById, memoNumber: permit.memoNumber })
  ), TIMEOUT_MS);

  if (opts.out) {
    const header = 'fiscal_year,check_id,item_key,kind,label,date,amount,already_in_baseline';
    const lines = rows.map((r) =>
      [r.fiscalYear, r.checkId, r.item.key, r.item.kind, r.item.label, r.item.date ?? '', r.item.amount ?? '', r.added ? 'no' : 'yes']
        .map(csvCell)
        .join(','),
    );
    writeFileSync(opts.out, `${[header, ...lines].join('\n')}\n`, 'utf8');
    console.log(`CSV: ${opts.out}`);
  }

  const added = rows.filter((r) => r.added);
  const mode = opts.apply ? 'APPLIED' : 'DRY RUN';
  console.log(`${mode}: ${added.length} new baseline item(s), ${rows.length - added.length} already in the baseline (${years.length} fiscal year(s), checks ${checkIds.join(', ')}, ${existing} row(s) before)`);
  for (const y of years) {
    const own = rows.filter((r) => r.fiscalYear === y.name);
    const skipped = checks.filter((c) => skippedInCapture(c, y)).map((c) => c.id);
    if (skipped.length > 0) console.log(`  ${y.name}: closed, not captured for ${skipped.join(', ')}`);
    if (skipped.length === checks.length) continue;
    if (own.length === 0) {
      console.log(`  ${y.name}: no mismatches`);
      continue;
    }
    for (const checkId of new Set(own.map((r) => r.checkId))) {
      const items = own.filter((r) => r.checkId === checkId);
      const total = items.reduce((s, r) => s.plus(r.item.amount ?? 0), new Prisma.Decimal(0));
      console.log(`  ${y.name} ${checkId}: ${items.length} item(s), total difference ${total.toFixed(2)}`);
      for (const r of items) console.log(`    ${r.item.label.padEnd(24)} ${(r.item.date ?? '').padEnd(10)} ${(r.item.amount ?? '').padStart(18)}${r.added ? '' : '  (already in baseline)'}`);
    }
  }
  if (opts.apply || (await requestPlainApproval(approval, toWrite(rows, reason)))) return;
  if (added.length > 0) console.log('Nothing written. After review, ask for an approval with --reason "<why>" --request-approval --operator-user <username>.');
}

if (typeof require !== 'undefined' && require.main === module) {
  if (isPrune(process.argv.slice(2))) void repairMain(pruneScript());
  else {
    main()
      .catch((e) => {
        console.error(e);
        process.exitCode = 1;
      })
      .finally(() => prisma.$disconnect());
  }
}
