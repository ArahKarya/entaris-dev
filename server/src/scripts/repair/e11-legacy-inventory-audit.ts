// Read-only audit of old inventory data and delivery notes for the accountant and the owner (plan step 11,
// PR-11.0b; sections in services/audit/legacyInventoryAudit.ts): opening balances imported twice, old
// revaluing stock counts, temporary notes linked to a smaller Surat Jalan, Surat Jalan lines never billed,
// and what the inventory gap between the ledger and the value book is made of. Its numbers back open
// questions #6, #10 and #11; those for #21 and #22 come from e10-registers-audit.
//
// Writes nothing (no --apply): every section runs in one READ ONLY repeatable-read transaction, so all of
// them see one snapshot. A section that needs a column the database does not have yet prints "not
// available"; one that fails prints the database's message; the run goes on in both cases.
// With --out it writes one CSV, otherwise it prints the summary and the first rows of each section.
//
// Options: --out file.csv   --section <id> (repeatable; all sections without it)
// Exit code: 0 done (findings are not failures), 1 done but a section failed, 2 error.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-legacy-inventory-audit.js [--out inventory-audit.csv] [--section do-partial-billed]
//   (or `npx tsx src/scripts/repair/e11-legacy-inventory-audit.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { legacyInventoryAuditCsv, parseLegacyInventoryAuditArgs, runLegacyInventoryAudit } from '../../services/audit/legacyInventoryAudit';

const SHOWN = 10;

async function main(): Promise<number> {
  const opts = parseLegacyInventoryAuditArgs(process.argv.slice(2));
  const results = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return runLegacyInventoryAudit(tx, { only: opts.sections });
    },
    { timeout: 600_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (opts.out) {
    writeFileSync(opts.out, legacyInventoryAuditCsv(results), 'utf8');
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
      console.log(`    ${r.cause.padEnd(32)} ${r.document.padEnd(22)} ${(r.fiscalYear ?? '').padEnd(10)} ${(r.amount ?? '').padStart(18)}  ${r.detail}`);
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
