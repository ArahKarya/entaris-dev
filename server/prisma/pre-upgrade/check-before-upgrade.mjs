/**
 * Read-only, on the v4.2.5 database: the conditions for the release day and the lists the owner and the accountant
 * go through first. Run it on a copy at the rehearsal and on production just before the upgrade.
 *
 * Usage (from server/, DATABASE_URL set):
 *   node prisma/pre-upgrade/check-before-upgrade.mjs --year 2026 [--consignment-items <file>] [> file.txt]
 * --year is the year whose books are closed after the upgrade. --consignment-items is the owner's decision per item
 * with Surat Jalan at Rp 0 (lib/zeroNotes.mjs). Exit code: 0 every condition holds, 1 not.
 */
import { inTransaction, migrationApplied, runMain, withClient } from './lib/connection.mjs';
import { VALUE_LEDGER_MIGRATION } from './lib/drift.mjs';
import { gates } from './lib/gates.mjs';
import { lists } from './lib/lists.mjs';
import { readOwnerItems } from './lib/zeroNotes.mjs';

const USAGE = 'Pakai --year <tahun yang akan ditutup setelah upgrade> [--consignment-items <berkas>], misalnya --year 2026.';

function parseArgs(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--year', '--consignment-items'].includes(argv[i]) || !argv[i + 1] || flags.has(argv[i])) throw new Error(USAGE);
    flags.set(argv[i], argv[i + 1]);
  }
  const year = flags.get('--year');
  if (!year || !/^20\d\d$/.test(year)) throw new Error(USAGE);
  return { year: Number(year), ownerItems: readOwnerItems(flags.get('--consignment-items')) };
}

runMain(async () => {
  const scope = { ...parseArgs(process.argv.slice(2)), offset: process.env.APP_UTC_OFFSET || '+07:00' };
  await withClient(async (client) => {
    if (await migrationApplied(client, VALUE_LEDGER_MIGRATION)) throw new Error('Database ini sudah di-upgrade. Untuk akun, jalankan check-accounts.mjs.');
    const [conditions, found] = await inTransaction(client, async () => [await gates(client, scope), await lists(client, scope)], { readOnly: true });
    console.log(`PEMERIKSAAN SEBELUM UPGRADE (hanya membaca), tahun buku ${scope.year}`);
    for (const { ok, text } of conditions) console.log(`${ok ? 'LULUS' : 'GAGAL'}  ${text}`);
    for (const { title, lines } of found) {
      console.log(`\n${title}`);
      for (const line of lines) console.log(`  ${line}`);
    }
    if (conditions.some((c) => !c.ok)) process.exitCode = 1;
  });
});
