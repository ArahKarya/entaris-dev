# Toolset: Dashboard (`dashboard`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

17 tool (read 17, write 0, critical 0)

## Tujuan

Toolset **dasbor** adalah ringkasan angka cepat yang sama dengan kartu dan grafik di halaman Dasbor Entaris: posisi kas, piutang/hutang, tren laba, Invoice jatuh tempo, peringatan stok, dan pemeliharaan. Semua tool read-only dan murah dijalankan (tanpa parameter atau dengan `startDate`/`endDate`). Gunakan untuk "gambaran singkat sekarang"; untuk angka resmi per periode gunakan toolset **laporan**.

## ALUR BISNIS

### Peta tool

| Kebutuhan | Tool | Catatan |
|---|---|---|
| Kas, piutang, hutang, persediaan, laba periode | `rpt_dashboard` | periode bawaan bulan berjalan; saldo per akhir `endDate`, paling lambat hari ini |
| Pendapatan vs beban per bulan | `rpt_dash_charts` | bawaan 6 bulan terakhir |
| Laba per bulan | `rpt_dash_monthly_profit` | bawaan 12 bulan terakhir |
| Rincian beban per akun | `rpt_dash_expense_breakdown` | bawaan bulan berjalan |
| Kas masuk/keluar harian | `rpt_dash_cash_flow` | dari jurnal akun kas/bank |
| Saldo tiap akun kas/bank | `get_cash_position` | saldo buku besar per tanggal (bawaan hari ini) |
| Umur piutang & hutang (5 bucket) | `rpt_dash_aging_summary` | per akhir tanggal `asOf` (bawaan hari ini) |
| Invoice lewat jatuh tempo | `rpt_dash_overdue` | gabungan jual+beli, 10 teratas |
| Invoice akan jatuh tempo 14 hari | `rpt_dash_upcoming_due` | gabungan, 8 teratas |
| Customer/Supplier teratas | `rpt_dash_top_customers`, `rpt_dash_top_vendors` | 5 teratas per periode (bawaan bulan berjalan), dikurangi retur |
| Rasio keuangan | `rpt_dash_financial_ratios` | current ratio, DER, DAR per `date` (bawaan hari ini) |
| Surat Jalan belum ditagih | `rpt_dash_pending_do` | penjualan, masih punya sisa belum ditagih |
| Item stok di bawah minimum | `rpt_dash_stock_alerts` | maks. 20 |
| Item stok minus | `rpt_dash_negative_stock` | maks. 50, + gerak terakhir |
| Aset tetap (KPI, kategori, penyusutan jatuh tempo) | `rpt_fa_dashboard` | - |
| Pemeliharaan (PM, work order, pajak/asuransi kendaraan, dokumen) | `rpt_dash_maintenance` | izin per sumber GA |

### Aturan data

- **Parameter periode**: `rpt_dashboard`, `rpt_dash_charts`, `rpt_dash_expense_breakdown`, `rpt_dash_cash_flow`, `rpt_dash_monthly_profit`, `rpt_dash_top_customers`, `rpt_dash_top_vendors` menerima `startDate`/`endDate` (`YYYY-MM-DD`, hari bisnis WIB; `endDate` inklusif sampai akhir hari itu). Nilai tidak valid menghasilkan HTTP 400, sama seperti toolset laporan. Grafik bulanan dan harian dikelompokkan per bulan/hari WIB.
- **Saldo** `rpt_dashboard` dan `rpt_dash_financial_ratios` dihitung dari buku besar aktif per akhir hari (`endDate` / `date`), jadi bisa dipakai untuk posisi historis. Saldo `rpt_dashboard` dibaca paling lambat hari ini (`asOf` di respons): baris bertanggal sesudah hari ini belum menjadi saldo, walau `endDate` (mis. akhir bulan berjalan) lebih jauh; laba periode tetap menghitung seluruh periode. `get_cash_position` dihitung dengan cara yang sama pada akhir tanggal `date` (bawaan hari ini); totalnya sama dengan kas di Neraca tanggal itu.
- `rpt_dashboard`: akun dipilih menurut **peran Akun Sistem** (dicocokkan per id, bukan awalan nomor): kas = peran Kas; piutang = peran Piutang Usaha; hutang = peran Hutang Usaha **saja** (PPN Keluaran, uang muka Customer, hutang belum ditagih, dan liabilitas lain tidak termasuk); uang muka Supplier = peran Uang Muka Pembelian; nilai persediaan = akun persediaan item + peran Persediaan (himpunan yang sama dengan cek persediaan vs buku besar). Piutang, hutang, dan uang muka Supplier termasuk akun yang memegang peran itu sebelum dipindah, jadi periode sebelum pemindahan tetap benar. Tidak ada batas bawah 0: kelebihan bayar membuat hutang negatif, persediaan negatif = anomali stok. Laba = pendapatan (kredit-debit) dikurangi beban (debit-kredit) pada periode, sama dengan `rpt_profit_loss` untuk rentang itu.
- `rpt_dash_charts`, `rpt_dash_monthly_profit`, `rpt_dash_expense_breakdown`: nilai bersih dari buku besar, tidak dipotong ke 0; bulan rugi dan akun beban bersaldo kredit tampil negatif.
- `rpt_dash_top_customers`: DPP = jumlah baris Invoice − potongan + biaya lain (tanpa PPN/PPh) dari Invoice bertanggal di periode, dikurangi DPP retur penjualan bertanggal di periode; Invoice lama dengan PPN di header (sebelum PPN per baris) dihitung sebesar pendapatan yang dibukukannya (termasuk PPN yang masuk pendapatan), sama dengan nilai returnya, sehingga retur penuh = 0. `rpt_dash_top_vendors`: grand total Invoice pembelian (termasuk PPN) pada akhir periode (revisi harga bertanggal sesudahnya tidak ikut), ditambah selisih revisi harga bertanggal di periode atas Invoice periode sebelumnya, dikurangi nilai hutang retur pembelian atas Invoice, menurut tanggal masing-masing dokumen. Respons memuat `documents`, `returns`, dan `total` = selisihnya.
- `rpt_dash_cash_flow` membaca jurnal akun yang dipetakan ke peran CASH, dari modul mana pun (Pembayaran, Pengajuan Pembayaran, Buku Kas, jurnal manual). Per dokumen per hari: bersih positif = masuk, negatif = keluar. Transfer antarakun kas, jurnal saldo awal (OPENING) dan jurnal tutup buku tidak dihitung.
- `rpt_dash_aging_summary` memakai rekonstruksi yang sama dengan `rpt_aging` (laporan) per akhir tanggal `asOf`: Invoice bersisa dan saldo awal pihak pada tanggal itu. Umur = hari kalender WIB sejak jatuh tempo, atau sejak tanggal Invoice bila tanpa jatuh tempo. Bucket: Belum JT, 1-30, 31-60, 61-90, >90 hari, ditambah "Penyesuaian & selisih buku besar" bila ada penyesuaian manual atau selisih. `totalReceivable`/`totalPayable` = saldo buku besar Piutang/Hutang pada tanggal itu.
- `rpt_dash_overdue` dan `rpt_dash_upcoming_due` mengecualikan Draft, Cancelled, Paid. Pemisahan: lewat jatuh tempo vs jatuh tempo dalam 14 hari ke depan.
- `rpt_dash_stock_alerts`: item aktif dengan `minimumStock > 0` dan stok <= minimum. `rpt_dash_negative_stock`: stok item atau stok gudang < 0 (hasil bypass stok negatif oleh admin; lihat capability `inventory.negative_stock`).
- `rpt_dash_pending_do`: Surat Jalan penjualan yang masih punya sisa belum ditagih; `totalQty`, `itemCount` dan `unit` menghitung sisa itu saja, `ageDays` = umur dalam hari kerja (WIB) sejak tanggalnya. Sampel, sumbangan, pengganti dan sisa yang sudah ditutup tidak tampil. HPP-nya sudah dijurnal saat Surat Jalan; bila akrual aktif, pendapatannya juga sudah masuk buku besar di akhir bulan, jadi sisa ini berarti belum ditagih, bukan pendapatan yang hilang. Nilainya per Surat Jalan ada di `do_unbilled` (toolset penjualan).
- `rpt_fa_dashboard`: jumlah dan nilai hanya aset berstatus Active; penyusutan bulan ini/YTD juga memuat bulan yang sudah diposting dari aset yang kini dilepas.
- `rpt_dash_maintenance`: tidak dipasang di belakang izin `reports`. Handler mengecek tiga izin view: `ga_maintenance` (jadwal PM & work order), `ga_vehicle` (pajak & asuransi kendaraan), `ga_documents` (dokumen legal). Hanya sumber yang diizinkan yang dimuat; ketiganya ditolak = HTTP 403. State jatuh tempo: `overdue`, `today`, `soon` (<= 7 hari), `scheduled`; daftar akan datang dipotong 8 baris.

### Hak akses

- Bawaan: modul `reports` view (Admin, Accountant, Viewer). Kartu stok di aplikasi (`rpt_dash_stock_alerts`, `rpt_dash_negative_stock`) cukup izin `reports` ATAU `inventory`; lewat AIRA keduanya butuh `reports`, jadi StaffProduksi memakai `inv_items_list`.
- `rpt_dash_maintenance`: lihat di atas (izin GA per sumber; bawaan hanya Admin karena modul `ga_*` tidak ada di matriks bawaan peran lain).

### Jebakan umum

- Dasbor bukan laporan resmi: tidak ada filter perusahaan/gudang. Piutang dan hutang di `rpt_dashboard` = saldo buku besar per akhir `endDate` (paling lambat hari ini), sama dengan total `rpt_dash_aging_summary` untuk `asOf` tanggal yang sama.
- `rpt_dash_financial_ratios` membaca Neraca per `date`: aset/liabilitas lancar menurut kelompok laporan efektif akun (atribut COA), ekuitas termasuk laba sampai tanggal itu. Akun tanpa kelompok lancar/tidak lancar tidak masuk angka lancar (`unclassifiedAccounts` > 0 = perlu diklasifikasi di Daftar Akun). Rasio dikembalikan 0 bila penyebut <= 0.
- `rpt_dash_top_*` bawaan bulan berjalan, bukan seluruh riwayat.
- `net` `rpt_dash_cash_flow` = `netChange` `rpt_cash_flow` untuk periode yang sama. `totalIn`/`totalOut` dasbor dihitung per dokumen kas, sedangkan laporan memecah per akun lawan dan kategori (operasi/investasi/pendanaan), jadi rinciannya tidak sama.
- Untuk daftar lengkap Invoice jatuh tempo (bukan 8-10 teratas) gunakan `get_receivable_schedule`/`get_payable_schedule` di toolset laporan.

### Peta istilah

| Istilah Indonesia | Istilah kode/sistem |
|---|---|
| Belum JT | belum jatuh tempo (`current`) |
| Surat Jalan / DO | Delivery Order (`pending-do`) |
| Stok minimum | `minimumStock` |
| Stok minus | `current_stock < 0` |
| PM | Preventive Maintenance (jadwal pemeliharaan) |
| Nilai buku | `bookValue` aset tetap |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`get_cash_position`](#get_cash_position) | read | - | `GET /api/dashboard/cash-position` |
| [`rpt_dash_aging_summary`](#rpt_dash_aging_summary) | read | - | `GET /api/dashboard/aging-summary` |
| [`rpt_dash_cash_flow`](#rpt_dash_cash_flow) | read | - | `GET /api/dashboard/cash-flow` |
| [`rpt_dash_charts`](#rpt_dash_charts) | read | - | `GET /api/dashboard/charts` |
| [`rpt_dash_expense_breakdown`](#rpt_dash_expense_breakdown) | read | - | `GET /api/dashboard/expense-breakdown` |
| [`rpt_dash_financial_ratios`](#rpt_dash_financial_ratios) | read | - | `GET /api/dashboard/financial-ratios` |
| [`rpt_dash_maintenance`](#rpt_dash_maintenance) | read | - | `GET /api/dashboard/maintenance` |
| [`rpt_dash_monthly_profit`](#rpt_dash_monthly_profit) | read | - | `GET /api/dashboard/monthly-profit` |
| [`rpt_dash_negative_stock`](#rpt_dash_negative_stock) | read | - | `GET /api/dashboard/negative-stock` |
| [`rpt_dash_overdue`](#rpt_dash_overdue) | read | - | `GET /api/dashboard/overdue` |
| [`rpt_dash_pending_do`](#rpt_dash_pending_do) | read | - | `GET /api/dashboard/pending-do` |
| [`rpt_dash_stock_alerts`](#rpt_dash_stock_alerts) | read | - | `GET /api/dashboard/stock-alerts` |
| [`rpt_dash_top_customers`](#rpt_dash_top_customers) | read | - | `GET /api/dashboard/top-customers` |
| [`rpt_dash_top_vendors`](#rpt_dash_top_vendors) | read | - | `GET /api/dashboard/top-vendors` |
| [`rpt_dash_upcoming_due`](#rpt_dash_upcoming_due) | read | - | `GET /api/dashboard/upcoming-due` |
| [`rpt_dashboard`](#rpt_dashboard) | read | - | `GET /api/dashboard/metrics` |
| [`rpt_fa_dashboard`](#rpt_fa_dashboard) | read | - | `GET /api/dashboard/fixed-assets` |

## Rincian tool

### get_cash_position

**Ringkasan:** Saldo buku besar per akun kas/bank (akun yang dipetakan ke peran CASH) pada akhir tanggal date (bawaan hari ini) beserta total; total = kas di Neraca dan saldo kas akhir rpt_cash_flow pada tanggal itu. Akun nonaktif atau grup hanya tampil bila masih bersaldo.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/cash-position` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal posisi kas (bawaan hari ini) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "get_cash_position",
  "args": {
    "date": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{asOf, accounts[{accountId, accountNumber, name, balance}], total}.>"
}
```

**Isi hasil:** {asOf, accounts[{accountId, accountNumber, name, balance}], total}.

**Tool terkait:** [`rpt_cash_flow`](laporan.md#rpt_cash_flow)

### rpt_dash_aging_summary

**Ringkasan:** Ringkasan umur piutang dan hutang per akhir tanggal asOf (bawaan hari ini) dari rekonstruksi yang sama dengan rpt_aging: 5 ember (Belum JT, 1-30, 31-60, 61-90, >90 hari; umur = hari kalender menurut tanggal WIB sejak jatuh tempo, atau sejak tanggal Invoice bila tanpa jatuh tempo) dari Invoice bersisa dan saldo awal pihak, plus ember ke-6 "Penyesuaian & selisih buku besar" bila ada penyesuaian manual atau selisih terhadap buku besar (juga bila selisih antarpihak saling meniadakan). totalReceivable/totalPayable = saldo buku besar akun Piutang/Hutang (= jumlah ember). differenceReceivable/differencePayable = selisih buku besar saja (neto, tanpa penyesuaian manual); partiesWithDifferenceReceivable/partiesWithDifferencePayable = jumlah pihak yang selisihnya bukan 0 (perlu diperiksa walau netonya 0).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/aging-summary` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `asOf` | query | `date` | tidak | Posisi akhir hari (bawaan hari ini) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_aging_summary",
  "args": {
    "asOf": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{asOf, receivable[{label,amount}], payable[{label,amount}], totalReceivable, totalPayable,>"
}
```

**Isi hasil:** {asOf, receivable[{label,amount}], payable[{label,amount}], totalReceivable, totalPayable, differenceReceivable, differencePayable, partiesWithDifferenceReceivable, partiesWithDifferencePayable}.

**Error umum**

- 400: asOf tidak valid

**Tool terkait:** [`rpt_aging`](laporan.md#rpt_aging)

### rpt_dash_cash_flow

**Ringkasan:** Kas masuk dan keluar harian dari jurnal akun kas/bank (akun yang dipetakan ke peran CASH) pada periode (bawaan bulan berjalan; startDate/endDate opsional), dari modul mana pun: Pembayaran, Pengajuan Pembayaran, Buku Kas, jurnal manual. Per dokumen per hari: bersih positif = kas masuk, negatif = kas keluar; transfer antarakun kas, jurnal saldo awal (OPENING) dan jurnal tutup buku tidak dihitung. net = netChange rpt_cash_flow untuk periode yang sama.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/cash-flow` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_cash_flow",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{startDate, endDate, days[{date, cashIn, cashOut}] (hanya hari yang ada kas masuk/keluar),>"
}
```

**Isi hasil:** {startDate, endDate, days[{date, cashIn, cashOut}] (hanya hari yang ada kas masuk/keluar), totalIn, totalOut, net}.

**Tool terkait:** [`rpt_cash_flow`](laporan.md#rpt_cash_flow)

### rpt_dash_charts

**Ringkasan:** Deret bulanan pendapatan vs beban dari buku besar aktif untuk grafik dasbor (bawaan 6 bulan terakhir; startDate/endDate opsional; bulan pertama/terakhir dipotong ke periode). Nilai bersih per bulan, bisa negatif (mis. retur atau koreksi melebihi pendapatan).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/charts` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_charts",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array {name (label bulan), pendapatan (kredit − debit akun pendapatan), beban (debit − kre>"
}
```

**Isi hasil:** Array {name (label bulan), pendapatan (kredit − debit akun pendapatan), beban (debit − kredit akun beban)} per bulan; bisa negatif.

### rpt_dash_expense_breakdown

**Ringkasan:** Rincian beban per akun beban pada periode (bawaan bulan berjalan; startDate/endDate opsional) dari buku besar.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/expense-breakdown` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_expense_breakdown",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array {accountId, accountName, accountNumber, amount (debit − kredit periode)} setiap akun>"
}
```

**Isi hasil:** Array {accountId, accountName, accountNumber, amount (debit − kredit periode)} setiap akun beban dengan nilai bersih ≠ 0, urut terbesar; akun bersaldo kredit (amount negatif) ikut di akhir.

### rpt_dash_financial_ratios

**Ringkasan:** Rasio keuangan per akhir hari date (bawaan hari ini) dari Neraca (buku besar aktif): current ratio = aset lancar / liabilitas jangka pendek menurut kelompok laporan efektif akun (atribut COA, bukan nomor akun), debt-to-equity, debt-to-asset; ekuitas termasuk laba sampai tanggal itu. Akun tanpa kelompok lancar/tidak lancar tidak masuk aset/liabilitas lancar (jumlahnya di unclassifiedAccounts).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/financial-ratios` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal posisi (bawaan hari ini) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_financial_ratios",
  "args": {
    "date": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{asOf, currentRatio, debtToEquity, debtToAsset, currentAssets, currentLiabilities, totalAs>"
}
```

**Isi hasil:** {asOf, currentRatio, debtToEquity, debtToAsset, currentAssets, currentLiabilities, totalAssets, totalLiabilities, totalEquity, unclassifiedAccounts}; rasio 0 bila penyebut <= 0, dibulatkan 2 desimal.

### rpt_dash_maintenance

**Ringkasan:** Dasbor pemeliharaan: jadwal PM, work order terbuka, pajak/asuransi kendaraan, dan dokumen legal yang akan/ sudah jatuh tempo (overdue/today/soon/scheduled). Hanya sumber yang boleh dilihat peminta yang dimuat.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin (modul `ga_maintenance` / `view`)
- **Catatan akses:** Tanpa guard mount: izin dicek per sumber di handler — ga_maintenance, ga_vehicle, ga_documents (view). Cukup salah satu; sumber tanpa izin tidak dimuat. 403 bila ketiganya tidak ada.
- **Handler:** `GET /api/dashboard/maintenance` (src/routes/dashboardMaintenance.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_maintenance",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Ringkasan + daftar akan-datang per jenis (schedule, workOrder, vehicleTax, vehicleInsuranc>"
}
```

**Isi hasil:** Ringkasan + daftar akan-datang per jenis (schedule, workOrder, vehicleTax, vehicleInsurance, document) dengan state jatuh tempo.

**Error umum**

- 403: tidak punya izin modul pemeliharaan

### rpt_dash_monthly_profit

**Ringkasan:** Tren laba bulanan (pendapatan, beban, laba) dari buku besar aktif, sama dengan Laba Rugi per bulan; bawaan 12 bulan terakhir, startDate/endDate opsional. Bulan rugi tampil negatif; pendapatan/beban bersih juga bisa negatif.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/monthly-profit` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_monthly_profit",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array per bulan {name (label), revenue, expense, profit = revenue − expense}; bisa negatif>"
}
```

**Isi hasil:** Array per bulan {name (label), revenue, expense, profit = revenue − expense}; bisa negatif.

### rpt_dash_negative_stock

**Ringkasan:** Item dengan stok minus (level item atau per gudang) beserta mutasi terakhir sebagai konteks (siapa/kapan/kenapa) — monitor bypass stok negatif. Tanpa parameter.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Catatan akses:** Cukup izin modul reports ATAU inventory (view). Lewat AIRA butuh izin lihat modul reports: tool ini dikelompokkan sebagai laporan. Untuk stok per item pakai inv_items_list.
- **Handler:** `GET /api/dashboard/negative-stock` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_negative_stock",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array maks. 50 {id, code, name, unit, currentStock, negativeWarehouses[{warehouseCode, war>"
}
```

**Isi hasil:** Array maks. 50 {id, code, name, unit, currentStock, negativeWarehouses[{warehouseCode, warehouseName, currentStock}], lastMovementAt}.

**Tool terkait:** [`rpt_dash_stock_alerts`](#rpt_dash_stock_alerts)

### rpt_dash_overdue

**Ringkasan:** Invoice Penjualan dan pembelian yang sudah lewat jatuh tempo dan masih bersisa sekarang (sisa tersimpan; umur = hari kalender menurut tanggal WIB sejak jatuh tempo, atau sejak tanggal Invoice bila tanpa jatuh tempo; Invoice tanpa jatuh tempo terlambat sejak hari sesudah tanggalnya); gabungan maks. 10 teratas urut paling terlambat. Tanpa parameter.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/overdue` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_overdue",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array {type: sales|purchase, invoiceNumber, partyName, amount (sisa), dueDate (YYYY-MM-DD >"
}
```

**Isi hasil:** Array {type: sales|purchase, invoiceNumber, partyName, amount (sisa), dueDate (YYYY-MM-DD hari mulai umur: jatuh tempo, atau tanggal Invoice), daysOverdue (hari kalender)}.

**Tool terkait:** [`get_receivable_schedule`](laporan.md#get_receivable_schedule), [`get_payable_schedule`](laporan.md#get_payable_schedule)

### rpt_dash_pending_do

**Ringkasan:** Surat Jalan penjualan yang masih punya sisa belum ditagih, maks. 50, supaya tidak terlupa ditagihkan. Tanpa parameter. Daftar lengkap dengan nilainya: do_unbilled.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/pending-do` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_pending_do",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array {id, doNumber, date, customer, itemCount, totalQty, unit, ageDays}: itemCount, total>"
}
```

**Isi hasil:** Array {id, doNumber, date, customer, itemCount, totalQty, unit, ageDays}: itemCount, totalQty dan unit tentang sisa yang belum ditagih; ageDays dalam hari kerja (WIB).

### rpt_dash_stock_alerts

**Ringkasan:** Item aktif yang stoknya sudah di bawah/sama dengan stok minimum (minimumStock>0), terendah dahulu, maks. 20. Tanpa parameter.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Catatan akses:** Cukup izin modul reports ATAU inventory (view) — dipakai kartu stok semua peran gudang. Lewat AIRA butuh izin lihat modul reports: tool ini dikelompokkan sebagai laporan. Untuk stok per item pakai inv_items_list.
- **Handler:** `GET /api/dashboard/stock-alerts` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_stock_alerts",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array {id, code, name, unit, category, currentStock, minimumStock}.>"
}
```

**Isi hasil:** Array {id, code, name, unit, category, currentStock, minimumStock}.

**Tool terkait:** [`rpt_dash_negative_stock`](#rpt_dash_negative_stock)

### rpt_dash_top_customers

**Ringkasan:** 5 Customer teratas per periode (bawaan bulan berjalan; startDate/endDate opsional) berdasarkan DPP: jumlah baris Invoice − potongan + biaya lain, tanpa PPN dan PPh, dari Invoice bertanggal di periode (bukan Draft/Cancelled), dikurangi DPP retur penjualan bertanggal di periode. Invoice lama dengan PPN di header (sebelum PPN per baris) dihitung sebesar pendapatan yang dibukukannya (termasuk PPN yang masuk pendapatan), sama dengan nilai returnya.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/top-customers` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_top_customers",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array maks. 5 {rank, partyId, partyName, total (DPP Invoice − DPP retur), documents (DPP I>"
}
```

**Isi hasil:** Array maks. 5 {rank, partyId, partyName, total (DPP Invoice − DPP retur), documents (DPP Invoice), returns (DPP retur)}.

### rpt_dash_top_vendors

**Ringkasan:** 5 Supplier teratas per periode (bawaan bulan berjalan; startDate/endDate opsional) berdasarkan nilai Invoice pembelian bertanggal di periode (grand total pada akhir periode: revisi harga bertanggal sesudahnya tidak ikut; termasuk PPN, sesudah PPh), ditambah selisih revisi harga bertanggal di periode atas Invoice dari periode sebelumnya (tanggal jurnal revisi), dikurangi nilai hutang retur pembelian atas Invoice yang bertanggal di periode.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/top-vendors` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_top_vendors",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array maks. 5 {rank, partyId, partyName, total (Invoice − retur), documents (total Invoice>"
}
```

**Isi hasil:** Array maks. 5 {rank, partyId, partyName, total (Invoice − retur), documents (total Invoice + revisi di periode), returns (nilai retur)}.

### rpt_dash_upcoming_due

**Ringkasan:** Invoice Penjualan/pembelian yang BELUM jatuh tempo namun jatuh tempo dalam 14 hari ke depan dan masih bersisa sekarang (sisa tersimpan, termasuk Invoice bertanggal sesudah hari ini; umur = hari kalender menurut tanggal WIB sejak jatuh tempo, atau sejak tanggal Invoice bila tanpa jatuh tempo; Invoice tanpa jatuh tempo bertanggal hari ini ikut dengan daysLeft 0); gabungan maks. 8 teratas urut paling dekat. Pelengkap rpt_dash_overdue.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/upcoming-due` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dash_upcoming_due",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array {type: sales|purchase, invoiceNumber, partyName, amount (sisa), dueDate (YYYY-MM-DD >"
}
```

**Isi hasil:** Array {type: sales|purchase, invoiceNumber, partyName, amount (sisa), dueDate (YYYY-MM-DD hari mulai umur), daysLeft}.

**Tool terkait:** [`rpt_dash_overdue`](#rpt_dash_overdue)

### rpt_dashboard

**Ringkasan:** Metrik ringkas dasbor dari buku besar aktif (bukan saldo akun tersimpan): saldo kas (akun peran Kas), piutang usaha (peran Piutang), hutang usaha (peran Hutang Usaha saja; PPN, uang muka Customer, dan liabilitas lain tidak termasuk), uang muka Supplier (peran Uang Muka Pembelian), nilai persediaan (akun persediaan item + peran Persediaan, sama dengan cek persediaan vs buku besar) per akhir hari endDate (piutang, hutang, dan uang muka termasuk akun yang memegang peran itu sebelum dipindah, sama dengan rpt_aging), paling lambat hari ini (baris bertanggal sesudah hari ini belum menjadi saldo), dan laba bersih periode (pendapatan − beban, sama dengan Laba Rugi). Bawaan bulan berjalan; startDate/endDate opsional. Tidak ada pembulatan ke 0: saldo negatif tampil negatif.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/metrics` (src/routes/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_dashboard",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{asOf (hari saldo = endDate, paling lambat hari ini), cashBalance, accountsReceivable, acc>"
}
```

**Isi hasil:** {asOf (hari saldo = endDate, paling lambat hari ini), cashBalance, accountsReceivable, accountsPayable, vendorDeposit, inventoryValue, netProfit}; semua bisa negatif.

**Tool terkait:** [`rpt_profit_loss`](laporan.md#rpt_profit_loss), [`get_cash_position`](#get_cash_position)

### rpt_fa_dashboard

**Ringkasan:** Dasbor aset tetap aktif: KPI (total biaya perolehan, akumulasi penyusutan, nilai buku, penyusutan bulan ini dan YTD), per kategori, aset teratas, dan penyusutan jatuh tempo. Tanpa parameter.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/dashboard/fixed-assets` (src/routes/dashboard/fixedAssets.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rpt_fa_dashboard",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{summary, byCategory[], topAssets[], depreciationDue {thisMonthAmount, thisMonthEntries (s>"
}
```

**Isi hasil:** {summary, byCategory[], topAssets[], depreciationDue {thisMonthAmount, thisMonthEntries (sudah dan belum diposting), upcoming[] (belum diposting, mulai bulan ini), overdue {count, amount, entries[]} (bulan sebelumnya yang belum diposting)}}.

