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

# 4. Migrasi DB otomatis jalan via entrypoint (server/prisma/upgrade-database.mjs).
#    Bila gagal, aplikasi tidak dinyalakan: baca log-nya.

# 5. Verifikasi
curl -fsS http://localhost:3001/health
docker compose logs -f app | head -40
```

**Dari v4.2.5 ke v5:** ikuti [Upgrade dari v4.2.5 ke v5](#upgrade-dari-v425-ke-v5), bukan prosedur singkat ini.

Kalau salah satu step gagal, restore dari backup:

```bash
bash scripts/restore.sh simple_erp_YYYY-MM-DD_HHMMSS.sql.gz
```

## Upgrade dari v4.2.5 ke v5

Urutan ini untuk satu instalasi. Tiap perusahaan punya database sendiri, jadi ulangi seluruhnya per
instalasi. Versi 5 dipasang **sebelum** buku 2026 ditutup: nilai awal stok jatuh di tahun buku terbuka yang
paling awal, dan HPP Surat Jalan 2026 hanya bisa masuk 2026 selama tahun itu terbuka. Desember 2026 dan
Januari 2027 tidak dikunci di v4.2.5.

Satu jalur dipakai `deploy.sh` dan kedua image: `server/prisma/upgrade-database.mjs` (migrasi, SQL lepas,
pemeriksaan). Bila salah satu langkahnya gagal, **aplikasi tidak dinyalakan**, juga di image all-in-one.
Baca pesan terakhir di log, bereskan, lalu jalankan lagi. Mengulanginya aman.

### Menjalankan skrip pemeriksaan

Skrip ada di `server/prisma/pre-upgrade/` dan berjalan di database v4.2.5 selama aplikasi lama masih hidup.
Semua hanya membaca, kecuali `place-stock-drift.mjs --apply`. Tulisan `<skrip>` di bawah dijalankan begini:

| Cara pasang | Perintah |
|---|---|
| Server tanpa Docker | dari `server/` versi baru: `node -r dotenv/config prisma/pre-upgrade/<skrip>` |
| Docker Compose | `docker compose build`, lalu `docker compose run --rm --no-deps --entrypoint node app prisma/pre-upgrade/<skrip>` (image baru, container lama tetap berjalan) |
| All-in-one | `docker cp server/prisma/pre-upgrade <container>:/app/server/prisma/`, lalu `docker exec <container> sh -lc "cd /app/server && node prisma/pre-upgrade/<skrip>"` |

### Sebelum hari rilis

1. **Tahun buku 2027.** Menurut pemilik sudah dibuat. Periksa di kedua instalasi bahwa tahun 2027 ada, berjalan
   1 Januari s.d. 31 Desember 2027, dan terbuka. `check-before-upgrade.mjs` menolak bila salah satunya tidak terpenuhi.
2. **Gladi di salinan produksi terbaru**, termasuk langkah stok di bawah. Langkah 0 gladi, di v4.2.5 sebelum upgrade:
   bila salinannya belum punya tahun buku 2027 (salinan lama, atau berkas uji `v425.dump`), buat tahun 2027
   (1 Januari s.d. 31 Desember 2027, terbuka); lalu kosongkan antrean persetujuan: setiap pengajuan Invoice Pembelian
   dan permintaan AIRA yang masih menunggu disetujui atau ditolak di v4.2.5. Syarat pemeriksaan tidak dilonggarkan;
   salinan yang belum melewati langkah 0 memang ditolak. Jalankan
   `check-before-upgrade.mjs --year 2026`. Baris `GAGAL` harus beres semua (exit code 0):
   - tahun 2026 terbuka, tahun sebelumnya tertutup, tahun 2027 ada (1 Januari s.d. 31 Desember 2027) dan terbuka,
     Desember 2026 tidak terkunci;
   - ada Super Admin yang aktif;
   - tidak ada pengajuan Invoice Pembelian atau permintaan AIRA yang masih menunggu;
   - setiap akun yang dipakai Surat Jalan adalah akun rinci yang aktif. Bila HPP (COGS) masih di akun grup 5,
     barisnya `GAGAL` dengan perbaikannya: petakan ke akun rinci 5.1 di bawahnya. Skrip menyebut akun yang ditemukan
     untuk setiap peran. `check-accounts.mjs` memeriksa bagian ini saja, dan bisa dijalankan lagi sesudah upgrade;
   - setiap barang yang punya Surat Jalan penjualan Rp 0 sudah diputuskan pemilik (versi 5 menolak Surat Jalan
     penjualan Rp 0). Keputusannya ditulis di berkas kecil, satu baris per barang, lalu diberikan dengan
     `--consignment-items <berkas>`:
     ```text
     <kode barang>;<nama Customer>   barang titipan Customer yang diolah untuknya (maklon); ulangi per Customer
     <kode barang>;gratis            Surat Jalan lama memang barang gratis; yang baru pakai jenis Sampel, Sumbangan, atau Pengganti
     ```
     Berkas yang sama dipakai `e12-consignment-conversion` sesudah upgrade.
3. **Daftar untuk pemilik dan akuntan**, dicetak skrip yang sama:
   - barang yang total stoknya berbeda dengan jumlah di gudang;
   - Surat Jalan yang belum ditagih, per tahun, dan yang harganya harus diisi;
   - Surat Jalan 2026 yang Invoice-nya bertanggal sesudah 2026. HPP-nya pindah ke 31 Desember 2026 hanya lewat daftar
     yang disetujui pemilik (tahap R5);
   - Surat Jalan sebelum 2026 yang Invoice-nya bertanggal sesudah 2026, sebagai daftar terpisah. Tahap R5 juga
     memindahkan HPP-nya, tetapi ke 3.2 Laba Ditahan, bukan ke HPP 2026;
   - Sales Order dengan barang Rp 0. Surat Jalan penjualan Rp 0 ditolak di v5: pakai jenis Sampel, Sumbangan, atau
     Pengganti barang;
   - dokumen bertanggal 31 Desember 2026 yang dimasukkan sesudahnya. Mungkin aslinya Januari 2027 dan diberi tanggal
     itu karena tahun 2027 belum ada. **Tanyakan ke yang memasukkannya**, juga dokumen mana yang mereka tunda. Yang
     salah tanggal dibatalkan dan dibuat ulang; yang ditunda dimasukkan sesudah tahun 2027 ada;
   - "HPP manual sebelum v5": hitungan sistem, HPP yang diketik, selisih, dan akunnya. Untuk diketahui, tidak dijurnal
     ulang;
   - akun sistem yang harus dipetakan dengan tangan sesudah upgrade, dan akun yang ditemukan untuk tiap peran Surat Jalan;
   - Invoice Pembelian yang akan **ditahan** upgrade, dengan alasannya: Invoice yang pernah direvisi harganya dan punya
     biaya tambahan (bagian biaya per baris barang tidak bisa dibaca ulang), dan Invoice yang debit Hutang Belum
     Ditagih di jurnalnya tidak sama dengan qty STT maupun qty Invoice x harga terkunci. Upgrade **tidak berhenti**
     karena Invoice ini: kolomnya dibiarkan kosong, jurnalnya tidak diubah, dan Invoice-nya dicatat di
     `purchase_upgrade_holds`. Sesudah upgrade akuntan memilih lewat `e12-purchase-upgrade-holds` (tahap R5). Sampai itu
     Invoice-nya tidak bisa direvisi, dibatalkan, atau diretur, bulannya tidak bisa dikunci, dan tahunnya tidak bisa
     ditutup.
4. **Batas wajar opname** dihitung dari rata-rata susut produksi, tanpa batas maksimum. Di gladi, buka Stok Opname dan
   serahkan angka per barang ke pemilik. Produksi yang selalu mencatat hasil dalam karung, sak, atau pcs tidak bisa
   dihitung susutnya, jadi batasnya 0 dan setiap selisihnya butuh alasan.

### Hari rilis

1. Hitung fisik tiap gudang di kertas, pada atau dekat 31 Desember 2026.
2. Jalankan `check-before-upgrade.mjs --year 2026` di produksi. Harus exit code 0.
3. Hentikan aplikasi. Buat cadangan, catat nama berkas dan jamnya. Simpan Neraca Saldo, nilai stok, piutang, dan
   hutang sebagai pembanding. Image all-in-one memuat databasenya, jadi container-nya tetap jalan sampai langkah 4
   selesai: tutup dulu akses pengguna (proxy), lalu hentikan.
4. Hanya bila ada selisih stok dengan gudang:
   ```bash
   place-stock-drift.mjs                    # daftar dan hash; tidak mengubah apa pun
   place-stock-drift.mjs --apply --memo <nomor memo> --approved-by <username Super Admin> --hash <hash daftar>
   ```
   Selisihnya dicatat di gudang baru "Gudang Selisih"; bila gudang memuat lebih banyak dari total, jumlahnya minus.
   Total stok, nilainya, dan jurnal tidak berubah. Tanpa nomor memo, Super Admin yang aktif, atau hash daftar yang
   sama, skrip menolak.
5. Pasang versi baru (`bash deploy.sh`, atau `docker compose up -d`, atau container all-in-one dengan volume yang
   sama). Bila berhenti di tengah migrasi dan tidak bisa dibereskan: pulihkan cadangan dan nyalakan versi lama.
   - "total stoknya berbeda dengan jumlah di gudang": belum ada yang dimigrasi. Ulangi langkah 4.
   - "Migrasi ... pernah gagal": jalankan `npx prisma migrate resolve --rolled-back <nama migrasi>`, lalu ulangi.
   - Docker mencoba lagi terus-menerus selama galatnya ada: `docker compose stop app` dulu.
6. Bandingkan Neraca Saldo, nilai stok, piutang, dan hutang dengan langkah 3. Harus sama persis.
7. **Sebelum posting pertama**, dan sebelum pengguna masuk:
   - Pengaturan > Akun Sistem: HPP ke akun rinci 5.1; Selisih Persediaan ke akun yang **sudah dipakai instalasi itu**
     untuk selisih persediaan, menurut artinya, bukan nomornya (nomornya bisa berbeda antarinstalasi, misalnya 6.38 di satu bagan akun dan 6.37 di bagan lain karena
     6.38-nya Beban Lainnya), dan bukan akun pembulatan. `check-accounts.mjs` menyebut akun yang ditemukan; lalu peran
     baru (Piutang Belum Ditagih, Hutang Reimburse Karyawan, Varians Produksi, Sampel, Sumbangan, Penggantian Barang Rusak,
     Kehilangan Persediaan). `check-accounts.mjs` harus `LULUS`;
   - Pengaturan > Perusahaan: PKP atau Non PKP, "PKP sejak", tarif, dan persentase PPN dipakai bersama. **Biarkan awal
     akrual Surat Jalan kosong**: tahap R5 yang mengisinya;
   - akun kas dan bank, dan Status PPN tiap barang (daftar barang punya filter "Status PPN kosong");
   - Jejak Audit > Perbaikan Data: Super Admin mengonfirmasi daftar "Gudang Selisih" yang menunggu.
8. Buka Pemeriksaan Sistem, lalu buka akses pengguna. Minta semua orang memuat ulang tab Entaris.

Sesudah posting pertama di v5, memulihkan cadangan berarti kehilangan posting itu. Sejak saat itu kesalahan
dibetulkan ke depan.

### Perbaikan data sesudah upgrade

Setiap run butuh daftar, memo, dan persetujuan Super Admin di layar. Perintahnya dari `server/`:

```bash
# 1. Daftar (tidak mengubah apa pun)
node dist/scripts/repair/<skrip>.js --out <a>.csv
# 2. Akuntan mengisi keputusan, lalu operator mengajukan
node dist/scripts/repair/<skrip>.js --decisions <keputusan>.csv --out <b>.csv --request-approval --operator-user <username>
# 3. Super Admin menyetujui di Jejak Audit > Perbaikan Data dengan nomor memo
# 4. Backup, lalu jalankan dengan nomor persetujuan itu
node dist/scripts/repair/<skrip>.js --apply --approved-plan <b>.manifest.json --approval <id> \
  --decisions <keputusan>.csv --operator-user <username> --out <hasil>.csv
```

Persetujuan berlaku 7 hari, sekali pakai, dan hanya untuk daftar yang persis sama; bila data berubah, mulai lagi dari
langkah 1. `--undo <runId>` diajukan dan disetujui dengan cara yang sama. Pilihan lama `--approved-by`, `--approval-ref`,
dan `--approved-hash` ditolak. Titik awal selisih (`e1-close-baseline`) juga butuh `--reason`.

**Berkas jawaban aset yang sudah pernah diisi harus diisi ulang** (`e11-fixed-asset-register`): `booked:<akun>` diganti
`booked:<jurnal>`, dengan `@<akun>` di belakangnya bila dua baris jurnal cocok, dan `bank_proof` wajib untuk aset yang
dijual.

Urutannya:

| Tahap | Isi |
|---|---|
| R1 | Pemeriksaan sumber jurnal, struktur akun, saldo awal, dan akun sistem (`e1-journal-source-backfill`, `e2-coa-structure-check`, `e2-opening-balance-audit`, `e2-system-account-audit`) |
| R2-R4 | Buku besar terhadap jurnal, tahun buku, lalu saldo tersimpan (`e1-stt-cancel-model`, `e2-orphan-ale-repair`, `e11-ale-stale-void`, `e11-ale-resync`, `e11-fiscal-year-retag`, `e2-stored-balance-recalc`) |
| Stok | Kosongkan Gudang Selisih: barang yang ditemukan lewat Pindah Gudang, sisanya lewat Stok Opname. Lalu opname tiap gudang dari hitungan kertas, bertanggal 31 Desember 2026 bila tidak ada mutasi sesudahnya |
| R5 | `e12-purchase-upgrade-holds` -> `e12-consignment-conversion --items <berkas pemilik>` -> `e11-cogs-queue-legacy` -> `e11-inventory-value-correction` -> `e11-cancelled-pi-revisions` -> `e11-cogs-queue-legacy` lagi -> `e11-delivery-order-split` -> **`e12-delivery-cost-transition`** -> `e11-inventory-gl-align` |
| Harga | Isi harga Surat Jalan tanpa Sales Order. Putuskan Surat Jalan tahun lama yang belum ditagih: tagih, atau tutup dengan alasan |
| R6-R8 | Saldo pihak, kelebihan bayar, koreksi per temuan, lalu aset: jadwal penyusutan, pastikan aset lama, impor, pelepasan lama |
| Tutup | Akrual Desember dan laporan pajak Desember, kunci 31 Desember 2026, terima sisa selisih sebagai titik awal (alasan dan memo), lalu tutup 2026 |

`e12-delivery-cost-transition` mencatat HPP Surat Jalan lama tepat satu kali, di tahun barangnya dikirim. Ia juga
memindahkan HPP Surat Jalan 2026 yang ditagih Januari 2027 ke 31 Desember 2026, dan mengisi awal akrual Surat Jalan. Ia
menolak jalan selama skrip sebelumnya masih punya baris yang belum diputus, dan Desember 2026 serta Januari 2027 harus
belum dikunci. Sampai tahap ini selesai, Surat Jalan dari tahun sebelum 2026 yang belum ditagih belum bisa ditagih.

`e12-purchase-upgrade-holds` tidak punya keputusan bawaan: per Invoice akuntan memilih `spread-current`, `zero`, atau
`shares:<a>;<b>` (biaya tambahan per baris barang), dan `posted`, `stt`, atau `invoice` (Hutang Belum Ditagih yang
dibalik). Yang diisi hanya kolomnya; jurnalnya tetap, selisihnya dikoreksi terpisah bila perlu.
`e12-consignment-conversion` menjadikan barang yang dinamai pemilik barang titipan Customer (varian dari barang
dasar baru `<kode>-DASAR`) dan Surat Jalan Rp 0-nya pengembalian titipan: tanpa harga, tanpa akrual, tanpa jurnal HPP.
Surat Jalan Rp 0 ke Customer yang tidak dinamai, yang dijual dengan harga, dan Sales Order yang masih terbuka hanya
didaftar untuk pemilik.

**Keputusan bawaan tidak cukup untuk menyelesaikan R5 di data sungguhan.** Data lama biasanya punya baris R5 tanpa keputusan bawaan dan Invoice Pembelian yang ditahan; hitung jumlahnya di gladi tiap instalasi. Daftar yang perlu
orang: `e12-purchase-upgrade-holds` (akuntan, semua baris), `e11-inventory-value-correction` (akuntan: baris `review`
dengan keputusan kosong), `e11-delivery-order-split` (dilihat, bawaan `skip`), `e12-delivery-cost-transition` (baris
`review` untuk pemilik), `e11-inventory-gl-align` (baris `review` tanpa keputusan), dan di luar R5 `e11-ale-resync`,
`e11-overpayment-to-deposit`, dan `e11-fixed-asset-register` (baris `review`). Daftar yang semua barisnya `skip` (misalnya bawaan
`e11-delivery-order-split` untuk Surat Jalan yang perlu diperiksa) tetap diminta persetujuannya
(`--request-approval`) dan dijalankan dengan `--apply` seperti daftar lain, dengan memo dan Super Admin: run itu
mencatat keputusannya, dan skrip sesudahnya menunggu catatan itu. Daftar yang sama untuk kedua kalinya ditolak ("every
skip is recorded already"): tidak ada yang perlu disetujui lagi.

`e11-inventory-gl-align` memberi tanggal jurnalnya menurut aturan koreksi (`correctionTarget`): selama 2026 masih
terbuka, selisih dari 2026 atau sebelumnya dicatat 31 Desember 2026 (lawan 3.2 bila tahun asalnya sudah ditutup atau
tidak diketahui), sehingga buku besar 2026 sama dengan buku nilai per 31 Desember tanpa titik awal selisih.

Kode keluar skrip `e11-*`/`e12-*`: 0 selesai, 1 selesai dengan baris yang dilewati atau menunggu pemeriksaan (bukan
galat, lihat CSV-nya), 2 galat atau ditolak, 3 semua baris yang disetujui berubah sejak dry run. Daftar
`e3-value-baseline` "baseline is dated before movements older than it" memang berisi barang yang bergerak di 2026
sebelum upgrade, karena titik awal nilai bertanggal 1 Januari 2026; daftar itu untuk diketahui, bukan syarat.

Jurnal lama ke akun kontrol (Piutang, Hutang, Persediaan, Uang Muka) yang tidak punya alasan: Buku Besar, filter "Jurnal
ke akun kontrol". Untuk diketahui akuntan, tidak diubah.

Tahun 2026 yang sudah ditutup masih bisa dibuka lagi oleh Super Admin sampai 30 April 2027, dengan alasan. Sesudahnya
koreksi masuk ke 3.2 Laba Ditahan.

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

Migrasi Prisma dan SQL lepas jalan otomatis saat container naik lewat `server/prisma/upgrade-database.mjs`.
Kalau salah satunya gagal, aplikasi tidak dinyalakan (dulu SQL lepas yang gagal hanya memberi peringatan):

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
