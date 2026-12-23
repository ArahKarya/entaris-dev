// Read-only comparison of the closed fiscal years with a snapshot written earlier by
// e11-legacy-audit.ts (<out>.closed-years.csv): the last step of the data runbook of step 11 (R9), to
// show that no repair changed a closed year. It compares debit and credit per account, as they are now
// and as they stood at the close (services/audit/legacyClosedYearCompare.ts), and writes nothing.
//
// A year reopened since the snapshot is reported apart and does not fail the run.
//
// Exit code: 0 no year that stayed closed has changed, 1 one has, 2 error (also: the file is not a
// snapshot, was edited, or comes from another database).
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-closed-year-compare.js --before legacy-audit.csv.closed-years.csv
//   (or `npx tsx src/scripts/repair/e11-closed-year-compare.ts …` from a source checkout)

import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import {
  comparisonExitCode, compareWithSnapshot, parseClosedYearCompareArgs, parseClosedYearSnapshot,
} from '../../services/audit/legacyClosedYearCompare';
import { describeDifference } from '../../services/audit/legacyClosedYears';

async function main(): Promise<number> {
  const opts = parseClosedYearCompareArgs(process.argv.slice(2));
  const before = parseClosedYearSnapshot(readFileSync(opts.before, 'utf8'));
  const years = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return compareWithSnapshot(tx, before);
    },
    { timeout: 600_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  console.log(`Snapshot of ${before.takenAt}: ${before.years.length} closed year(s)`);
  for (const y of years) {
    console.log(`${y.fiscalYear}: ${y.verdict} - ${y.note}`);
    for (const [label, rows] of [['now', y.now], ['at close', y.atClose]] as const) {
      for (const d of rows) console.log(`    ${label.padEnd(9)} ${d.accountNumber.padEnd(16)} ${describeDifference(d)}`);
    }
  }
  console.log('Read only: nothing written.');
  return comparisonExitCode(years);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 2;
  })
  .finally(() => prisma.$disconnect());
