// Prasyarat bersama tes integrasi di database yang baru di-seed (CI): seed membuat admin, akun dan
// pengaturan, tetapi tidak membuat gudang maupun Supplier. Masing-masing dibuat HANYA bila belum ada
// satu pun yang aktif, jadi database dev yang sudah berisi data tidak tersentuh. Tahun buku hari ini dibuat
// hanya bila belum ada tahun buku yang memuat hari ini.
import pg from 'pg';

export default async function setup(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) return; // tanpa database semua tes integrasi dilewati
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO warehouses (id, code, name, is_active, is_default, created_at, updated_at)
       SELECT gen_random_uuid()::text, 'IT-GUDANG', 'Gudang Uji Integrasi', true, true, now(), now()
       WHERE NOT EXISTS (SELECT 1 FROM warehouses WHERE is_active)
       ON CONFLICT (code) DO NOTHING`,
    );
    await client.query(
      `INSERT INTO parties (id, name, "partyType", is_active, created_at, updated_at)
       SELECT gen_random_uuid()::text, 'Supplier Uji Integrasi', 'Supplier', true, now(), now()
       WHERE NOT EXISTS (SELECT 1 FROM parties WHERE is_active AND "partyType" IN ('Supplier', 'Both'))`,
    );
    // The seed makes fiscal year 2026 only. Many tests post on today (a price revision, a cancel that sweeps
    // its period), so the year of today (WIB) must exist, as the seed's year did while it was 2026.
    await client.query(
      `INSERT INTO fiscal_years (id, name, start_date, end_date, is_closed, created_at)
       SELECT gen_random_uuid()::text, y::text, make_date(y, 1, 1), make_date(y, 12, 31), false, now()
       FROM (SELECT extract(year FROM now() AT TIME ZONE 'Asia/Jakarta')::int AS y) t
       WHERE NOT EXISTS (SELECT 1 FROM fiscal_years WHERE (now() AT TIME ZONE 'Asia/Jakarta')::date BETWEEN start_date::date AND end_date::date)
       ON CONFLICT (name) DO NOTHING`,
    );
  } finally {
    await client.end();
  }
}
