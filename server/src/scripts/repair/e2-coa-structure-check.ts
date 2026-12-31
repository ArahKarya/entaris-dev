// Chart-of-accounts structure check (E2-R6). Dry run by default: lists accounts whose stored type
// disagrees with their number or their parent, and with --out writes them as CSV for the accountant.
//   revenueAsExpense    7.x stored as EXPENSE: --apply sets REVENUE (the only change this script makes)
//   rootTypeVsPrefix    root type differs from the number's first digit: fix by hand
//   childVsParent       root type differs from the parent's: fix by hand
//   groupWithLedger, inactiveWithLedger, dottedOrphan   information only
// The repair changes how an amount is presented, not the profit of any fiscal year. accounts.balance
// is recalculated from the ledger rows of every year. An account with ledger rows in a CLOSED year is not
// touched unless --include-closed-years acknowledges that those years then show the amount as revenue.
// --apply needs an approval of these rows (lib/plainApproval.ts); the approver goes on one audit row per account and in
// the CSV, which --apply always writes (default file name when --out is not given) before the
// transaction starts, so an unwritable path stops the run before anything commits.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e2-coa-structure-check.js [--out file.csv]
//   node dist/scripts/repair/e2-coa-structure-check.js --apply --approval <id> [--include-closed-years] [--out file.csv]
//   (or `npx tsx src/scripts/repair/e2-coa-structure-check.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import {
  applyCoaStructureRepair,
  CoaRepairRefusal,
  planCoaStructureCheck,
  type CoaFindingRow,
} from '../../services/coa/coaStructureRepair';
import { RepairRefusal } from './lib/approvalRequest';
import { failRepairScript, requestPlainApproval, takeApprovalFlags, withPlainApproval, type PlainPlan } from './lib/plainApproval';

interface Options {
  apply: boolean;
  includeClosedYears: boolean;
  out: string | null;
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { apply: false, includeClosedYears: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--include-closed-years') opts.includeClosedYears = true;
    else if (a === '--out') opts.out = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('Use either --apply or --dry-run.');
  return opts;
}

function writeCsv(file: string, rows: readonly CoaFindingRow[], applied: ReadonlySet<string>, approvedBy: string | null) {
  const header = 'kind,action,account_number,name,root_type,account_type,expected_root_type,parent_number,ledger_rows,closed_year_ledger_rows,balance,applied,approved_by';
  const lines = rows.map((r) => {
    const done = r.action === 'fix' && applied.has(r.accountNumber);
    return [
      r.kind, r.action, r.accountNumber, r.name, r.rootType, r.accountType, r.expectedRootType, r.parentNumber,
      r.ledgerRows, r.closedYearLedgerRows, r.balance, done ? 'yes' : 'no', done ? approvedBy : null,
    ]
      .map(csvCell)
      .join(',');
  });
  writeFileSync(file, `${[header, ...lines].join('\n')}\n`, 'utf8');
  console.log(`CSV: ${file}`);
}

/** What an approval stands for: the accounts re-typed, and whether closed years change their presentation. */
const toWrite = (plan: readonly CoaFindingRow[], includeClosedYears: boolean) => ({
  script: 'e2-coa-structure-check', options: { includeClosedYears },
  rows: plan.filter((r) => r.action === 'fix')
    .map((r) => ({ accountId: r.accountId, accountNumber: r.accountNumber, name: r.name, from: r.rootType, to: r.expectedRootType, closedYears: r.closedYearLedgerRows > 0 })),
  show: (r) => ({ key: r.accountNumber, action: 'fix', detail: `${r.name}: ${r.from} -> ${r.to}${r.closedYears ? ' (closed years)' : ''}` }),
}) satisfies PlainPlan<{ accountNumber: string; name: string; from: string; to: string | null; closedYears: boolean }>;

async function main() {
  const { argv, approval } = takeApprovalFlags(process.argv.slice(2));
  const opts = parseArgs(argv);
  const plan = await planCoaStructureCheck(prisma);
  const count = (action: CoaFindingRow['action']) => plan.filter((r) => r.action === action).length;
  console.log(`Chart of accounts findings: ${plan.length} (fix ${count('fix')}, manual ${count('manual')}, info ${count('info')})`);
  for (const r of plan) {
    const closed = r.closedYearLedgerRows > 0 ? ` [${r.closedYearLedgerRows} ledger row(s) in closed years]` : '';
    console.log(`  ${r.action} ${r.kind} ${r.accountNumber} ${r.name}: ${r.rootType}${r.expectedRootType ? ` -> ${r.expectedRootType}` : ''}${closed}`);
  }

  const out = opts.out ?? (opts.apply ? `e2-coa-structure-${new Date().toISOString().replace(/[:.]/g, '-')}.csv` : null);
  let applied = new Set<string>();
  let approvedBy: string | null = null;
  const write = toWrite(plan, opts.includeClosedYears);
  if (opts.apply) {
    if (out) writeCsv(out, plan, applied, null);
    const result = await withPlainApproval(
      approval, write, (tx, by) => applyCoaStructureRepair(tx, plan, { approvedBy: by, includeClosedYears: opts.includeClosedYears }),
    );
    approvedBy = result.approvedBy;
    applied = new Set(result.applied);
    console.log(`Re-typed ${result.applied.length} account(s) to REVENUE, approved by ${result.approvedBy}.`);
    if (result.skipped.length > 0) console.log(`Skipped (changed since the plan): ${result.skipped.join(', ')}`);
  } else if (!(await requestPlainApproval(approval, write))) {
    console.log('Dry run: nothing written. Ask for an approval with --request-approval --operator-user <username>, then pass --apply --approval <id> to re-type the fix rows.');
  }

  if (out) writeCsv(out, plan, applied, approvedBy);
}

main()
  .catch((e) => failRepairScript(e instanceof CoaRepairRefusal ? new RepairRefusal(e.message) : e))
  .finally(() => prisma.$disconnect());
