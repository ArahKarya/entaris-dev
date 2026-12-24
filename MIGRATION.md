# Panduan Update & Migrasi — Entaris

Dokumen ini untuk operator/admin yang sudah deploy Entaris di server sendiri dan ingin menarik update dari repo ini tanpa merusak data production.

## TL;DR — Prosedur update aman

```bash
# 1. Backup dulu (WAJIB)
bash scripts/backup.sh

# 2. Pilih versi stabil, bukan main
git fetch --tags
git checkout vX.Y.Z          # lihat tag di GitHub Releases

# 3. Rebuild
docker compose build
docker compose up -d

# 4. Migrasi DB otomatis jalan via entrypoint (prisma migrate deploy)

# 5. Verifikasi
curl -fsS http://localhost:3001/health
docker compose logs -f app | head -40
```

Kalau salah satu step gagal, restore dari backup:

```bash
bash scripts/restore.sh simple_erp_YYYY-MM-DD_HHMMSS.sql.gz
```

## Versi & Semver

Repo ini mengikuti [Semantic Versioning](https://semver.org):

| Bagian | Contoh | Arti |
|---|---|---|
| **MAJOR** | `2.0.0` | Breaking change — butuh tindakan manual (baca changelog) |
| **MINOR** | `1.3.0` | Fitur baru, 100% kompatibel dengan DB lama |
| **PATCH** | `1.2.5` | Bugfix saja, aman auto-update |

Rekomendasi:
- **Production** — pin ke tag PATCH terbaru dalam MINOR yang sama
- **Staging** — ikut MINOR terbaru
- **Development** — boleh ikut `main`

## Yang TIDAK berubah saat update

- Data di database (user, transaksi, COA, invoice, payment, journal entry, dll.)
- File `.env` (tidak pernah di-commit)
- Volume upload (`uploads/`)
- `company_settings` — nama perusahaan, logo, bank account, NPWP
- Konfigurasi branding via DB (lihat _Branding Multi-Industri_ di bawah)

## Yang BISA berubah saat update

1. **Kode aplikasi** — logic server + UI client
2. **Schema DB** — via Prisma migration di `server/prisma/migrations/`
3. **Dependency library** — dari `package.json`
4. **Static asset** — logo default, favicon, template PDF
5. **Docker image** — base, runtime, entrypoint

## Checklist sebelum release MAJOR/MINOR

Kalau kamu fork repo ini dan rilis untuk user lain, pastikan:

- [ ] Semua migration **additive-only** (tambah kolom nullable, tambah tabel, tambah index)
- [ ] Jangan `DROP COLUMN` kolom yang dipakai user — pakai pola **expand → contract**:
  1. Release N: tambah kolom baru, sync dua arah di code
  2. Release N+1: migrate data dari kolom lama ke baru
  3. Release N+2 (major): baru drop kolom lama
- [ ] Rename kolom/tabel pakai `ALTER ... RENAME` (preserve data), dan update semua referensi code di PR yang sama
- [ ] Perubahan business logic akuntansi (GL posting, balance calculation) WAJIB backward-compatible — tidak boleh mengubah interpretasi transaksi historis
- [ ] Tambahkan entry di `CHANGELOG.md` + bagian _Breaking Changes_ kalau ada
- [ ] Test di staging dengan DB clone dari production sebelum tag release

## Branding Multi-Industri

Aplikasi ini didesign supaya **1 repo bisa dipakai banyak industri** tanpa fork:

| Elemen branding | Sumber | Cara ganti |
|---|---|---|
| Nama perusahaan | DB `company_settings.companyName` | Pengaturan → Perusahaan |
| Logo invoice/PDF | DB `company_settings.logoUrl` | Pengaturan → Perusahaan (upload) |
| Alamat, NPWP, kontak | DB `company_settings.*` | Pengaturan → Perusahaan |
| Info rekening bank invoice | DB `invoice_settings.sales.bankAccounts` | Pengaturan → Invoice |
| Login page (nama + logo) | API `/api/public/branding` (baca dari DB) | Otomatis dari Pengaturan → Perusahaan |
| Sidebar header | DB `company_settings.companyName` | Otomatis |
| Document title tab browser | DB `company_settings.companyName` | Otomatis |
| Favicon & PWA icon | Static di `client/public/` | Fork repo atau build image custom |
| PWA manifest name | Build-time `client/vite.config.ts` | Fork repo atau build image custom |

Yang masih perlu fork/custom build: favicon, PWA icon, PWA manifest name. Sisanya cukup set di UI Pengaturan.

## Kalau migration gagal

Migration Prisma jalan otomatis di `docker-app-entrypoint.sh` via `npx prisma migrate deploy`. Kalau gagal:

1. Container app restart-loop — cek log: `docker compose logs app`
2. Cek migration file paling akhir di `server/prisma/migrations/`
3. Kalau perlu rollback: **restore backup**, jangan edit `_prisma_migrations` manual
4. Report issue dengan log error lengkap

### Migrasi trigger jejak audit (`20261106000000_audit_trail_append_only`)

Migrasi ini hanya DDL: membuat fungsi `entaris_audit_trail_append_only()` dan dua trigger di
`audit_trail` agar baris audit tidak bisa diubah atau dihapus. Penyebab gagal yang paling mungkin:
user database aplikasi bukan pemilik tabel `audit_trail` (`CREATE TRIGGER` butuh owner). Prisma lalu
menandai migrasi gagal (P3009) dan container restart-loop.

1. Baca galatnya: `docker compose logs app`.
2. Perbaiki penyebabnya, mis. `ALTER TABLE audit_trail OWNER TO <user_aplikasi>;` sebagai superuser.
3. Tandai migrasi gagal itu sebagai dibatalkan, lalu restart agar dijalankan ulang:
   ```bash
   docker compose run --rm app sh -c "cd /app/server && npx prisma migrate resolve --rolled-back 20261106000000_audit_trail_append_only"
   docker compose restart app
   ```
4. Buka halaman Pemeriksaan Sistem: cek "Trigger database wajib" harus OK.

Kalau cek itu merah padahal migrasi sudah tercatat berhasil, restart tidak membantu
(`prisma migrate deploy` melewati migrasi yang sudah tercatat). Ikuti pesan cek itu:

- **Trigger nonaktif** (mis. setelah `ALTER TABLE audit_trail DISABLE TRIGGER ...` saat perawatan):
  aktifkan lagi tiap trigger yang disebut, sebagai pemilik tabel:
  ```sql
  ALTER TABLE audit_trail ENABLE TRIGGER audit_trail_append_only_row;
  ALTER TABLE audit_trail ENABLE TRIGGER audit_trail_append_only_truncate;
  ```
- **Trigger hilang** (di-drop manual): jalankan ulang SQL migrasinya. SQL itu aman diulang
  (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` lalu `CREATE TRIGGER`), jadi juga
  memulihkan trigger yang nonaktif:
  ```bash
  docker compose run --rm app sh -c "cd /app/server && npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261106000000_audit_trail_append_only/migration.sql"
  ```
  Jangan pakai `migrate resolve --rolled-back` untuk kasus ini: perintah itu hanya untuk migrasi yang
  gagal.

Catatan: setelah restore cadangan lama (dibuat sebelum trigger ada), cek itu merah sampai aplikasi
dimulai ulang, karena migrasi baru berjalan lagi saat boot. Migrasi SQL lepas yang mengubah
`audit_trail` wajib menjalankan `SELECT set_config('entaris.audit_purge', 'on', true)` di awal
transaksinya sendiri (`BEGIN; ... COMMIT;`), seperti `20261003000000_scrub_ai_service_token_audit.sql`.

### Migrasi trigger alokasi pembayaran (`20261201100000_payment_allocation_soft_cancel`)

Migrasi ini menambah kolom `allocation_date`, `is_cancelled`, `cancelled_at`, `cancelled_by_id` di
`payment_allocations`, mengisi `allocation_date` dari tanggal pembayaran (hari bisnis WIB), lalu
membuat dua trigger agar baris alokasi tidak bisa dihapus atau diubah (batal pembayaran hanya
menandai `is_cancelled`). Migrasi berhenti dengan `RAISE` bila ada alokasi yang pembayarannya hilang.
Penyebab gagal lain sama dengan trigger jejak audit: user database aplikasi bukan pemilik tabel.
Langkah perbaikannya sama (ganti nama tabel dan folder migrasinya). SQL migrasi ini aman diulang,
jadi trigger yang hilang dipulihkan dengan:

```bash
docker compose run --rm app sh -c "cd /app/server && npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261201100000_payment_allocation_soft_cancel/migration.sql"
```

Trigger nonaktif diaktifkan lagi dengan `ALTER TABLE payment_allocations ENABLE TRIGGER
payment_allocations_append_only_update;` (dan `..._delete`). Hapus data dummy dan pembersih fixture
tes memakai `SELECT set_config('entaris.audit_purge', 'on', true)` di transaksinya sendiri; reset data
memakai TRUNCATE yang tidak dicegat trigger baris.

`allocation_date` baris lama diisi dari tanggal pembayaran. Tanggal yang tersimpan di tengah malam UTC
tetap pada harinya; jam lain dibaca pada `entaris.app_utc_offset`, atau +07:00 bila tidak disetel,
sama dengan hari bisnis aplikasi. Instalasi WITA atau WIT menyetel zonanya (sebagai superuser) sebelum
migrasi ini berjalan:

```sql
ALTER DATABASE <nama_database> SET entaris.app_utc_offset = '+08:00';
```

Bila zona tidak disetel dan ada pembayaran yang tersimpan tepat pada jam bulat antara 12:00 dan 23:00
UTC selain 17:00, migrasi berhenti dengan pesan `set entaris.app_utc_offset`: jam itu bisa jam WIB
sungguhan atau tengah malam zona lain (16:00 WITA, 15:00 WIT). Setel zona instalasi (juga `'+07:00'`
untuk WIB), tandai migrasinya gagal lalu jalankan ulang deploy (SQL-nya aman diulang):

```bash
docker compose run --rm app sh -c "cd /app/server && npx prisma migrate resolve --rolled-back 20261201100000_payment_allocation_soft_cancel"
```

Setelah migrasi berjalan, tanggal itu tidak bisa diubah lewat aplikasi karena trigger menolaknya.

### Migrasi trigger arsip revisi dokumen (`20261201900000_document_revisions`)

Migrasi ini hanya DDL dan tanpa data: tabel baru `document_revisions` (arsip baris lama yang diganti
saat edit Data Produksi) beserta fungsi `entaris_document_revisions_append_only()` dan satu trigger
baris yang menolak UPDATE dan DELETE. Tidak ada trigger TRUNCATE, jadi "Hapus data uji coba" dan
reset data tetap mengosongkan tabel ini. Penyebab gagal sama dengan trigger jejak audit (user database
aplikasi bukan pemilik tabel); langkah perbaikannya sama (ganti folder migrasinya). SQL migrasi ini
aman diulang, jadi trigger yang hilang dipulihkan dengan:

```bash
docker compose run --rm app sh -c "cd /app/server && npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261201900000_document_revisions/migration.sql"
```

Trigger nonaktif diaktifkan lagi dengan `ALTER TABLE document_revisions ENABLE TRIGGER
document_revisions_append_only_row;`. Hapus data dummy lama dan pembersih fixture tes memakai
`SELECT set_config('entaris.audit_purge', 'on', true)` di transaksinya sendiri. Riwayat edit produksi
dari sebelum migrasi ini sudah terhapus dan tidak bisa dipulihkan.

### Migrasi trigger buku besar (`ledger_balance_triggers`)

Migrasi ini (belum dirilis; di-gate di rencana langkah 5) hanya DDL: dua trigger tertunda yang
menolak transaksi yang membuat satu grup buku besar (`accounting_ledger_entries`, per
`reference_type` + `reference_id`) tidak seimbang atau terpecah tahun buku, dan jurnal
(`journal_entry_accounts`) yang debit dan kreditnya berbeda walau 0,01. Penolakan terjadi saat
COMMIT dan sampai ke klien sebagai 409 `LEDGER_UNBALANCED`. Penyebab gagal yang paling mungkin sama
dengan trigger jejak audit: user database aplikasi bukan pemilik tabel (`CREATE TRIGGER` butuh
owner), sehingga Prisma menandai migrasi gagal (P3009) dan container restart-loop.

1. Baca galatnya: `docker compose logs app`.
2. Perbaiki penyebabnya, mis. `ALTER TABLE accounting_ledger_entries OWNER TO <user_aplikasi>;` dan
   `ALTER TABLE journal_entry_accounts OWNER TO <user_aplikasi>;` sebagai superuser.
3. Tandai migrasi gagal itu sebagai dibatalkan, lalu restart agar dijalankan ulang:
   ```bash
   docker compose run --rm app sh -c "cd /app/server && npx prisma migrate resolve --rolled-back <folder_migrasi_trigger_buku_besar>"
   docker compose restart app
   ```
4. Buka halaman Pemeriksaan Sistem: cek "Trigger database wajib" harus OK.

Darurat (trigger menolak koreksi yang sah, dan datanya sudah diperiksa akuntan): matikan trigger
sebagai pemilik tabel, jalankan koreksinya, lalu aktifkan lagi. Cek "Trigger database wajib" merah
selama trigger nonaktif, dan itu disengaja.

```sql
ALTER TABLE accounting_ledger_entries DISABLE TRIGGER trg_ale_group_balanced;
-- koreksi data di sini
ALTER TABLE accounting_ledger_entries ENABLE TRIGGER trg_ale_group_balanced;
```

Kalau cek itu merah padahal migrasi sudah tercatat berhasil, restart tidak membantu:

- **Trigger nonaktif**: `ALTER TABLE <tabel> ENABLE TRIGGER <nama>;` untuk tiap trigger yang disebut
  pesan cek (tabel dan nama tertulis di sana).
- **Trigger hilang** (di-drop manual): jalankan ulang SQL migrasinya. SQL itu aman diulang
  (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` lalu `CREATE CONSTRAINT TRIGGER`):
  ```bash
  docker compose run --rm app sh -c "cd /app/server && npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/<folder_migrasi_trigger_buku_besar>/migration.sql"
  ```

Catatan restore: cadangan dibuat dengan `pg_dump --clean --if-exists` (`services/backupService.ts`).
Restore dump yang dibuat sebelum trigger buku besar ada menghapus trigger itu dari database,
sedangkan `_prisma_migrations` ikut kembali ke keadaan dump. Cek "Trigger database wajib" merah
sampai aplikasi dimulai ulang dan `prisma migrate deploy` menjalankan migrasinya lagi saat boot.

Gerbang sebelum migrasi ini dirilis: audit buku besar harian (contoh cron:
`scripts/ops/ledger-audit-daily.sh`) harus bersih selama satu siklus rilis.

### Constraint total dokumen penjualan (`20261202000000_sales_doc_total_check`)

Migrasi ini menambah CHECK `(grand_total >= 0 OR status = 'Cancelled') NOT VALID` di
`sales_invoices`, `quotations`, `sales_orders`, dan `proforma_invoices` (dua tabel terakhir lewat
pasangan SQL lepas `20261202000000_sales_doc_total_check_loose.sql`). Dokumen lama tidak diperiksa
saat migrasi, tetapi PostgreSQL memeriksa setiap UPDATE: dokumen negatif lama yang belum batal tetap
bisa dibatalkan, sedangkan ubahan lain atasnya ditolak dengan 400 `SALES_DOC_TOTAL_NEGATIVE`.
Migrasi mencetak NOTICE berisi jumlah dokumen negatif yang masih aktif per tabel.

**Gerbang deploy:** NOTICE itu (dan audit 8.0a `sales-totals`) harus 0 di keempat tabel sebelum rilis.
Perubahan status juga ditolak, jadi dokumen negatif aktif bisa macet: Sales Order negatif yang punya
Surat Jalan aktif tidak bisa membatalkan SJ-nya (status SO dihitung ulang), invoice dari SJ itu tidak
bisa dibatalkan (ikut membatalkan SJ), dan SO-nya sendiri tidak bisa dibatalkan selama SJ aktif.
Penawaran negatif berstatus Sent dilewati sweeper kedaluwarsa dan tercatat di log
(`Quotation sweeper skipped quotations with a negative total`). Akuntan membatalkan dokumen negatif
yang bisa dibatalkan, dan memperbaiki total Penawaran, Sales Order, atau Proforma yang tidak bisa (contoh SO:
`UPDATE sales_orders SET biaya_lain = 0, grand_total = subtotal WHERE id = '...'`, sesuaikan dengan
koreksinya) sebelum migrasi dijalankan. **Total Invoice jangan diubah dengan SQL:** Invoice sudah punya
jurnal, dan jurnal itu tidak ikut berubah, sehingga Piutang di Buku Besar berbeda dengan sisa tagihan. Invoice
yang ditolak menu menunggu keputusan akuntan tentang koreksi yang mengubah Invoice dan jurnalnya sekaligus.
Perbaikan status `e4-sales-invoice-audit --apply` melewati
invoice bertotal negatif (dicetak sebagai `left out (negative grand total)`), karena constraint ini
menolak perubahan statusnya; batalkan invoice itu dulu, lalu jalankan ulang audit.

**Rumus total berubah (keputusan #32):** Invoice, Sales Order, Penawaran, dan Proforma kini memakai
satu rumus (`services/salesDocTotals.ts`): PPN dihitung dari baris sebelum potongan header, seperti
Invoice. Sales Order dengan potongan dan PPN yang dibuat atau diedit sesudah rilis ini totalnya bisa
sedikit lebih besar dari sebelumnya (dulu PPN SO dihitung sesudah potongan), dan `amount` baris dari
klien diabaikan. Dokumen yang sudah tersimpan tidak diubah; audit 8.0a `sales-totals` mendaftar
SO/Penawaran/Proforma yang totalnya berbeda bila dihitung ulang, untuk diumumkan ke tim penjualan.

- **Constraint hilang** (cek "Constraint database wajib" merah, mis. di-drop manual): jalankan ulang
  kedua SQL-nya. Keduanya aman diulang:
  ```bash
  docker compose run --rm app sh -c "cd /app/server && npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261202000000_sales_doc_total_check/migration.sql && npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261202000000_sales_doc_total_check_loose.sql"
  ```
  SQL ini memasang ulang keempatnya sebagai NOT VALID, jadi tabel yang sudah divalidasi harus
  divalidasi lagi.
- **VALIDATE** hanya lewat skrip `e11-sales-total-validate`, setelah akuntan dan pemilik menyetujui run
  itu. Skrip memvalidasi per tabel, hanya tabel yang tidak punya dokumen negatif aktif, dan mendaftar
  dokumen yang masih menahan tabel lain (keputusan #10). Sampai semua tabel divalidasi, cek "Constraint
  database wajib" kuning. Invoice negatif dibatalkan dari menu, sesudah retur, pembayaran, alokasi uang
  muka, dan penyesuaian piutangnya. Bila menu menolak, atau Invoice, jurnal, atau baris Buku Besarnya ada di
  tahun buku tertutup (`closed-year`) atau pada/sebelum tanggal kunci periode (`period-locked`), jangan ubah
  totalnya dengan SQL: tabelnya tetap belum divalidasi sampai akuntan memutuskan.
  Dry-run (tidak mengubah apa pun):
  ```bash
  node dist/scripts/repair/e11-sales-total-validate.js --out <berkas>.csv
  ```

## Backup rutin

Script backup otomatis sudah disediakan:

```bash
bash scripts/setup-backup.sh    # one-time: install cron daily jam 02:00
bash scripts/backup.sh          # manual backup sekarang
bash scripts/restore.sh         # list backup tersedia
bash scripts/restore.sh <file>  # restore spesifik
```

Backup disimpan di branch `backups` repo git, max 3 file (auto-rotate).

## FAQ

**Q: Kalau saya pull dari `main` tanpa pin tag, apa risikonya?**
A: Kamu akan terima perubahan eksperimental yang belum rilis stabil. Boleh untuk staging, **hindari di production**.

**Q: Apakah data lama saya aman kalau saya update dari v1.x ke v2.x?**
A: Baca `CHANGELOG.md` bagian _Breaking Changes_. MAJOR version selalu butuh backup dulu dan kemungkinan tindakan manual.

**Q: Saya sudah customize nama perusahaan di UI Pengaturan. Kalau update, apakah hilang?**
A: Tidak. `seed.ts` pakai `upsert ... update: {}` — row existing tidak disentuh. Yang di DB tetap.

**Q: Saya fork repo ini, mau ganti favicon/PWA icon. Bagaimana cara merge update upstream tanpa konflik?**
A: Taruh asset custom di `client/public/` pakai nama berbeda (`favicon-custom.png`), lalu update `index.html` + `vite.config.ts` di fork saja. Saat merge upstream, konflik terbatas di 2 file itu.
