// Valuation baseline of the inventory value ledger (E3-R6, PR-6.4b1). Runs the data part of the
// migration prisma/migrations/20261112200000_inventory_value_ledger/migration.sql (the one source of
// that SQL, services/inventory/valueBaselineSql.ts) and reports what it would add: the value_delta
// backfill, a Revaluation per live purchase invoice delta on an STT receipt, and a 'ValuationBaseline'
// Revaluation per item whose stock_value its movements do not explain (no journal).
//
// Dry run (default): runs it in a transaction that is rolled back. After the deploy it must report 0
// new rows (§8 step 9); a gap means a path wrote stock without value. --out writes the rows as CSV.
// --apply --approval <id> --not-production commits it (lib/plainApproval.ts), with one audit row per new
// row: dev/staging only (a database that ran mixed code during the value-ledger train). Every deployed
// container runs with NODE_ENV=production, staging included, so the operator states it with
// --not-production; on production the migration writes the baseline and a gap afterwards is fixed at
// its cause, never with an unjournaled row. --apply writes its CSV (default name when --out is not
// given) before the committing transaction and refuses when that run differs from the dry run.
//
// Every run also lists, read-only: live purchase invoices with a price revision whose delta the
// baseline absorbed (no Revaluation row, see the migration's step 3), and items whose last baseline
// is dated before movements that already existed when it was written. Since v5 is installed before the
// 2026 close (owner decision 1, plan step 12 §5.1) the baseline is dated at the start of the earliest open
// year, so every item that moved in that year before the upgrade is listed: expected, not a gate. Only an
// install after a year close should leave it empty (old decision #19).
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e3-value-baseline.js [--out baseline.csv]
//   node dist/scripts/repair/e3-value-baseline.js --apply --approval <id> --not-production [--out result.csv]
//   (or `npx tsx src/scripts/repair/e3-value-baseline.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import Decimal from 'decimal.js';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import {
  auditValueBaselineRows,
  findValueBaselineNotes,
  readValueBaselineSql,
  runValueBaselineData,
  type ValueBaselineNotes,
  type ValueBaselineReport,
} from '../../services/inventory/valueBaselineSql';
import { failRepairScript, requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainPlan } from './lib/plainApproval';

interface Options {
  apply: boolean;
  notProduction: boolean;
  out: string | null;
}

class DryRunRollback extends Error {
  constructor(readonly report: ValueBaselineReport) {
    super('dry run rollback');
  }
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { apply: false, notProduction: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--not-production') opts.notProduction = true;
    else if (a === '--out') opts.out = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.apply && !opts.notProduction) {
    throw new Error('--apply is for dev/staging only: add --not-production to confirm this is not the production database (there the migration writes the baseline).');
  }
  return opts;
}

function writeCsv(file: string, report: ValueBaselineReport, applied: boolean, approvedBy: string | null) {
  const header = 'movement_number,item_code,day,value_delta,reference_type,reference_number,adjusts_movement_id,applied,approved_by';
  const lines = report.newRows.map((r) => [
    r.movementNumber, r.itemCode, r.date.toISOString().slice(0, 10), r.valueDelta.toFixed(2),
    r.referenceType, r.referenceNumber, r.adjustsMovementId, applied ? 'yes' : 'no', applied ? approvedBy : null,
  ].map(csvCell).join(','));
  writeFileSync(file, `${[header, ...lines].join('\n')}\n`, 'utf8');
  console.log(`CSV: ${file}`);
}

function printReport(report: ValueBaselineReport, committed: boolean) {
  const net = report.newRows.reduce((sum, r) => sum.plus(r.valueDelta), new Decimal(0));
  console.log(`${committed ? 'APPLIED' : 'DRY RUN (rolled back)'}: ${report.newRows.length} new Revaluation row(s), net ${net.toFixed(2)}; `
    + `${report.backfilled} movement value(s) backfilled; ${report.stockValueChanges.length} item stock value(s) set`);
  for (const r of report.newRows) {
    console.log(`  ${r.movementNumber} ${r.itemCode} ${r.date.toISOString().slice(0, 10)}: ${r.valueDelta.toFixed(2)} (${r.referenceType ?? '-'}${r.referenceNumber ? ` ${r.referenceNumber}` : ''})`);
  }
  for (const c of report.stockValueChanges) {
    console.log(`  stock value ${c.itemCode}: ${c.before.toFixed(2)} -> ${c.after.toFixed(2)}`);
  }
}

function printNotes(notes: ValueBaselineNotes) {
  if (notes.revisedInvoices.length > 0) {
    console.log(`${notes.revisedInvoices.length} STT receipt(s) of a revised purchase invoice, delta in the baseline (no Revaluation row):`);
    for (const r of notes.revisedInvoices) console.log(`  ${r.invoiceNumber} ${r.movementNumber} ${r.itemCode}: ${r.delta.toFixed(2)}`);
  }
  if (notes.movementsAfterBaseline.length > 0) {
    console.log(`${notes.movementsAfterBaseline.length} item(s) whose baseline is dated before movements older than it `
      + '(expected after an upgrade before the year close: the baseline is dated at the start of the earliest open year):');
    for (const r of notes.movementsAfterBaseline) {
      console.log(`  ${r.itemCode} ${r.baselineNumber} ${r.baselineDate.toISOString().slice(0, 10)}: ${r.movements} movement(s) after it`);
    }
  }
}

async function dryRun(sql: string): Promise<ValueBaselineReport> {
  try {
    await prisma.$transaction(async (tx) => {
      const report = await runValueBaselineData(tx, sql);
      printNotes(await findValueBaselineNotes(tx));
      throw new DryRunRollback(report);
    }, { timeout: 120000 });
  } catch (e) {
    if (e instanceof DryRunRollback) return e.report;
    throw e;
  }
  throw new Error('dry run did not roll back');
}

const fingerprint = (r: ValueBaselineReport) =>
  r.newRows.map((row) => `${row.movementNumber}:${row.valueDelta.toFixed(2)}`).join('|');

/** What an approval stands for: the Revaluation rows, without the ids each run makes anew. */
const toWrite = (report: ValueBaselineReport) => ({
  script: 'e3-value-baseline',
  rows: report.newRows.map((r) => ({
    movementNumber: r.movementNumber, itemCode: r.itemCode, date: r.date.toISOString().slice(0, 10), value: r.valueDelta.toFixed(2),
    reference: r.referenceNumber ?? r.referenceType ?? 'Revaluation',
  })),
  show: (r) => ({ key: r.movementNumber, action: r.reference, document: r.itemCode, amount: r.value }),
}) satisfies PlainPlan<{ movementNumber: string; itemCode: string; date: string; value: string; reference: string }>;

async function main() {
  const { argv, approval } = takeApprovalFlags(process.argv.slice(2));
  const opts = parseArgs(argv);
  const sql = readValueBaselineSql();
  const preview = await dryRun(sql);
  if (!opts.apply) {
    printReport(preview, false);
    if (opts.out) writeCsv(opts.out, preview, false, null);
    if (await requestPlainApproval(approval, toWrite(preview))) return;
    console.log(preview.newRows.length === 0
      ? 'Clean: every item stock value is explained by its movements.'
      : 'Nothing written. Ask for an approval with --request-approval --operator-user <username>, then pass --apply --approval <id> on dev/staging to write these rows.');
    return;
  }
  const out = opts.out ?? `e3-value-baseline-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  writeCsv(out, preview, false, null);
  const { report, approvedBy } = await withPlainApproval(approval, toWrite(preview), async (tx, by) => {
    const admin = await tx.user.findFirst({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    if (!admin) throw new Error('No active Admin user to record the audit rows under.');
    const result = await runValueBaselineData(tx, sql);
    if (fingerprint(result) !== fingerprint(preview)) {
      throw new Error('The data changed since the dry run; nothing was applied. Run the script again.');
    }
    await auditValueBaselineRows(tx, result, { userId: admin.id, approvedBy: by });
    return { report: result, approvedBy: by };
  });
  printReport(report, true);
  writeCsv(out, report, true, approvedBy);
}

main()
  .catch(failRepairScript)
  .finally(() => prisma.$disconnect());
