/** Conditions of the v4.2.5 database that have to hold on release day. Each returns { ok, text }. */
import { tableExists } from './connection.mjs';
import { noteAccountProblems } from './noteAccounts.mjs';

const ok = (text) => ({ ok: true, text });
const bad = (text) => ({ ok: false, text });

async function fiscalYears(client, offset) {
  const { rows } = await client.query(
    `SELECT name, is_closed AS closed, to_char(start_date + $1::interval, 'YYYY-MM-DD') AS first, to_char(end_date + $1::interval, 'YYYY-MM-DD') AS last
       FROM fiscal_years ORDER BY start_date`, [offset],
  );
  return rows;
}

function yearGates(years, year) {
  const lastDay = `${year}-12-31`;
  const covering = (day) => years.find((y) => y.first <= day && y.last >= day);
  const current = covering(lastDay);
  const next = covering(`${year + 1}-01-01`);
  const olderOpen = years.filter((y) => !y.closed && y.last < `${year}-01-01`).map((y) => y.name);
  return [
    current && !current.closed ? ok(`Tahun buku ${current.name} masih terbuka.`)
      : bad(current ? `Tahun buku ${current.name} sudah ditutup. Buka kembali di versi lama sebelum upgrade.` : `Belum ada tahun buku yang mencakup ${lastDay}.`),
    next ? ok(`Tahun buku sesudahnya (${next.name}) sudah ada.`)
      : bad(`Tahun buku ${year + 1} belum ada. Buat 1 Januari s.d. 31 Desember ${year + 1} di Pengaturan > Tahun Buku.`),
    olderOpen.length === 0 ? ok(`Semua tahun buku sebelum ${year} sudah ditutup.`)
      : bad(`Tahun buku ${olderOpen.join(', ')} belum ditutup. Tutup dulu, supaya nilai awal stok tidak jatuh di tahun itu.`),
  ];
}

/** v4.2.5 has no period lock; a database upgraded halfway may have one. */
async function lockGate(client, year) {
  if (!(await tableExists(client, 'period_lock'))) return ok('Versi ini belum punya kunci periode.');
  const { rows } = await client.query(`SELECT to_char(lock_date, 'YYYY-MM-DD') AS day FROM period_lock WHERE lock_date >= $1`, [`${year}-12-01`]);
  return rows.length === 0 ? ok(`Desember ${year} dan sesudahnya belum dikunci.`) : bad(`Periode terkunci s.d. ${rows[0].day}. Mundurkan ke 30 November ${year} atau sebelumnya.`);
}

async function superAdminGate(client) {
  const { rows } = await client.query(
    'SELECT u.username FROM users u JOIN roles r ON r.key = u.role WHERE u.is_active AND r.is_active AND r.is_super_admin ORDER BY u.username',
  );
  return rows.length > 0 ? ok(`Super Admin aktif: ${rows.map((r) => r.username).join(', ')}.`) : bad('Tidak ada Super Admin yang aktif.');
}

/** Requests whose stored content v5 reads differently: purchase Invoices (VAT choice) and AIRA's (changed arguments). */
async function requestGate(client) {
  const { rows } = await client.query(
    `SELECT document_type AS type, COUNT(*)::int AS count FROM approval_requests
      WHERE status IN ('Pending', 'NeedsRevision') AND (document_type LIKE 'PurchaseInvoice%' OR document_type LIKE 'ai\\_tool:%') GROUP BY 1 ORDER BY 1`,
  );
  return rows.length === 0 ? ok('Tidak ada pengajuan Invoice Pembelian atau permintaan AIRA yang menunggu.')
    : bad(`Pengajuan yang masih menunggu: ${rows.map((r) => `${r.type} (${r.count})`).join(', ')}. Putuskan semuanya dulu.`);
}

export async function gates(client, { year, offset }) {
  const accounts = await noteAccountProblems(client);
  return [
    ...yearGates(await fiscalYears(client, offset), year),
    await lockGate(client, year),
    await superAdminGate(client),
    await requestGate(client),
    ...(accounts.length === 0 ? [ok('Semua akun untuk Surat Jalan adalah akun rinci yang aktif.')] : accounts.map(bad)),
  ];
}
