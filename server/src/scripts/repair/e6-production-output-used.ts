// Read-only report of production runs cancelled or edited after their output went out (E6-R10,
// PR-6.12). Before PR-6.12 such a cancel or edit took the output back at its own value, so what the
// output changed in the value of the goods that went out since stayed in COGS. Each cancelled
// output row with no true-up is listed with the quantity that went out before its cancel and the
// true-up the cancel missed, estimated with the value replay (+ = the book is short of it). The
// production movements whose run no longer exists are listed too; they are reported, not a failure.
// The lists are defined in services/production/productionAudit.ts. This script never writes to the
// database; a correction is a journal the accountant approves.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e6-production-output-used.js [--out file.csv]
//   (or `npx tsx src/scripts/repair/e6-production-output-used.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import Decimal from 'decimal.js';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import { findProductionOutputUsed } from '../../services/production/productionAudit';

interface Options {
  out: string | null;
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { findings, orphans } = await prisma.$transaction((tx) => findProductionOutputUsed(tx), { timeout: 120000 });

  if (opts.out) {
    const header = 'kind,run_id,run_number,run_state,movement_id,movement_number,item_id,item_code,quantity,value_delta,posted_at,cancelled_at,outbound_in_window,estimated_true_up,note';
    const lines = [
      ...findings.map((f) => ['output_used', f.runId, f.runNumber, f.runState, f.movementId, f.movementNumber, f.itemId, f.itemCode,
        f.quantity, f.valueDelta, f.postedAt.toISOString(), f.cancelledAt.toISOString(), f.outboundInWindow, f.estimatedTrueUp ?? '', f.note]),
      ...orphans.map((o) => ['orphan', o.referenceId ?? '', o.referenceNumber ?? '', '', o.movementId, o.movementNumber, o.itemId, '',
        '', '', '', '', '', '', `${o.movementType}${o.isCancelled ? ' (cancelled)' : ''}: the run no longer exists`]),
    ].map((cells) => cells.map(csvCell).join(','));
    writeFileSync(opts.out, `${[header, ...lines].join('\n')}\n`, 'utf8');
    console.log(`CSV: ${opts.out}`);
  }

  const total = findings.reduce((sum, f) => sum.plus(f.estimatedTrueUp ?? 0), new Decimal(0));
  const unvalued = findings.filter((f) => f.estimatedTrueUp === null).length;
  console.log(`READ ONLY: ${findings.length} cancelled production output(s) whose item went out before the cancel; estimated true-up ${total.toFixed(2)} (${unvalued} not valued)`);
  console.log(`  ${orphans.length} production movement(s) whose run no longer exists`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
