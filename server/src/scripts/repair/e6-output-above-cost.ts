// Read-only report of production runs valued above their cost (E6-R7, PR-6.11a). Before the caps a
// manual HPP, a typed main output price or by-product NRV was taken as given, so a run could put
// more value into stock than its inputs took out plus its conversion cost; the excess was credited
// to the conversion account up to the conversion total and the rest to COGS. Each active run is
// listed with its cost, output value and excess. The lists are defined in
// services/production/productionAudit.ts. This script never writes to the database; a correction is
// a journal the accountant approves.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e6-output-above-cost.js [--out file.csv]
//   (or `npx tsx src/scripts/repair/e6-output-above-cost.ts …` from a source checkout)

import { writeFileSync } from 'node:fs';
import Decimal from 'decimal.js';
import { prisma } from '../../lib/prisma';
import { csvCell } from '../../utils/csv';
import { findOutputAboveCost } from '../../services/production/productionAudit';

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
  const rows = await prisma.$transaction((tx) => findOutputAboveCost(tx), { timeout: 120000 });

  if (opts.out) {
    const header = 'run_id,run_number,date,hpp_manual_override,total_cost,output_value,byproduct_value,excess,nrv_above_cost,note';
    const lines = rows.map((r) =>
      [r.runId, r.runNumber, r.date, r.hppManualOverride, r.totalCost, r.outputValue, r.byproductValue, r.excess, r.nrvAboveCost, r.note]
        .map(csvCell)
        .join(','),
    );
    writeFileSync(opts.out, `${[header, ...lines].join('\n')}\n`, 'utf8');
    console.log(`CSV: ${opts.out}`);
  }

  const total = rows.reduce((s, r) => s.plus(r.excess), new Decimal(0));
  console.log(`READ ONLY: ${rows.length} active production run(s) valued above their cost; total excess ${total.toFixed(2)}`);
  for (const r of rows) console.log(`  ${r.runNumber}: excess ${r.excess} (${r.note})`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
