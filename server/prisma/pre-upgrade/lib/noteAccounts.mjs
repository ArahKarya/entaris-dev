/**
 * The accounts a Surat Jalan posts to, by system role. Version 5 refuses to post to a group account, so a role
 * still mapped to one stops every Surat Jalan. Read-only; works on v4.2.5 and on v5.
 */
import { migrationApplied } from './connection.mjs';

const ACCOUNTS_MIGRATION = '20261231100000_s12_accounts_roles';

const LABELS = {
  COGS: 'HPP', INVENTORY: 'Persediaan', TAX_OUTPUT: 'PPN Keluaran', SALES: 'Penjualan', INVENTORY_VARIANCE: 'Selisih Persediaan',
  UNBILLED_RECEIVABLE: 'Piutang Belum Ditagih', SAMPLE_EXPENSE: 'Sampel dan Promosi', DONATION_EXPENSE: 'Sumbangan',
  REPLACEMENT_EXPENSE: 'Penggantian Barang Rusak', INVENTORY_LOSS: 'Kehilangan Persediaan',
};
/** Roles that v4.2.5 has already. */
const OLD_ROLES = ['COGS', 'INVENTORY', 'TAX_OUTPUT', 'SALES', 'INVENTORY_VARIANCE'];
/** Roles the upgrade maps itself, with the accounts it makes. */
const NEW_ROLES = ['UNBILLED_RECEIVABLE', 'SAMPLE_EXPENSE', 'DONATION_EXPENSE', 'REPLACEMENT_EXPENSE', 'INVENTORY_LOSS'];
/** The numbers the upgrade wants; one in use is left alone and the next free one is taken. */
const NEW_NUMBERS = ['1.2.6', '2.2.8', '5.13', '6.42', '6.43', '6.44'];
/** The upgrade maps DONATION_EXPENSE to this account when it has this name; it does not make it. */
const DONATION = { number: '6.18', name: 'Beban Sumbangan Sosial' };
/** COGS goes to the detail account under group 5 that new installations use. */
const SUGGESTED = { COGS: '5.1', DONATION_EXPENSE: DONATION.number };
/**
 * Roles suggested by meaning, not by number: charts differ (a chart may keep its stock differences on 6.37
 * "Selisih Persediaan" and uses 6.38 for something else). An active detail account whose name says it.
 */
const BY_NAME = { INVENTORY_VARIANCE: 'selisih persediaan' };

async function loadMappings(client, roles) {
  const { rows } = await client.query(
    `SELECT m.role, a.id, a."accountNumber" AS number, a.name, a."isGroup" AS "isGroup", a."isActive" AS "isActive"
       FROM system_account_mappings m JOIN accounts a ON a.id = m.account_id
      WHERE m.role = ANY($1) ORDER BY m.role, m.sort_order, m.created_at`, [[...roles, 'ROUNDING_ACCOUNT']],
  );
  return rows;
}

async function suggestionByName(client, role) {
  const { rows } = await client.query(
    `SELECT a."accountNumber" AS number, a.name FROM accounts a
      WHERE a."isActive" AND NOT a."isGroup" AND lower(a.name) LIKE '%' || $1 || '%'
        AND a.id NOT IN (SELECT account_id FROM system_account_mappings WHERE role = 'ROUNDING_ACCOUNT') ORDER BY a."accountNumber"`, [BY_NAME[role]],
  );
  if (rows.length === 1) return `Usulan: petakan ke ${rows[0].number} ${rows[0].name}, akun yang sudah dipakai untuk selisih persediaan. Akuntan yang memastikan.`;
  if (rows.length > 1) return `Akuntan memilih satu dari: ${rows.map((r) => `${r.number} ${r.name}`).join(', ')}.`;
  return 'Akuntan membuat akun rinci untuk selisih persediaan (bukan akun pembulatan), lalu memetakannya di Pengaturan > Akun Sistem.';
}

async function suggestion(client, role) {
  if (BY_NAME[role]) return suggestionByName(client, role);
  const number = SUGGESTED[role];
  if (!number) return 'Petakan ke akun rinci yang aktif di Pengaturan > Akun Sistem.';
  const { rows } = await client.query('SELECT name, "isGroup" AS "isGroup", "isActive" AS "isActive" FROM accounts WHERE "accountNumber" = $1', [number]);
  if (rows.length === 0) return `Usulan: buat akun rinci ${number}, lalu petakan di Pengaturan > Akun Sistem. Akuntan yang memastikan.`;
  if (rows[0].isGroup || !rows[0].isActive) return `Akun ${number} ada tetapi grup atau nonaktif. Akuntan menentukan akun rincinya.`;
  return `Usulan: petakan ke ${number} ${rows[0].name} di Pengaturan > Akun Sistem. Akuntan yang memastikan.`;
}

function problemOf(role, account, roundingId) {
  if (account.isGroup) return 'adalah akun grup';
  if (!account.isActive) return 'nonaktif';
  if (role === 'INVENTORY_VARIANCE' && account.id === roundingId) return 'juga dipakai untuk pembulatan';
  return null;
}

/** Goods with an account of their own that cannot be posted to. */
async function itemProblems(client) {
  const { rows } = await client.query(
    `SELECT a."accountNumber" AS number, a.name, COUNT(*)::int AS items FROM inventory_items i JOIN accounts a ON a.id = i.account_id
      WHERE i.is_active AND (a."isGroup" OR NOT a."isActive") GROUP BY 1, 2 ORDER BY 1`,
  );
  return rows.map((r) => `${r.items} barang memakai akun persediaan ${r.number} ${r.name}, yang adalah akun grup atau nonaktif. Pilih akun rinci di data barang.`);
}

/** One line per problem; empty when every Surat Jalan can post. */
export async function noteAccountProblems(client) {
  const roles = (await migrationApplied(client, ACCOUNTS_MIGRATION)) ? [...OLD_ROLES, ...NEW_ROLES] : OLD_ROLES;
  const mappings = await loadMappings(client, roles);
  const roundingId = mappings.find((m) => m.role === 'ROUNDING_ACCOUNT')?.id;
  const perRole = await roles.reduce(async (before, role) => {
    const lines = await before;
    const accounts = mappings.filter((m) => m.role === role);
    const found = accounts.length === 0
      ? [`${LABELS[role]} (${role}) belum dipetakan.`]
      : accounts.flatMap((a) => {
        const problem = problemOf(role, a, roundingId);
        return problem ? [`${LABELS[role]} (${role}): ${a.number} ${a.name} ${problem}.`] : [];
      });
    if (found.length === 0) return lines;
    const advice = await suggestion(client, role);
    return [...lines, ...found.map((line) => `${line} ${advice}`)];
  }, Promise.resolve([]));
  return [...perRole, ...(await itemProblems(client))];
}

/** The account each Surat Jalan role stands on now, so the operator sees which one was found. */
export async function foundAccounts(client) {
  const roles = (await migrationApplied(client, ACCOUNTS_MIGRATION)) ? [...OLD_ROLES, ...NEW_ROLES] : OLD_ROLES;
  const mappings = await loadMappings(client, roles);
  return roles.map((role) => {
    const found = mappings.filter((m) => m.role === role);
    const accounts = found.length === 0 ? 'belum dipetakan' : found.map((a) => `${a.number} ${a.name}${a.isGroup ? ' (akun grup)' : ''}${a.isActive ? '' : ' (nonaktif)'}`).join(', ');
    return `${LABELS[role]} (${role}): ${accounts}`;
  });
}

/** The numbers of the new accounts that this chart uses already; for information. */
export async function takenNumbers(client) {
  const { rows } = await client.query('SELECT "accountNumber" AS number, name FROM accounts WHERE "accountNumber" = ANY($1) ORDER BY 1', [NEW_NUMBERS]);
  return rows.map((r) => `${r.number} ${r.name}`);
}

/** Roles the upgrade cannot map by itself on this chart: somebody does it in Akun Sistem right after. */
export async function mappedByHand(client) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM accounts WHERE "accountNumber" = $1 AND name = $2 AND "rootType" = 'EXPENSE' AND NOT "isGroup" AND "isActive"`, [DONATION.number, DONATION.name],
  );
  return rowCount > 0 ? [] : [`${LABELS.DONATION_EXPENSE} (DONATION_EXPENSE): tidak ada akun ${DONATION.number} "${DONATION.name}" yang aktif`];
}
