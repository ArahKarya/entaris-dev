# Toolset: Laporan (`laporan`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

17 tool (read 17, write 0, critical 0)

## Tujuan

Toolset **laporan** berisi laporan keuangan dan operasional yang dihitung server dari data yang sudah tercatat (buku besar, Invoice, pembelian, produksi). Semuanya read-only: tidak ada jurnal, stok, atau dokumen yang berubah. Gunakan toolset ini untuk menjawab pertanyaan seperti "berapa laba bulan ini?", "siapa yang menunggak?", "PO mana yang belum datang?", atau "berapa modal per kg hasil giling?". Semua tool berada di bawah izin modul `reports` (view): bawaan Admin, Accountant, dan Viewer; StaffProduksi tidak punya akses laporan.

## ALUR BISNIS

### Peta pertanyaan bisnis ke tool

| Pertanyaan | Tool | Parameter kunci |
|---|---|---|
| Apakah debit = kredit? Saldo awal, mutasi, dan saldo akhir tiap akun? | `get_trial_balance` | `startDate`, `endDate` (opsional) |
| Untung/rugi periode ini? | `rpt_profit_loss` | `startDate`, `endDate` |
| Posisi aset/liabilitas/ekuitas pada tanggal X | `rpt_balance_sheet` | `date` |
| Arus kas operasi/investasi/pendanaan | `rpt_cash_flow` | `startDate`, `endDate` |
| Rincian mutasi satu akun | `rpt_ledger_detail` | `accountId` (wajib), tanggal |
| Seluruh buku besar dengan saldo awal | `rpt_ledger_book` | tanggal |
| Umur piutang atau hutang per pihak | `rpt_aging` | `type=Customer` atau `Supplier`, `asOf` |
| Daftar Invoice piutang/hutang jatuh tempo | `get_receivable_schedule`, `get_payable_schedule` | - |
| Margin kotor per item/SKU | `rpt_hpp`, `rpt_profitability_sku` | tanggal |
| Modal produksi per kg, yield | `rpt_production_cost_summary` | tanggal, `warehouseId` |
| Aktivitas satu hari (penjualan, pembelian, produksi, kas, stok) | `rpt_daily` | `date` |
| PO yang belum lengkap diterima | `rpt_po_outstanding` | `partyId`, `warehouseId`, `overdue` |
| Kinerja Supplier | `rpt_supplier_performance` | `partyId`, tanggal |

Ringkasan angka cepat (kas, piutang, hutang, rasio) ada di toolset **dasbor**; laporan di sini lebih rinci dan memakai periode eksplisit.

### Aturan periode dan tanggal

- Format tanggal `YYYY-MM-DD`, dibaca sebagai hari bisnis WIB: `startDate` dari 00:00 WIB, `endDate` dan `date` inklusif sampai akhir hari itu (sebelum 00:00 WIB hari berikutnya). Jurnal bertanggal 1 Feb pukul 02:00 WIB masuk Februari.
- Tanggal tidak valid menghasilkan HTTP 400 ("Parameter startDate tidak valid").
- Perilaku bawaan berbeda per laporan, jadi sebutkan periode secara eksplisit:
  - `get_trial_balance`, `rpt_profit_loss`, `rpt_ledger_book`: tanpa periode = SEMUA transaksi sejak awal (kumulatif).
  - `rpt_ledger_detail`, `rpt_ledger_book`: saldo berjalan dimulai dari saldo awal (posisi sebelum `startDate`); tanpa `startDate` saldo awal 0.
  - `get_trial_balance`: saldo awal = posisi sebelum `startDate`, saldo akhir = posisi per `endDate`; tanpa `startDate` saldo awal 0. Total dan `balanced` dari server mencakup semua akun; jangan menjumlah ulang dari sebagian baris.
  - `rpt_cash_flow`, `rpt_hpp`, `rpt_profitability_sku`: bawaan awal tahun berjalan sampai hari ini.
  - `rpt_production_cost_summary`: bawaan awal bulan berjalan sampai hari ini.
  - `rpt_balance_sheet`: bawaan hari ini.
  - `rpt_aging`: posisi akhir tanggal `asOf`, bawaan hari ini. Jadwal piutang/hutang: selalu per hari ini (tidak ada parameter tanggal).
- Zona waktu: tanggal diparse oleh server; laporan PO memakai hari bisnis lokal (WIB).

### Aturan data (dari mana angka berasal)

- **Laporan berbasis buku besar** (trial balance, laba rugi, neraca, arus kas, ledger): hanya `AccountingLedgerEntry` dengan `isCancelled = false`. Dokumen yang dibatalkan (void/reverse) tidak ikut. Dokumen berstatus Draft tidak punya entri buku besar sehingga tidak muncul.
- **Konvensi tanda**: saldo ditampilkan pada sisi normal akun. Aset dan beban = debit dikurangi kredit; liabilitas, ekuitas, dan pendapatan = kredit dikurangi debit. Laba bersih = total pendapatan dikurangi total beban.
- **Laba rugi** hanya memuat akun rootType REVENUE dan EXPENSE, berjenjang (grup + anak); akun saldo nol disembunyikan, grup tetap tampil. Beban pokok penjualan (akun 5) dan Selisih Harga Pembelian (5.11) masuk sebagai beban.
- **Neraca** mengganti dua akun ekuitas (peran Laba Tahun Berjalan dan Laba Ditahan di Akun Sistem) dengan baris hitungan. "Laba Tahun Berjalan" = pendapatan dikurangi beban sejak awal tahun buku yang memuat tanggal posisi (`meta.currentProfitFrom`; tanpa tahun buku: 1 Januari), tanpa jurnal tutup buku. "Laba Ditahan" = saldo akunnya, posting lain ke akun Laba Tahun Berjalan, dan laba tahun lalu yang belum ditutup, masing-masing baris anak. Total ekuitas sudah termasuk keduanya; jangan menambah laba lagi. `groups` membagi aset dan liabilitas menjadi lancar / tidak lancar (jangka pendek / panjang) menurut kelompok laporan akun; yang belum punya kelompok tercantum di `meta.unclassified`.
- **Arus kas** dibangun dari mutasi akun yang dipetakan Kas & Bank (peran CASH) di Akun Sistem, dicocokkan per id (bukan awalan nomor 1.1.x); mutasi dikelompokkan menurut kategori arus kas efektif akun lawan (atribut COA, warisan induk), bukan nomor akun; akun tanpa kategori masuk operasi dan tercantum di `meta.review`. Jurnal yang memuat akun aset tetap (peran Aset Tetap atau Akumulasi Penyusutan, atau akun di daftar Aset Tetap) seluruhnya investasi, termasuk laba/rugi pelepasan. Jurnal saldo awal masuk `openingCash`, bukan arus; transfer antarkas tidak tampil. `closingCash` = kas di Neraca, `difference` seharusnya 0.
- **Aging**: sisa tagihan per pihak direkonstruksi per akhir `asOf` dari dokumen bertanggal (Invoice yang sekarang tidak Draft/Cancelled, dikurangi pembayaran, uang muka, retur, dan penyesuaian sampai tanggal itu) plus saldo awal pihak. Umur = hari kalender WIB dari jatuh tempo (tanpa jatuh tempo: tanggal Invoice) sampai `asOf`. Bucket: `current` (belum jatuh tempo), `d1to30`, `d31to60`, `d61to90`, `over90`. Per pihak, bucket + `adjustments` (jurnal manual ber-pihak) + `difference` = saldo buku besar; `difference` ≠ 0 perlu diperiksa. `legacy[]` = bentuk lama (hanya jumlah berumur).
- **Jadwal piutang/hutang**: Invoice dengan `outstanding > 0` dan status bukan Draft/Cancelled. Status: `overdue` (lewat jatuh tempo), `due_soon` (jatuh tempo <= 7 hari), `on_track`. Invoice tanpa jatuh tempo dihitung dari tanggal fakturnya, jadi `overdue` sejak sehari sesudahnya (`dueDate` = null).
- **HPP (`rpt_hpp`) dan profitabilitas SKU**: dari nilai yang DIPOSTING. Pendapatan per tanggal Invoice penjualan (status bukan Draft/Cancelled); HPP = nilai barang keluar Surat Jalan di tanggal Surat Jalannya, ditagih atau belum; Invoice lama tanpa Surat Jalan (juga bila Surat Jalan dibuat belakangan dari Invoice) = mutasi keluar milik Invoice, masing-masing sekali. Pendapatan = DPP neto baris sesudah potongan/biaya lain header, tanpa PPN/PPh; Invoice lama dengan PPN header yang dijurnal sebagai pendapatan hanya dihitung DPP-nya dan tercantum di `meta.headerTaxInRevenue`. Retur penjualan aktif mengurangi pendapatan (DPP neto) dan HPP (nilai barang masuk) di periode tanggal retur. Tidak dihitung ulang dengan rata-rata sekarang, jadi laporan bulan lama tidak bergeser. `glCheck` membandingkan HPP laporan dengan mutasi akun peran HPP periode yang sama (termasuk jurnal HPP penjualan di akun yang memegang peran itu sebelum dipindah) per asal (`DeliveryOrder`, `SalesInvoice`, `SalesReturn`, `InventoryTrueUp` koreksi nilai saat batal/ubah dokumen, `ProductionRun`, tipe mutasi stok lain, `Other` = jurnal manual dll.); `difference` = HPP yang bukan dari penjualan, `salesDifference` ≠ 0 berarti posting penjualan/retur perlu diperiksa (data lama tanpa jurnal HPP juga muncul di sini). `rpt_profitability_sku`: `loadedCogs`/`postedCogs` = HPP diposting; `materialCogs` = qty neto x rata-rata biaya SAAT INI, hanya pembanding; `coveragePct` = porsi baris Invoice yang mutasi keluarnya ditemukan.
- **Modal produksi (`rpt_production_cost_summary`)**: per production run tidak batal, dari nilai yang DIPOSTING (mutasi stok run, tidak dihitung ulang dengan rata-rata sekarang). Kg lewat satuan massa (kg, ton, kuintal); input bersatuan lain (karung, pcs) = kemasan (`packagingRp`, `packagingPerKg`), tidak masuk kg bahan. `rawMaterialPerKg` = nilai bahan keluar (`materialRp`, tanpa kemasan) dibagi kg output utama; `glPerKg` = nilai output utama yang diposting (bahan + kemasan − NRV produk samping + biaya konversi) dibagi kg; `yieldPct` = kg output utama / kg bahan; `conversionCostRp` = kredit konversi di jurnal aktif run (akun peran PRODUCTION_CONVERSION sekarang atau baris kredit konversi yang diposting, jadi tidak berubah sesudah peran dipindah; bukan baris biaya run). `inputRp` = bahan + kemasan. Run tanpa output utama tampil di baris `withoutMainOutput` dan masuk jumlah total. Yield dan angka per kg (`rawMaterialPerKg`, `packagingPerKg`, `glPerKg`) di baris, grup, dan total hanya dari run berbasis kg (bahan dan semua output utama dalam kg/ton/kuintal); run tanpa output utama atau dengan output utama pcs/karung (`nonMassMainOutput`, jumlahnya di `meta.runsWithNonMassMainOutput`) tetap masuk jumlah Rp dan kg, tidak ke yield dan per kg; `null` bila tidak ada run berbasis kg. `inputPerKg` = nilai bahan / kg bahan semua run. Detail run (`prod_run_get`) `glSummary` memakai angka yang sama. Informasi saja.
- **Keuangan di laporan harian (`rpt_daily`)**: semua angka per **akhir tanggal laporan** dari jurnal aktif, jadi laporan 5 Maret yang dibuka 20 Maret tetap menunjukkan keadaan 5 Maret (saldo kas = Neraca 5 Maret). Pendapatan (`sales.summary.totalRevenue`) = DPP tanpa PPN/PPh, dikurangi DPP retur hari itu (retur Invoice lama ber-PPN header tanpa porsi PPN-nya, sama dengan `rpt_hpp`); bisa negatif bila retur melebihi penjualan. Sisa per Invoice (`outstanding`) dan piutang/hutang baru = sisa per akhir tanggal laporan. Kas masuk/keluar = gerak akun kas hari itu tanpa jurnal saldo awal dan tanpa transfer antarkas; `otherIn`/`otherOut` = gerak kas di luar daftar Pembayaran. Piutang/hutang per pihak dari rekonstruksi aging (`unaged` = penyesuaian + selisih buku besar). Uang muka Supplier dan Customer = saldo per pihak per tanggal (bukan per dokumen).
- **Produksi di laporan harian (`rpt_daily` → `production`)**: run tidak batal pada tanggal itu. `outputs` = hasil utama lalu produk samping (`isByProduct: true`). Kg lewat satuan massa (kg, ton, kuintal); karung/pcs tidak masuk kg. `summary.totalOutputKg` = kg hasil utama saja, produk samping di `totalByProductKg`. `avgYield` = total kg hasil utama / total kg input dari run berbasis kg (`runsWithYield`), tertimbang kg, bukan rata-rata per run; run tanpa yield tidak dihitung 0%; `null` bila tidak ada run berbasis kg.
- **PO outstanding**: PO status Submitted yang belum ditutup; `remaining = ordered - received`, nilai sisa memakai harga estimasi PO setelah diskon. `overdue=1` hanya PO yang melewati tanggal kirim yang diharapkan. Maksimum 2000 PO.
- **Kinerja Supplier**: ketepatan = STT terakhir (atau pertama) pada/sebelum tanggal kirim yang diharapkan; fill rate = jumlah diterima (dibatasi qty pesanan) dibagi jumlah dipesan; selisih harga = nilai Invoice Pembelian dibanding nilai PO pada qty Invoice. Metrik `null` bila tidak ada data untuk dihitung.
- Pembulatan: angka dalam Rupiah dikirim sebagai number (bukan string); persentase dibulatkan 1-2 desimal sesuai laporan.

### Jebakan umum

- `rpt_aging` namanya "receivable" tetapi `type=Supplier` menghasilkan umur HUTANG. Tanpa `type` hasilnya piutang.
- `rpt_ledger_detail` dan `rpt_ledger_book` berhalaman. Jangan menyimpulkan saldo dari baris halaman pertama saja: `openingBalance`, `totalDebit`, `totalCredit`, dan `closingBalance` sudah mencakup SELURUH periode. Bila `truncated=true`, baris berikutnya diambil dengan `cursor=nextCursor` (detail) atau akun berikutnya dengan `accountCursor=nextAccountCursor` (buku besar).
- `rpt_ledger_book` memuat akun grup dan akun nonaktif yang punya saldo (`isGroup`/`isActive`); posting ke akun grup adalah data lama dan tetap dihitung.
- Laba rugi tanpa periode adalah laba kumulatif sejak awal, bukan tahun berjalan. Tutup buku tahunan memindahkan ke Laba Ditahan (3.2); bandingkan dengan neraca bila perlu.
- `rpt_hpp` direkonsiliasi dengan akun HPP lewat `glCheck`, bukan dengan menjumlah ulang qty x rata-rata. `materialCogs` di `rpt_profitability_sku` memang bergeser ketika rata-rata berubah; jangan dipakai untuk rekonsiliasi.
- `rpt_dash_*` (toolset dasbor) dan laporan di sini bisa berbeda untuk metrik "sama" karena cakupan atau aturan pengelompokannya berbeda. `rpt_dash_cash_flow` dan `rpt_cash_flow` sama-sama dari jurnal kas: `net` dasbor = `netChange` laporan untuk periode yang sama.
- Laporan tidak memfilter per gudang/perusahaan kecuali ada parameter eksplisit (`warehouseId` pada produksi dan PO).
- `POST /api/reports/export` sengaja tidak menjadi tool (menghasilkan berkas .xlsx); gunakan data JSON dari tool laporan.

### Peta istilah

| Istilah Indonesia | Istilah kode/sistem |
|---|---|
| Neraca saldo | trial balance |
| Laba rugi | profit & loss (`profit-loss`) |
| Neraca | balance sheet |
| Arus kas | cash flow |
| Buku besar | ledger (`AccountingLedgerEntry`) |
| Umur piutang/hutang | aging (AR/AP) |
| HPP / Harga Pokok Penjualan | COGS (akun 5), `average_cost` = HPP rata-rata |
| Yield | `yieldPct` (kg output utama / kg bahan) |
| Modal per kg | `rawMaterialPerKg` / `glPerKg` |
| STT | Goods Receipt (penerimaan barang) |
| PO outstanding | PO Submitted belum terima penuh |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`get_payable_schedule`](#get_payable_schedule) | read | - | `GET /api/reports/payable-schedule` |
| [`get_receivable_schedule`](#get_receivable_schedule) | read | - | `GET /api/reports/receivable-schedule` |
| [`get_trial_balance`](#get_trial_balance) | read | - | `GET /api/reports/trial-balance` |
| [`rpt_aging`](#rpt_aging) | read | - | `GET /api/reports/aging` |
| [`rpt_balance_sheet`](#rpt_balance_sheet) | read | - | `GET /api/reports/balance-sheet` |
| [`rpt_cash_flow`](#rpt_cash_flow) | read | - | `GET /api/reports/cash-flow` |
| [`rpt_daily`](#rpt_daily) | read | - | `GET /api/reports/daily` |
| [`rpt_hpp`](#rpt_hpp) | read | - | `GET /api/reports/hpp` |
| [`rpt_inventory_vs_ledger`](#rpt_inventory_vs_ledger) | read | - | `GET /api/reports/inventory-vs-ledger` |
| [`rpt_ledger_book`](#rpt_ledger_book) | read | - | `GET /api/reports/ledger-book` |
| [`rpt_ledger_detail`](#rpt_ledger_detail) | read | - | `GET /api/reports/ledger-detail` |
| [`rpt_po_outstanding`](#rpt_po_outstanding) | read | - | `GET /api/reports/po-outstanding` |
| [`rpt_production_cost_summary`](#rpt_production_cost_summary) | read | - | `GET /api/reports/production-cost-summary` |
| [`rpt_profit_loss`](#rpt_profit_loss) | read | - | `GET /api/reports/profit-loss` |
| [`rpt_profitability_sku`](#rpt_profitability_sku) | read | - | `GET /api/reports/profitability-per-sku` |
| [`rpt_supplier_performance`](#rpt_supplier_performance) | read | - | `GET /api/reports/supplier-performance` |
| [`rpt_unbilled_deliveries`](#rpt_unbilled_deliveries) | read | - | `GET /api/reports/unbilled-deliveries` |

## Rincian tool

### get_payable_schedule

**Ringkasan:** Jadwal jatuh tempo hutang: semua Invoice Pembelian bersisa per hari ini (bukan Draft/Cancelled, sisa tersimpan sekarang: termasuk Invoice bertanggal sesudah hari ini, dan pembayaran bertanggal sesudah hari ini sudah mengurangi sisa) urut hari mulai umur; daysUntilDue = hari kalender menurut tanggal WIB sampai jatuh tempo, atau sampai tanggal Invoice bila tanpa jatuh tempo (jadi Invoice tanpa jatuh tempo langsung terlambat sejak hari sesudah tanggalnya). Status overdue/due_soon (<=7 hari)/on_track. Tanpa parameter = semua Invoice sekaligus; bila yang dicari satu Supplier, satu status, atau rentang jatuh tempo, pakai penyaringnya. summary dihitung dari semua Invoice yang cocok, bukan hanya halaman yang dikirim.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/payable-schedule` (src/routes/reports/operational.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `search` | query | `string` | tidak | Sebagian nomor Invoice atau nama Supplier. |
| `partyId` | query | `uuid` | tidak | Id Supplier. |
| `status` | query | enum: `overdue`, `due_soon`, `on_track` | tidak | overdue, due_soon (<=7 hari), atau on_track. |
| `startDate` | query | `date` | tidak | Jatuh tempo mulai tanggal ini (YYYY-MM-DD); Invoice tanpa jatuh tempo memakai tanggalnya sendiri. |
| `endDate` | query | `date` | tidak | Jatuh tempo sampai tanggal ini (YYYY-MM-DD). |
| `sort` | query | `string` | tidak | dueDate (bawaan), invoiceNumber, party, date, atau outstanding; awali "-" untuk menurun. |
| `page` | query | `number` | tidak | Halaman, mulai 1. Tanpa page dan limit = semua. |
| `limit` | query | `number` | tidak | Jumlah per halaman (maks. 500, bawaan 25 bila page diisi). |

**Contoh pemanggilan**

```json
{
  "tool": "get_payable_schedule",
  "args": {
    "search": "<search>",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{invoices[] {id, invoiceNumber, supplierName, supplierId, date, dueDate (null bila tanpa j>"
}
```

**Isi hasil:** {invoices[] {id, invoiceNumber, supplierName, supplierId, date, dueDate (null bila tanpa jatuh tempo), grandTotal, outstanding, daysUntilDue, status}, summary {totalOutstanding, overdueAmount, dueSoonAmount, totalInvoices}, total/page/limit hanya bila page atau limit diisi}.

**Tool terkait:** [`rpt_aging`](#rpt_aging), [`rpt_dash_upcoming_due`](dashboard.md#rpt_dash_upcoming_due)

### get_receivable_schedule

**Ringkasan:** Jadwal jatuh tempo piutang: semua Invoice Penjualan bersisa per hari ini (bukan Draft/Cancelled, sisa tersimpan sekarang: termasuk Invoice bertanggal sesudah hari ini, dan pembayaran bertanggal sesudah hari ini sudah mengurangi sisa) urut hari mulai umur; daysUntilDue = hari kalender menurut tanggal WIB sampai jatuh tempo, atau sampai tanggal Invoice bila tanpa jatuh tempo (jadi Invoice tanpa jatuh tempo langsung terlambat sejak hari sesudah tanggalnya). Status overdue/due_soon (<=7 hari)/on_track. Tanpa parameter = semua Invoice sekaligus; bila yang dicari satu Customer, satu status, atau rentang jatuh tempo, pakai penyaringnya. summary dihitung dari semua Invoice yang cocok, bukan hanya halaman yang dikirim.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/receivable-schedule` (src/routes/reports/operational.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `search` | query | `string` | tidak | Sebagian nomor Invoice atau nama Customer. |
| `partyId` | query | `uuid` | tidak | Id Customer. |
| `status` | query | enum: `overdue`, `due_soon`, `on_track` | tidak | overdue, due_soon (<=7 hari), atau on_track. |
| `startDate` | query | `date` | tidak | Jatuh tempo mulai tanggal ini (YYYY-MM-DD); Invoice tanpa jatuh tempo memakai tanggalnya sendiri. |
| `endDate` | query | `date` | tidak | Jatuh tempo sampai tanggal ini (YYYY-MM-DD). |
| `sort` | query | `string` | tidak | dueDate (bawaan), invoiceNumber, party, date, atau outstanding; awali "-" untuk menurun. |
| `page` | query | `number` | tidak | Halaman, mulai 1. Tanpa page dan limit = semua. |
| `limit` | query | `number` | tidak | Jumlah per halaman (maks. 500, bawaan 25 bila page diisi). |

**Contoh pemanggilan**

```json
{
  "tool": "get_receivable_schedule",
  "args": {
    "search": "<search>",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{invoices[] {id, invoiceNumber, customerName, customerId, date, dueDate (null bila tanpa j>"
}
```

**Isi hasil:** {invoices[] {id, invoiceNumber, customerName, customerId, date, dueDate (null bila tanpa jatuh tempo), grandTotal, outstanding, daysUntilDue, status}, summary {totalOutstanding, overdueAmount, dueSoonAmount, totalInvoices}, total/page/limit hanya bila page atau limit diisi}.

**Tool terkait:** [`rpt_aging`](#rpt_aging), [`rpt_dash_overdue`](dashboard.md#rpt_dash_overdue)

### get_trial_balance

**Ringkasan:** Neraca saldo (trial balance) per akun dari buku besar (hanya baris tidak dibatalkan): saldo awal (sebelum startDate), mutasi debit/kredit periode, dan saldo akhir (per endDate), termasuk akun grup dan akun nonaktif yang punya posting (ditandai isGroup/isActive). Total kolom dan status seimbang dihitung server dari SEMUA akun. Filter periode opsional startDate/endDate. Tanpa startDate saldo awal = 0 dan mutasi mencakup semua transaksi sejak awal sampai endDate.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/trial-balance` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "get_trial_balance",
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
  "data": "<Objek {rows, totals, balanced}. rows = akun {id, name, accountNumber, accountType, rootTyp>"
}
```

**Isi hasil:** Objek {rows, totals, balanced}. rows = akun {id, name, accountNumber, accountType, rootType, isGroup, isActive, openingDebit, openingCredit, openingBalance, debit, credit, balance, closingDebit, closingCredit, closingBalance}, urut nomor akun; akun yang semua kolomnya 0 tidak ditampilkan. debit/credit = mutasi periode, balance = mutasi periode pada sisi normal akun (arti lama). opening*/closing* = posisi bersih sebelum startDate / per endDate, di kolom debit atau kredit (salah satu 0); openingBalance/closingBalance = posisi itu pada sisi normal akun. totals = {openingDebit, openingCredit, debit, credit, closingDebit, closingCredit} dari semua baris; balanced = ketiga pasangan sama.

**Prasyarat**

- Jurnal sudah diposting ke buku besar

**Error umum**

- 400: startDate/endDate tidak valid, atau startDate sesudah endDate (code REPORT_RANGE_INVALID)

**Tool terkait:** [`rpt_profit_loss`](#rpt_profit_loss), [`rpt_balance_sheet`](#rpt_balance_sheet), [`rpt_ledger_detail`](#rpt_ledger_detail)

### rpt_aging

**Ringkasan:** Umur piutang (type=Customer, bawaan) atau umur hutang (type=Supplier) per pihak (per partyId, bukan per nama) pada akhir tanggal asOf (bawaan hari ini), direkonstruksi dari dokumen bertanggal (Invoice bukan Draft/Cancelled sekarang dikurangi pembayaran, uang muka, retur, tutup sisa, dan revisi harga sampai tanggal itu) plus saldo awal pihak, lalu diikat ke buku besar akun Piutang/Hutang: baris per pihak = ember umur + penyesuaian manual (jurnal manual/impor/berulang ber-pihak) + selisih terhadap buku besar, sehingga total = GL. Ember: current (belum JT), 1-30, 31-60, 61-90, >90 hari; umur = hari kalender menurut tanggal WIB sejak jatuh tempo, atau sejak tanggal Invoice bila tanpa jatuh tempo. Baris partyId null = baris buku besar Piutang/Hutang tanpa pihak.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/aging` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `type` | query | enum: `Customer`, `Supplier` | tidak | Jenis pihak: Customer = piutang, Supplier = hutang (bawaan Customer) |
| `asOf` | query | `date` | tidak | Posisi akhir hari (bawaan hari ini) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_aging",
  "args": {
    "type": "Customer",
    "asOf": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{type, asOf, parties[] {partyId|null, name, current, d1to30, d31to60, d61to90, over90, ope>"
}
```

**Isi hasil:** {type, asOf, parties[] {partyId|null, name, current, d1to30, d31to60, d61to90, over90, opening (bagian saldo awal di ember), adjustments, difference, total (= GL pihak)}, buckets {current, d1to30, d31to60, d61to90, over90}, documents, opening, adjustments, difference, glTotal (= total), total, legacy[] {name, current, 1, 31, 61, 91, total} (bentuk lama: hanya jumlah berumur, akan dihapus)}.

**Error umum**

- 400: asOf tidak valid

**Tool terkait:** [`get_receivable_schedule`](#get_receivable_schedule), [`get_payable_schedule`](#get_payable_schedule), [`rpt_dash_aging_summary`](dashboard.md#rpt_dash_aging_summary)

### rpt_balance_sheet

**Ringkasan:** Neraca (balance sheet) per tanggal: aset, liabilitas, ekuitas berjenjang. Di dalam grup ekuitas, baris "Laba Tahun Berjalan" (id current-profit) = laba rugi sejak awal tahun buku yang memuat tanggal itu (tanpa jurnal tutup buku; tanggal tanpa tahun buku dihitung sejak 1 Januari), dan baris "Laba Ditahan" (id retained-earnings) = laba tahun-tahun sebelumnya dengan rincian (saldo akun Laba Ditahan, posting lain ke akun Laba Tahun Berjalan selain jurnal tutup buku, laba tahun lalu yang belum dipindahkan jurnal tutup buku). Saldo grup = jumlah baris di bawahnya. Pada tanggal akhir tahun buku yang sudah ditutup, Laba Tahun Berjalan tetap laba setahun penuh dan jurnal tutup buku tahun itu tidak ikut dalam rincian (penyajian sebelum penutupan). Saldo dihitung dari buku besar aktif (bukan saldo akun tersimpan). groups[] membagi aset menjadi Aset Lancar / Aset Tidak Lancar dan liabilitas menjadi Liabilitas Jangka Pendek / Jangka Panjang menurut kelompok laporan efektif akun (atribut COA, diwarisi dari induk), bukan nomor akun; akun tanpa kelompok, atau akun yang induknya berjenis lain (rootTypeMismatch), masuk grup Belum Diklasifikasi dan didaftar di meta.unclassified dengan reason: noGroup = atur kelompoknya di Daftar Akun, rootTypeMismatch = pindahkan akun ke induk berjenis sama. Jumlah total grup satu sisi = totalAssets / totalLiabilities. Field lama assets/liabilities/equity tetap ada (pohon akun tanpa pembagian lancar). Parameter date (bawaan hari ini) = tanggal posisi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/balance-sheet` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal posisi neraca (bawaan hari ini) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_balance_sheet",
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
  "data": "<{assets[], liabilities[], equity[] (node {id, name, accountNumber, balance, children[], ki>"
}
```

**Isi hasil:** {assets[], liabilities[], equity[] (node {id, name, accountNumber, balance, children[], kind: account|currentProfit|retainedEarnings|detail, detail, accountId, rootTypeMismatch}), totalAssets, totalLiabilities, totalEquity, groups[] {key (CURRENT_ASSET|NON_CURRENT_ASSET|UNCLASSIFIED_ASSET|CURRENT_LIABILITY|NON_CURRENT_LIABILITY|UNCLASSIFIED_LIABILITY), section ASSET|LIABILITY, label, accounts[] (node yang sama), total} (grup Belum Diklasifikasi hanya bila ada barisnya), meta {asOf, currentProfitFrom, fiscalYear {id,name,isClosed} | null, equityMappingMissing[], unclassified[] {id, accountNumber, name, rootType, balance, reason noGroup|rootTypeMismatch}}}. Baris kind 'detail' detail 'groupDirect' (posting langsung ke akun grup) punya id '<accountId>:direct': untuk rincian buku besar pakai accountId, bukan id.

**Error umum**

- 400: date tidak valid

**Tool terkait:** [`get_trial_balance`](#get_trial_balance), [`rpt_profit_loss`](#rpt_profit_loss)

### rpt_cash_flow

**Ringkasan:** Laporan arus kas metode langsung dari buku besar (jurnal aktif yang menyentuh akun kas/bank = akun yang dipetakan ke peran CASH di Akun Sistem, per id), dikelompokkan operasi/investasi/pendanaan menurut kategori arus kas akun lawan (atribut COA, E2-R22), dengan saldo kas awal dan akhir. Jurnal saldo awal (sumber OPENING) bukan arus: kasnya masuk saldo kas awal. Transfer antarkas dan jurnal tutup buku tidak tampil. Seluruh kas jurnal yang memuat akun aset tetap (akun peran Aset Tetap atau Akumulasi Penyusutan di Akun Sistem, atau akun yang dipakai di daftar Aset Tetap) masuk investasi, termasuk laba/rugi pelepasan; akun investasi lain (mis. Piutang Owner, Uang Jaminan) hanya barisnya sendiri. Filter startDate/endDate; bawaan awal tahun berjalan s.d. hari ini.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/cash-flow` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_cash_flow",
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
  "data": "<{startDate, endDate, operating, investing, financing, netChange, openingCash, openingBalan>"
}
```

**Isi hasil:** {startDate, endDate, operating, investing, financing, netChange, openingCash, openingBalanceEntries, closingCash, difference, details:{operating[],investing[],financing[]} (tiap baris {accountId, accountNumber, name, amount} = jumlah per akun lawan, satu baris per akun per bagian; satu akun bisa tampil di investing dan operating bila sebagian kasnya dari jurnal aset tetap; positif = kas masuk; pelepasan aset tetap terdaftar digabung jadi satu baris investing {accountId:null, kind:'assetSale', name:'Penjualan aset tetap'} = kas yang diterima), meta:{cashAccountIds, review[]}} dalam Rupiah. openingCash = saldo kas akhir hari sebelum startDate + kas jurnal OPENING di periode (openingBalanceEntries); closingCash = saldo kas akhir endDate = kas Neraca; difference = openingCash + netChange - closingCash, seharusnya 0 (jurnal tutup buku yang menyentuh kas bukan arus, kasnya hanya terlihat di difference). meta.review = akun lawan tanpa kategori arus kas yang dapat dipakai (kosong, NON_CASH, atau CASH tetapi tidak dipetakan sebagai kas), dimasukkan ke operasi.

**Error umum**

- 400: startDate/endDate tidak valid
- 400 REPORT_RANGE_INVALID: startDate sesudah endDate

**Tool terkait:** [`rpt_dash_cash_flow`](dashboard.md#rpt_dash_cash_flow), [`get_cash_position`](dashboard.md#get_cash_position)

### rpt_daily

**Ringkasan:** Laporan operasional harian: Invoice Penjualan & pembelian, produksi, pembayaran, jurnal manual, saldo kas, piutang/hutang dan uang muka per akhir tanggal laporan (dari jurnal, bukan saldo hari ini). Parameter date (bawaan hari ini).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/daily` (src/routes/reports/operational.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal laporan (bawaan hari ini) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_daily",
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
  "data": "<{date, sales, purchases, production, finance, receivables, payables, vendorDeposits, custo>"
}
```

**Isi hasil:** {date, sales, purchases, production, finance, receivables, payables, vendorDeposits, customerDeposits, stock} — stock = snapshot nilai persediaan per gudang pada akhir tanggal tsb. production: runs[] (inputs, outputs = hasil utama lalu produk samping isByProduct=true, yieldPct tersimpan, inputKg/outputKg/byProductKg) + summary {totalRuns, totalInputKg, totalOutputKg (hasil utama saja), totalByProductKg, avgYield, runsWithYield}; semua kg lewat satuan massa (kg/ton/kuintal, karung/pcs tidak dihitung); avgYield = total kg hasil utama / total kg input dari produksi berbasis kg (tertimbang, bukan rata-rata per run), null bila tidak ada. sales.summary.totalRevenue = DPP (jumlah baris − potongan + biaya lain, tanpa PPN/PPh) Invoice hari itu dikurangi DPP retur bertanggal hari itu (returnRevenue; retur Invoice lama ber-PPN header tanpa porsi PPN-nya, aturan yang sama dengan rpt_hpp); accruedRevenue = pendapatan akrual akhir bulan yang dijurnal hari itu (minus di hari pembaliknya), di luar totalRevenue; tiap invoice membawa dpp di samping grandTotal; outstanding tiap invoice (penjualan dan pembelian) dan totalNewReceivables/totalNewPayables = sisa per akhir tanggal laporan (dokumen aging yang sama), bukan sisa hari ini. finance: semua angka per AKHIR tanggal laporan dari jurnal aktif: cashBankBalances = saldo tiap akun kas (akun yang dipetakan ke peran Kas, per id) pada akhir hari itu (sama dengan Neraca tanggal itu); summary.totalIn/totalOut = debit/kredit akun kas hari itu tanpa jurnal saldo awal (OPENING) dan tanpa jurnal yang semua barisnya akun kas (transfer antarkas: menggeser saldo, bukan kas masuk/keluar); paymentsIn/paymentsOut = rincian Pembayaran di akun kas (tanpa saldo awal uang muka); summary.otherIn/otherOut = gerak kas jurnal yang tidak ada di daftar Pembayaran (jurnal manual, buku kas, pengajuan pembayaran, split non-kas); totalCash = jumlah saldo kas. receivables.byCustomer / payables.bySupplier: umur piutang/hutang per pihak (partyId) per tanggal laporan dari rekonstruksi aging yang sama dengan laporan aging, umur dari jatuh tempo atau tanggal Invoice; unaged = penyesuaian manual + selisih terhadap jurnal; total = saldo buku besar pihak; summary.totalOutstanding = buku besar piutang/hutang. vendorDeposits / customerDeposits: saldo uang muka Supplier / Customer per pihak per akhir tanggal dari jurnal (deposits[] = {partyId, supplierName|customerName, remaining}); summary totalDeposits (masuk, termasuk saldo awal), totalApplied (dipakai), totalRefunded (direfund), totalRemaining (= Σ baris).

**Error umum**

- 400: date tidak valid

### rpt_hpp

**Ringkasan:** Laporan HPP/margin kotor per item dari nilai yang DIPOSTING pada periode (Invoice penjualan bukan Draft/Cancelled, menurut tanggal Invoice): HPP = nilai barang keluar Surat Jalan di tanggal Surat Jalannya (jurnal JV-COGS-<nomor SJ>), ditagih atau belum (Invoice lama tanpa Surat Jalan: mutasi keluar milik Invoice), pendapatan = DPP neto baris (sesudah potongan/biaya lain header, tanpa PPN/PPh), dikurangi retur penjualan aktif bertanggal di periode (DPP neto retur dan nilai barang masuk retur). Tidak dihitung ulang dengan rata-rata biaya sekarang. Invoice lama yang PPN header-nya dijurnal sebagai pendapatan hanya dihitung DPP-nya (meta.headerTaxInRevenue). glCheck membandingkan HPP laporan dengan mutasi akun peran HPP periode yang sama (termasuk jurnal HPP penjualan di akun yang memegang peran itu sebelum dipindah) per asal (DeliveryOrder, DeliveryRestVat, SalesInvoice, SalesReturn, InventoryTrueUp, ProductionRun, tipe mutasi stok lain, Other); difference = HPP yang bukan dari penjualan (produksi, true-up, opname, manual). Bawaan awal tahun s.d. hari ini. Akrual akhir bulan Surat Jalan yang belum ditagih ikut dihitung per barang di bulan jurnalnya (accruedQty, accruedRevenue), dan dikurangi lagi di bulan pembaliknya; meta.accrualFrom = hari pertama akrual, null bila tidak aktif. Barang sampel, sumbangan, dan pengganti ada di akun bebannya, bukan di laporan ini.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/hpp` (src/routes/reports/operational.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_hpp",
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
  "data": "<{period, items[] {itemId, itemCode, itemName, category, unit, totalQty (neto retur), soldQ>"
}
```

**Isi hasil:** {period, items[] {itemId, itemCode, itemName, category, unit, totalQty (neto retur), soldQty, returnedQty, totalRevenue (DPP neto, neto retur), salesRevenue, returnRevenue, totalCogs (HPP diposting, neto retur), salesCogs, returnCogs, grossMargin, marginPct}, summary {totalRevenue, totalCogs, grossProfit, grossMarginPct}, glCheck {glCogs, salesGlCogs, reportCogs, difference, salesDifference, sources[] {source, amount}}, meta {basis: posted, invoiceTotalMismatch[], headerTaxInRevenue[] {invoiceNumber, amount}}}.

**Tool terkait:** [`rpt_profitability_sku`](#rpt_profitability_sku), [`rpt_profit_loss`](#rpt_profit_loss)

### rpt_inventory_vs_ledger

**Ringkasan:** Nilai buku persediaan dibanding saldo akun Persediaan di Buku Besar per akhir satu tanggal, per akun, dengan sebab selisihnya. Hanya other yang belum terjelaskan. notJournaled = HPP Surat Jalan yang belum dijurnal pada tanggal itu; pada data lama dibereskan operator, jangan menyarankan jurnal manual.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/inventory-vs-ledger` (src/routes/reports/inventoryLedger.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `asOf` | query | `date` | tidak | Per akhir tanggal ini (YYYY-MM-DD). Bawaan hari ini. |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_inventory_vs_ledger",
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
  "data": "<{ asOf, accounts[] { accountId, accountNumber, name, gl, bookValue, notJournaled, leftOut >"
}
```

**Isi hasil:** { asOf, accounts[] { accountId, accountNumber, name, gl, bookValue, notJournaled, leftOut (bagian notJournaled yang dilewati Invoice lama), other = gl - bookValue - notJournaled }, total (sama, accountId null) }.

**Error umum**

- 400: asOf bukan tanggal YYYY-MM-DD
- 403: tanpa izin lihat Laporan

**Tool terkait:** [`do_unbilled`](penjualan.md#do_unbilled)

### rpt_ledger_book

**Ringkasan:** Buku besar semua akun yang punya saldo awal atau mutasi di periode, TERMASUK akun grup (mis. HPP lama di grup 5) dan akun nonaktif bersaldo (penanda isGroup/isActive). Per akun: openingBalance (sebelum startDate), entries[] dengan runningBalance mulai dari saldo awal, totalDebit/totalCredit/closingBalance untuk SELURUH periode. Berhalaman: maks. accountLimit akun per halaman (bawaan 50, maks. 200), urut nomor akun; truncated=true berarti masih ada akun, panggil lagi dengan accountCursor=nextAccountCursor. Per akun hanya lineLimit baris pertama (bawaan 200, maks. 500); bila akun truncated, sisa baris lewat rpt_ledger_detail dengan cursor=nextCursor akun itu. Filter startDate/endDate opsional; tanpa startDate saldo awal 0.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/ledger-book` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |
| `accountCursor` | query | `string` | tidak | Penanda halaman akun berikutnya (nextAccountCursor dari respons sebelumnya) |
| `accountLimit` | query | `number` | tidak | Jumlah akun per halaman (1-200, bawaan 50) |
| `lineLimit` | query | `number` | tidak | Jumlah baris pertama per akun (1-500, bawaan 200) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_ledger_book",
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
  "data": "<{accounts[] {accountId, accountNumber, accountName, rootType, isGroup, isActive, openingBa>"
}
```

**Isi hasil:** {accounts[] {accountId, accountNumber, accountName, rootType, isGroup, isActive, openingBalance, pageOpeningBalance, entries[] {id, date, day, debit, credit, description, referenceType, referenceId, partyName, entryNumber, sourceType, runningBalance}, totalDebit, totalCredit, closingBalance, truncated, nextCursor}, truncated, nextAccountCursor}.

**Error umum**

- 400: tanggal tidak valid / startDate sesudah endDate (REPORT_RANGE_INVALID) / accountCursor tidak valid (LEDGER_CURSOR_INVALID) / accountLimit atau lineLimit di luar batas (LEDGER_LIMIT_INVALID)

**Tool terkait:** [`rpt_ledger_detail`](#rpt_ledger_detail)

### rpt_ledger_detail

**Ringkasan:** Mutasi buku besar satu akun (wajib accountId; akun grup/nonaktif juga bisa) mulai dari saldo awal: openingBalance (sebelum startDate), entries[] dengan runningBalance yang dimulai dari saldo awal, closingBalance di endDate, totalDebit/totalCredit seluruh periode. Berhalaman: limit baris per halaman (bawaan 500, maks. 5000), urut tanggal; truncated=true berarti masih ada baris, panggil lagi dengan cursor=nextCursor (pageOpeningBalance = saldo sebelum baris pertama halaman itu). Filter startDate/endDate opsional; tanpa startDate saldo awal 0.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/ledger-detail` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `accountId` | query | `string` | ya | ID akun (COA) yang dilihat mutasinya |
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |
| `cursor` | query | `string` | tidak | Penanda halaman berikutnya (nextCursor dari respons sebelumnya atau dari akun di rpt_ledger_book) |
| `limit` | query | `number` | tidak | Jumlah baris per halaman (1-5000, bawaan 500) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_ledger_detail",
  "args": {
    "accountId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{accountId, accountName, accountNumber, rootType, isGroup, isActive, openingBalance, pageO>"
}
```

**Isi hasil:** {accountId, accountName, accountNumber, rootType, isGroup, isActive, openingBalance, pageOpeningBalance, entries[] {id, date, day, debit, credit, description, referenceType, referenceId, partyName, entryNumber, sourceType, runningBalance}, totalDebit, totalCredit, closingBalance, truncated, nextCursor}.

**Error umum**

- 400: accountId wajib / tanggal tidak valid / startDate sesudah endDate (REPORT_RANGE_INVALID) / cursor tidak valid (LEDGER_CURSOR_INVALID) / limit di luar batas (LEDGER_LIMIT_INVALID)
- 404: akun tidak ditemukan

**Tool terkait:** [`rpt_ledger_book`](#rpt_ledger_book), [`get_trial_balance`](#get_trial_balance)

### rpt_po_outstanding

**Ringkasan:** PO yang masih outstanding (status Submitted, belum ditutup) dengan qty dipesan vs diterima, sisa, nilai sisa, dan penanda overdue vs tanggal kirim. Filter partyId, warehouseId, startDate/endDate (tanggal PO), overdue=1 untuk hanya yang terlambat. Maks. 2000 PO.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/po-outstanding` (src/routes/reports/purchasing.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `string` | tidak | Filter Supplier |
| `warehouseId` | query | `string` | tidak | Filter gudang tujuan |
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |
| `overdue` | query | enum: `1`, `true` | tidak | Isi 1/true untuk hanya PO lewat tanggal kirim |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_po_outstanding",
  "args": {
    "partyId": "<id>",
    "warehouseId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{rows[] per baris PO {poNumber, supplier, itemName, unit, ordered, received, remaining, un>"
}
```

**Isi hasil:** {rows[] per baris PO {poNumber, supplier, itemName, unit, ordered, received, remaining, unitValue, remainingValue, isOverdue, daysOverdue, ...}, summary {poCount, lineCount, remainingValue, overduePoCount}}.

**Error umum**

- 400: format tanggal harus YYYY-MM-DD

**Tool terkait:** [`rpt_supplier_performance`](#rpt_supplier_performance)

### rpt_production_cost_summary

**Ringkasan:** Modal produksi per periode dari nilai yang diposting: per output utama x gudang, kg bahan (kg/ton/kuintal lewat satuan massa), nilai bahan keluar dan nilai kemasan keluar (input bukan satuan massa, mis. karung/pcs) terpisah, kg output utama, yield (kg output utama / kg bahan), nilai bahan keluar per kg (rawMaterialPerKg), kemasan per kg, HPP buku besar/kg, dan biaya konversi = kredit konversi di jurnal aktif run (akun peran PRODUCTION_CONVERSION sekarang atau baris kredit konversi yang diposting, tetap sesudah peran dipindah). Run tanpa output utama tampil di baris sendiri (withoutMainOutput) dan masuk jumlah total. Yield dan angka per kg (baris, grup, total) hanya dari run berbasis kg (bahan dan semua output utama dalam satuan massa); run lain masuk jumlah Rp/kg tetapi tidak ke yield dan per kg. Informasi saja, tidak membuat jurnal. Bawaan bulan berjalan; filter opsional warehouseId.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/production-cost-summary` (src/routes/reports/operational.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |
| `warehouseId` | query | `string` | tidak | Batasi ke satu gudang hasil produksi |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_production_cost_summary",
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
  "data": "<{period, summary[] per output+gudang {outputName, warehouseName, withoutMainOutput, runCou>"
}
```

**Isi hasil:** {period, summary[] per output+gudang {outputName, warehouseName, withoutMainOutput, runCount, inputKg, inputRp (bahan + kemasan), materialRp, packagingRp, mainKg, mainRp, byproductKg, byproductRp, conversionCostRp (kredit akun konversi), yieldPct, inputPerKg, rawMaterialPerKg, packagingPerKg, glPerKg}, total (semua run, termasuk tanpa output utama), runs[] per production run (+ runId, runNumber, date, byproductNames), meta {basis: posted, runsWithoutMainOutput, runsWithNonMassMainOutput}}; runs[] juga nonMassMainOutput. Yield dan per kg (rawMaterialPerKg, packagingPerKg, glPerKg) hanya dari run berbasis kg, null bila tidak ada; inputPerKg dari semua run. Run batal dikeluarkan.

**Tool terkait:** [`rpt_hpp`](#rpt_hpp)

### rpt_profit_loss

**Ringkasan:** Laporan laba rugi bertingkat (SAK EP) dari buku besar: Pendapatan Usaha - Harga Pokok Penjualan = Laba Kotor; - Beban Usaha = Laba Usaha; + Pendapatan Lain-lain - Beban Lain-lain - Beban Keuangan = Laba Sebelum Pajak; - Beban Pajak Penghasilan = Laba Bersih. Seksi akun menurut kelompok laporan efektif akun (atribut COA, diwarisi dari induk), bukan nomor akun; akun pendapatan/beban tanpa kelompok masuk seksi Belum Diklasifikasi (tetap dihitung di laba) dan didaftar di meta.unclassified. Field lama revenue/expense/totalRevenue/totalExpense/netProfit tetap ada (netProfit = summary.netProfit). Filter periode opsional startDate/endDate. Tanpa startDate/endDate laporan mencakup SEMUA transaksi sejak awal.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/profit-loss` (src/routes/reports.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_profit_loss",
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
  "data": "<{statement[] berurutan: {type:'section', key (REVENUE|COGS|OPERATING_EXPENSE|OTHER_INCOME|>"
}
```

**Isi hasil:** {statement[] berurutan: {type:'section', key (REVENUE|COGS|OPERATING_EXPENSE|OTHER_INCOME|OTHER_EXPENSE|FINANCE_COST|UNCLASSIFIED_REVENUE|UNCLASSIFIED_EXPENSE|INCOME_TAX), label, effect ADD|SUBTRACT, accounts[] pohon akun {id, name, accountNumber, isGroup, balance, children, kind account|detail, detail, accountId}, total} atau {type:'subtotal', key (GROSS_PROFIT|OPERATING_PROFIT|PROFIT_BEFORE_TAX|NET_PROFIT), label, amount}; summary {revenue, cogs, grossProfit, operatingExpense, operatingProfit, otherIncome, otherExpense, financeCost, unclassified, profitBeforeTax, incomeTax, netProfit}; meta {startDate, endDate, unclassified[] {id, accountNumber, name, rootType, balance}}; revenue[], expense[] (pohon akun per tipe akar {id,name,accountNumber,isGroup,balance,children}; posting langsung ke akun grup masuk saldo grup, tanpa baris detail), totalRevenue, totalExpense, netProfit}. Di rekening koran, baris kind 'detail' (detail 'groupDirect' = posting langsung ke akun grup) punya id '<accountId>:direct': untuk rincian buku besar pakai accountId, bukan id. Saldo akun pendapatan = kredit-debit; beban = debit-kredit; total seksi bertanda alami, effect menyatakan tambah/kurang.

**Error umum**

- 400: startDate/endDate tidak valid
- 400 REPORT_RANGE_INVALID: startDate sesudah endDate

**Tool terkait:** [`rpt_balance_sheet`](#rpt_balance_sheet), [`rpt_hpp`](#rpt_hpp)

### rpt_profitability_sku

**Ringkasan:** Profitabilitas per SKU dari nilai yang DIPOSTING (sama dengan rpt_hpp): loadedCogs/postedCogs = HPP diposting (barang keluar di tanggal Surat Jalan, neto retur periode), totalRevenue = DPP neto neto retur; materialCogs = qty neto x rata-rata biaya item SAAT INI, hanya pembanding. coveragePct = porsi baris Invoice yang mutasi keluarnya ditemukan (linesWithBatch/totalLines). glCheck seperti rpt_hpp. Bawaan awal tahun s.d. hari ini. Akrual akhir bulan Surat Jalan yang belum ditagih ikut dihitung per barang di bulan jurnalnya (accruedQty, accruedRevenue), dan dikurangi lagi di bulan pembaliknya; meta.accrualFrom = hari pertama akrual, null bila tidak aktif.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/profitability-per-sku` (src/routes/reports/operational.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_profitability_sku",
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
  "data": "<{period, items[] {itemId, itemCode, itemName, unit, category, totalQty, totalRevenue, mate>"
}
```

**Isi hasil:** {period, items[] {itemId, itemCode, itemName, unit, category, totalQty, totalRevenue, materialCogs (pembanding rata-rata sekarang), loadedCogs (= postedCogs, HPP diposting), postedCogs, coveragePct, ...}, summary {materialGrossProfit, loadedGrossProfit, materialMarginPct, loadedMarginPct}, glCheck {glCogs, reportCogs, difference, salesDifference, sources[]}, meta {basis, invoiceTotalMismatch[], headerTaxInRevenue[]}}.

**Tool terkait:** [`rpt_hpp`](#rpt_hpp)

### rpt_supplier_performance

**Ringkasan:** Kinerja Supplier dari PO Submitted: ketepatan kirim (STT terakhir/pertama vs expectedDeliveryDate), rata-rata lead time, fill rate qty, dan selisih harga Invoice vs PO. Filter partyId dan startDate/endDate (tanggal PO). Maks. 5000 PO.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/supplier-performance` (src/routes/reports/purchasing.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `string` | tidak | Filter satu Supplier |
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_supplier_performance",
  "args": {
    "partyId": "<id>",
    "startDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{rows[] {supplierId, supplierName, poCount, evaluatedCount, onTimeRate %, firstOnTimeRate >"
}
```

**Isi hasil:** {rows[] {supplierId, supplierName, poCount, evaluatedCount, onTimeRate %, firstOnTimeRate %, avgLeadTimeDays, fillRate %, priceVariancePct, priceVarianceAmount}} urut poCount terbanyak.

**Error umum**

- 400: format tanggal harus YYYY-MM-DD

**Tool terkait:** [`rpt_po_outstanding`](#rpt_po_outstanding)

### rpt_unbilled_deliveries

**Ringkasan:** Surat Jalan penjualan yang belum ditagih per akhir satu tanggal: umur, nilai sebelum PPN, HPP, dan apakah pendapatannya sudah diakrual. Informasi, bukan selisih. Daftar hari ini dengan PPN atau untuk satu Customer: do_unbilled.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/unbilled-deliveries` (src/routes/reports/inventoryLedger.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `asOf` | query | `date` | tidak | Per akhir tanggal ini (YYYY-MM-DD). Bawaan hari ini. |

**Contoh pemanggilan**

```json
{
  "tool": "rpt_unbilled_deliveries",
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
  "data": "<{ asOf, rows[] { id, doNumber, deliveryDay, customerName, ageDays, lines[] { deliveryOrder>"
}
```

**Isi hasil:** { asOf, rows[] { id, doNumber, deliveryDay, customerName, ageDays, lines[] { deliveryOrderItemId, itemName, unit, open, priceSource SALES_ORDER|NOTE|null, net, cost }, net, cost, problem DO_PRICE_MISSING|DO_VAT_MISSING|null, accrual ACCRUED|WAITING|OFF|BEFORE_START|PROBLEM, accruedMonth }, totals { count, net, cost } }. Baris tanpa harga dihitung 0: bila problem terisi, sebutkan bahwa net belum lengkap.

**Error umum**

- 400: asOf bukan tanggal YYYY-MM-DD
- 403: tanpa izin lihat Laporan

**Tool terkait:** [`do_unbilled`](penjualan.md#do_unbilled), [`do_set_prices`](penjualan.md#do_set_prices)

