// Rows whose currency code is not IDR in accounts, company_settings and payment_requests (E2-R7,
// E8-R12 stage 1: bookkeeping and payment requests are rupiah only). Expected to find none: the API
// never stored a foreign account or payment request currency, and only the company settings form
// accepted one. Dry run by default: prints every row and, with --out, writes them as CSV.
// --apply sets the code to IDR (nothing else is written: no amount, no journal) and needs
// an approval of these rows (lib/plainApproval.ts); the approver is recorded on one audit row per rewritten row
// (action E2_RUPIAH_ONLY_REPAIR, in the same transaction) and goes into the CSV, which --apply
// always writes (default file name when --out is not given) BEFORE the transaction, so a path
// that cannot be written stops the run before anything is committed.
// Run the dry run before deploying the rupiah-only change.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e2-rupiah-only-check.js [--out file.csv]
//   node dist/scripts/repair/e2-rupiah-only-check.js --apply --approval <id> [--out file.csv]
//   (or `npx tsx src/scripts/repair/e2-rupiah-only-check.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import { applyRupiahOnlyFixes, planRupiahOnlyFixes, type RupiahOnlyRow } from '../../services/rupiahOnlyRepair';
import { requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainPlan } from './lib/plainApproval';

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

/** What an approval stands for. */
const toWrite = (rows: readonly RupiahOnlyRow[]): PlainPlan<RupiahOnlyRow> => ({
  script: 'e2-rupiah-only-check', rows, show: (r) => ({ key: r.id, action: 'set IDR', document: r.label, detail: `${r.table}: ${r.currency} -> IDR` }),
});

/** action is 'set IDR' on an --apply run (rows changed since the plan are skipped, see console), else 'report'. */
function writeCsv(file: string, rows: readonly RupiahOnlyRow[], approvedBy: string | null) {
  const header = 'table,id,label,currency,action,approved_by';
  const lines = rows.map((r) =>
    [r.table, r.id, r.label, r.currency, approvedBy ? 'set IDR' : 'report', approvedBy].map(csvCell).join(','),
  );
  writeFileSync(file, `${[header, ...lines].join('\n')}\n`, 'utf8');
  console.log(`CSV: ${file}`);
}

async function main() {
  const { argv, approval } = takeApprovalFlags(process.argv.slice(2));
  const opts = parseArgs(argv);
  const plan = await planRupiahOnlyFixes(prisma);
  const count = (table: RupiahOnlyRow['table']) => plan.filter((r) => r.table === table).length;
  console.log(
    `Rows with a currency other than IDR: ${plan.length} ` +
      `(accounts ${count('accounts')}, company_settings ${count('company_settings')}, payment_requests ${count('payment_requests')})`,
  );
  for (const r of plan) console.log(`  ${r.table} ${r.label}: ${r.currency}`);

  const out = opts.out ?? (opts.apply ? `e2-rupiah-only-check-${new Date().toISOString().replace(/[:.]/g, '-')}.csv` : null);
  if (out) writeCsv(out, plan, null);

  if (opts.apply) {
    const result = await withPlainApproval(approval, toWrite(plan), (tx, by) => applyRupiahOnlyFixes(tx, plan, by));
    if (out) writeCsv(out, plan, result.approvedBy);
    console.log(`Set ${result.applied.length} currency code(s) to IDR, approved by ${result.approvedBy}.`);
    if (result.skipped.length > 0) console.log(`Skipped (changed since the plan): ${result.skipped.join(', ')}`);
  } else if (!(await requestPlainApproval(approval, toWrite(plan)))) {
    console.log('Dry run: nothing written. Ask for an approval with --request-approval --operator-user <username>, then pass --apply --approval <id> to set them to IDR.');
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
