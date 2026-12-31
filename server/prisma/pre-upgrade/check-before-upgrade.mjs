/**
 * Read-only, on the v4.2.5 database: the conditions for the release day and the lists the owner and the accountant
 * go through first. Run it on a copy at the rehearsal and on production just before the upgrade.
 *
 * Usage (from server/, DATABASE_URL set): node prisma/pre-upgrade/check-before-upgrade.mjs --year 2026 [> file.txt]
 * --year is the year whose books are closed after the upgrade. Exit code: 0 every condition holds, 1 not.
 */
import { inTransaction, migrationApplied, runMain, withClient } from './lib/connection.mjs';
import { VALUE_LEDGER_MIGRATION } from './lib/drift.mjs';
import { gates } from './lib/gates.mjs';
import { lists } from './lib/lists.mjs';

function parseYear(argv) {
  if (argv.length === 2 && argv[0] === '--year' && /^20\d\d$/.test(argv[1])) return Number(argv[1]);
  throw new Error('Pakai --year <tahun yang akan ditutup setelah upgrade>, misalnya --year 2026.');
}

runMain(async () => {
  const scope = { year: parseYear(process.argv.slice(2)), offset: process.env.APP_UTC_OFFSET || '+07:00' };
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
