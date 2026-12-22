// Read-only reports audit for the accountant and the owner (plan step 9, PR-9.0; sections in
// services/audit/reportsAudit.ts): accounts that are cash by number prefix only, proposed report
// groups per account, ledger rows on group or inactive accounts, opening journals and payments,
// invoices against the AR/AP ledger per party, duplicate reconciliation matches, invoice stock lines
// against their posted stock-out, and the query plans of the ledger query shapes. Its numbers back
// open questions #1, #3, #4, #5, #7, #8 and #11 and the 9.F1 index decision (plan §8 item 2).
//
// Writes nothing (no --apply): every section runs in one READ ONLY repeatable-read transaction, so
// all of them see one snapshot (perf runs EXPLAIN ANALYZE of SELECTs only). Run it on a restored
// copy of the latest production dump. A section that needs a column the dump does not have yet
// prints "not available" and the run goes on; a section whose query still fails on that schema
// prints "failed" with the database's message (it runs under a savepoint) and the run goes on too.
// With --out it writes one CSV, otherwise it prints the summary and the first rows of each section.
//
// Options: --out file.csv   --section <id> (repeatable; all sections without it)
// Exit code: 0 done (findings are not failures), 1 done but a section failed, 2 error.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e9-reports-audit.js [--out reports-audit.csv] [--section cash-prefix]
//   (or `npx tsx src/scripts/repair/e9-reports-audit.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { parseReportsAuditArgs, reportsAuditCsv, runReportsAudit } from '../../services/audit/reportsAudit';

const SHOWN = 10;

async function main(): Promise<number> {
  const opts = parseReportsAuditArgs(process.argv.slice(2));
  const results = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return runReportsAudit(tx, { only: opts.sections });
    },
    { timeout: 600_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (opts.out) {
    writeFileSync(opts.out, reportsAuditCsv(results), 'utf8');
    console.log(`CSV: ${opts.out}`);
  }
  for (const s of results) {
    if (s.unavailable) {
      console.log(`${s.id}: not available (missing columns: ${s.unavailable.join(', ')}) - ${s.title}`);
      continue;
    }
    if (s.failed !== null) {
      console.log(`${s.id}: failed (${s.failed}) - ${s.title}`);
      continue;
    }
    console.log(`${s.id}: ${s.rows.length} row(s) - ${s.title}`);
    for (const r of s.rows.slice(0, SHOWN)) {
      console.log(`    ${r.cause.padEnd(28)} ${r.document.padEnd(22)} ${(r.amount ?? '').padStart(16)}  ${r.detail}`);
    }
    if (s.rows.length > SHOWN) console.log(`    … ${s.rows.length - SHOWN} more${opts.out ? ' (see the CSV)' : ' (use --out)'}`);
  }
  console.log('Read only: nothing written.');
  return results.some((s) => s.failed !== null) ? 1 : 0;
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
