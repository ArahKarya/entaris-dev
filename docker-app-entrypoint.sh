#!/bin/sh
set -e

echo "╔══════════════════════════════════════════╗"
echo "║         Entaris — App Container          ║"
echo "╚══════════════════════════════════════════╝"

cd /app/server

# ── 1. Wait for PostgreSQL ──────────────────────────────────────────────────
echo "[APP] Waiting for database..."
until wget -qO- http://localhost:3001/health 2>/dev/null || node -e "
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.query('SELECT 1').then(() => { pool.end(); process.exit(0); }).catch(() => process.exit(1));
" 2>/dev/null; do
  sleep 2
done
echo "[APP] Database connected."

# ── 2. Bring the database to this version ──────────────────────────────────
# Migrations, loose SQL and the upgrade checks (server/prisma/upgrade-database.mjs). A failure stops
# the container: the code reads columns those files add. Baca MIGRATION.md bila berhenti di sini.
echo "[APP] Upgrading database..."
node prisma/upgrade-database.mjs

# ── 3. Auto-seed jika database kosong ───────────────────────────────────────
# Seed only when the users table is readable and empty. A failed query must never
# count as "empty": re-seeding an existing database recreates the demo accounts.
USER_COUNT=$(node -e "
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.query('SELECT COUNT(*)::int AS c FROM users')
    .then(r => { console.log(r.rows[0].c); pool.end(); })
    .catch(() => { console.log('unknown'); pool.end(); });
" 2>/dev/null || echo "unknown")

if [ "$USER_COUNT" = "unknown" ]; then
  echo "[APP] PERINGATAN: jumlah user tidak bisa dibaca, seed dilewati. Periksa koneksi database dan migrasi."
elif [ "$USER_COUNT" = "0" ]; then
  echo "[APP] Database kosong, menjalankan seed data awal..."
  npx tsx prisma/seed.ts
  echo "[APP] Seed selesai — login: admin@entaris.demo / Adminentaris123!dsw"
else
  echo "[APP] Database sudah berisi data ($USER_COUNT user), skip seed."
fi

# ── 4. Start server ────────────────────────────────────────────────────────
echo "[APP] Starting Entaris on port ${PORT:-3001}..."
echo "═══════════════════════════════════════════"
exec node dist/index.js
