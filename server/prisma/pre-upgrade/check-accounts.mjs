/**
 * Read-only: does every account a Surat Jalan posts to stand on an active detail account? Run it before the
 * upgrade from v4.2.5 and again after it, before the first posting. The health check "Delivery Note Accounts"
 * of v5 reports the same for the cost accounts.
 *
 * Usage (from server/, DATABASE_URL set): node prisma/pre-upgrade/check-accounts.mjs
 * Exit code: 0 all good, 1 something to fix.
 */
import { inTransaction, runMain, withClient } from './lib/connection.mjs';
import { foundAccounts, noteAccountProblems } from './lib/noteAccounts.mjs';

runMain(() => withClient(async (client) => {
  const [problems, found] = await inTransaction(client, async () => [await noteAccountProblems(client), await foundAccounts(client)], { readOnly: true });
  console.log('Akun yang ditemukan per peran:');
  for (const line of found) console.log(`  ${line}`);
  if (problems.length === 0) {
    console.log('LULUS: semua akun untuk Surat Jalan adalah akun rinci yang aktif.');
    return;
  }
  console.log(`GAGAL: ${problems.length} hal perlu dibetulkan.`);
  for (const line of problems) console.log(`  ${line}`);
  process.exitCode = 1;
}));
