// Read-only purchase audit for the accountant (plan step 7, PR-7.0; sections in
// services/purchasing/purchaseAudit.ts): PO over-receipt and counter drift, STT vs PO and invoice
// vs STT mismatches, service lines posted to inventory, STT billing and the accrual ledger per
// Supplier, legacy price revisions, queued approvals that the coming rules refuse, return-like
// manual entries and open discounted PO lines. Its numbers back owner decisions #1-#8, #13-#15,
// #18 and #20-#21 before the step-7 rules ship.
//
// Writes nothing (no --apply): every section runs in one READ ONLY repeatable-read transaction, so
// all of them see one snapshot. Run it on a restored copy of the latest production dump. A section
// that needs a column the dump does not have yet prints "not available" and the run goes on.
// With --out it writes one CSV, otherwise it prints the summary and the first rows of each section.
//
// Options: --out file.csv   --section <id> (repeatable; all sections without it)
// Exit code: 0 done (findings are not failures), 2 error.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e5-purchase-audit.js [--out purchase-audit.csv] [--section stt-billing]
//   (or `npx tsx src/scripts/repair/e5-purchase-audit.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { parsePurchaseAuditArgs, purchaseAuditCsv, runPurchaseAudit } from '../../services/purchasing/purchaseAudit';

const SHOWN = 10;

async function main(): Promise<number> {
  const opts = parsePurchaseAuditArgs(process.argv.slice(2));
  const results = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return runPurchaseAudit(tx, { only: opts.sections });
    },
    { timeout: 300_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (opts.out) {
    writeFileSync(opts.out, purchaseAuditCsv(results), 'utf8');
    console.log(`CSV: ${opts.out}`);
  }
  for (const s of results) {
    if (s.unavailable) {
      console.log(`${s.id}: not available (missing columns: ${s.unavailable.join(', ')}) - ${s.title}`);
      continue;
    }
    console.log(`${s.id}: ${s.rows.length} row(s) - ${s.title}`);
    for (const r of s.rows.slice(0, SHOWN)) {
      console.log(`    ${r.cause.padEnd(34)} ${r.document.padEnd(22)} ${(r.amount ?? '').padStart(16)}  ${r.detail}`);
    }
    if (s.rows.length > SHOWN) console.log(`    … ${s.rows.length - SHOWN} more${opts.out ? ' (see the CSV)' : ' (use --out)'}`);
  }
  console.log('Read only: nothing written.');
  return 0;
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
