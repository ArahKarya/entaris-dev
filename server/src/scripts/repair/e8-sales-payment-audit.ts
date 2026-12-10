// Read-only sales, payment and deposit audit for the accountant (plan step 8, PR-8.0a; sections in
// services/audit/salesPaymentAudit.ts): Surat Jalan billing, return credit above money received,
// revenue accounts, document totals, payment split accounts, deleted allocation history,
// overpayments, unsourced refunds, deposits, small remainders, invoice status and Sales Order
// links. Its numbers back owner decisions #1-#2, #4-#8, #10-#16, #19-#20, #22 and #32 before the
// step-8 rules ship (plan §8 item 2).
//
// Writes nothing (no --apply): every section runs in one READ ONLY repeatable-read transaction, so
// all of them see one snapshot. Run it on a restored copy of the latest production dump. A section
// that needs a column the dump does not have yet prints "not available" and the run goes on; a
// section whose query still fails on that schema prints "failed" with the database's message (it
// runs under a savepoint) and the run goes on too. Migrate the dump first to get every section.
// With --out it writes one CSV, otherwise it prints the summary and the first rows of each section.
//
// Options: --out file.csv   --section <id> (repeatable; all sections without it)
// Exit code: 0 done (findings are not failures), 1 done but a section failed, 2 error.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e8-sales-payment-audit.js [--out sales-payment-audit.csv] [--section deposits]
//   (or `npx tsx src/scripts/repair/e8-sales-payment-audit.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { parseSalesPaymentAuditArgs, runSalesPaymentAudit, salesPaymentAuditCsv } from '../../services/audit/salesPaymentAudit';

const SHOWN = 10;

async function main(): Promise<number> {
  const opts = parseSalesPaymentAuditArgs(process.argv.slice(2));
  const results = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return runSalesPaymentAudit(tx, { only: opts.sections });
    },
    { timeout: 300_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (opts.out) {
    writeFileSync(opts.out, salesPaymentAuditCsv(results), 'utf8');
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
      console.log(`    ${r.cause.padEnd(38)} ${r.document.padEnd(22)} ${(r.amount ?? '').padStart(16)}  ${r.detail}`);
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
