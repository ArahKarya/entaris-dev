// Read-only controls audit for the accountant and the owner (plan step 8, PR-8.0b; sections in
// services/audit/controlsAudit.ts): self-approved requests, requests only their requester could
// decide, approval rules, the roles that decide, AIRA requests left mid-execution, GA vehicle
// journals, cash book and payment request postings on control accounts, and cash book rows already
// in the ledger. Its numbers back owner decisions #24-#30 and G-31 before the step-8 control rules
// ship (plan §8 item 2 (i)).
//
// Writes nothing (no --apply): every section runs in one READ ONLY repeatable-read transaction, so
// all of them see one snapshot. Run it on a restored copy of the latest production dump. A section
// that needs a column the dump does not have yet prints "not available" and the run goes on; a
// section whose query still fails on that schema prints "failed" with the database's message (it
// runs under a savepoint) and the run goes on too.
// With --out it writes one CSV, otherwise it prints the summary and the first rows of each section.
//
// Options: --out file.csv   --section <id> (repeatable; all sections without it)
// Exit code: 0 done (findings are not failures), 1 done but a section failed, 2 error.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e8-controls-audit.js [--out controls-audit.csv] [--section approval-queue]
//   (or `npx tsx src/scripts/repair/e8-controls-audit.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { controlsAuditCsv, parseControlsAuditArgs, runControlsAudit } from '../../services/audit/controlsAudit';

const SHOWN = 10;

async function main(): Promise<number> {
  const opts = parseControlsAuditArgs(process.argv.slice(2));
  const results = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return runControlsAudit(tx, { only: opts.sections });
    },
    { timeout: 300_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (opts.out) {
    writeFileSync(opts.out, controlsAuditCsv(results), 'utf8');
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
      console.log(`    ${r.cause.padEnd(34)} ${r.document.padEnd(22)} ${(r.amount ?? '').padStart(16)}  ${r.detail}`);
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
