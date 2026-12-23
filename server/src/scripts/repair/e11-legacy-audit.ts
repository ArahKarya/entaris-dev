// Read-only audit of old ledger data for the accountant and the owner (plan step 11, PR-11.0a; sections
// in services/audit/legacyAudit.ts): closed years now and at their close, what changed in them since, the
// findings of every detection check, how many of them the ledger repairs could write, the old COGS queue,
// and negative sales documents. Its numbers back open questions #2, #5, #7, #12 and #18.
//
// Writes nothing (no --apply): every section runs in one READ ONLY repeatable-read transaction, so all of
// them see one snapshot. Run it on a restored copy of the latest dump before any decision, and again after
// each stage of the data runbook. A section that needs a column the database does not have yet prints "not
// available"; one that fails prints the database's message; the run goes on in both cases.
//
// With --out it writes one CSV and, when closed-year-snapshot ran, <out>.closed-years.csv: keep that file of
// the first run (R0) for e11-closed-year-compare. An existing <out>.closed-years.csv is never overwritten: the
// run stops with exit 2 before it writes anything, so give each run its own --out. Without --out it prints the
// first rows of each section.
//
// Options: --out file.csv   --section <id> (repeatable; all sections without it)
// Exit code: 0 done (findings are not failures), 1 done but a section or a readiness check failed, 2 error.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-legacy-audit.js [--out legacy-audit.csv] [--section readiness]
//   (or `npx tsx src/scripts/repair/e11-legacy-audit.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { legacyAuditCsv, parseLegacyAuditArgs, runLegacyAudit } from '../../services/audit/legacyAudit';
import { writeClosedYearSnapshot } from '../../services/audit/legacyClosedYearCompare';

const SHOWN = 10;

async function main(): Promise<number> {
  const opts = parseLegacyAuditArgs(process.argv.slice(2));
  const { sections, snapshot } = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return runLegacyAudit(tx, { only: opts.sections });
    },
    { timeout: 600_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (opts.out) {
    // The snapshot first: when it refuses, the CSV of the earlier run stays as it is too.
    if (snapshot) console.log(`Closed years (keep for e11-closed-year-compare): ${writeClosedYearSnapshot(opts.out, snapshot)}`);
    writeFileSync(opts.out, legacyAuditCsv(sections), 'utf8');
    console.log(`CSV: ${opts.out}`);
  }
  for (const s of sections) {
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
      const count = r.count === null ? '' : String(r.count);
      console.log(`    ${r.cause.padEnd(28)} ${(r.document || r.key).padEnd(24)} ${count.padStart(6)} ${(r.amount ?? '').padStart(18)}  ${r.detail}`);
    }
    if (s.rows.length > SHOWN) console.log(`    … ${s.rows.length - SHOWN} more${opts.out ? ' (see the CSV)' : ' (use --out)'}`);
  }
  console.log('Read only: nothing written.');
  return sections.some((s) => s.failed !== null || s.rows.some((r) => s.id === 'readiness' && r.key === 'failed')) ? 1 : 0;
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
