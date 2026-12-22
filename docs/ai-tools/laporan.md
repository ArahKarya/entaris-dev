# Toolset: Laporan (`laporan`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan edit manual. Panduan alur: `docs/ai-tools/_guides/`.

Endpoint MCP target: `/mcp/laporan` · 15 tool (read 15, write 0, critical 0)

## Tujuan

Toolset **laporan** berisi laporan keuangan dan operasional yang dihitung server dari data yang sudah tercatat (buku besar, faktur, pembelian, produksi). Semuanya read-only: tidak ada jurnal, stok, atau dokumen yang berubah. Gunakan toolset ini untuk menjawab pertanyaan seperti "berapa laba bulan ini?", "siapa yang menunggak?", "PO mana yang belum datang?", atau "berapa modal per kg hasil giling?". Semua tool berada di bawah izin modul `reports` (view): default Admin, Accountant, dan Viewer; StaffProduksi tidak punya akses laporan.

## ALUR BISNIS

### Peta pertanyaan bisnis ke tool

| Pertanyaan | Tool | Parameter kunci |
|---|---|---|
| Apakah debit = kredit? Saldo tiap akun? | `get_trial_balance` | `startDate`, `endDate` (opsional) |
| Untung/rugi periode ini? | `rpt_profit_loss` | `startDate`, `endDate` |
| Posisi aset/kewajiban/ekuitas pada tanggal X | `rpt_balance_sheet` | `date` |
| Arus kas operasi/investasi/pendanaan | `rpt_cash_flow` | `startDate`, `endDate` |
| Rincian mutasi satu akun | `rpt_ledger_detail` | `accountId` (wajib), tanggal |
| Seluruh buku besar dengan saldo awal | `rpt_ledger_book` | tanggal |
| Umur piutang atau hutang per pihak | `rpt_aging` | `type=Customer` atau `Supplier` |
| Daftar faktur piutang/hutang jatuh tempo | `get_receivable_schedule`, `get_payable_schedule` | - |
| Margin kotor per item/SKU | `rpt_hpp`, `rpt_profitability_sku` | tanggal |
| Modal produksi per kg, yield | `rpt_production_cost_summary` | tanggal, `warehouseId` |
| Aktivitas satu hari (penjualan, pembelian, produksi, kas, stok) | `rpt_daily` | `date` |
| PO yang belum lengkap diterima | `rpt_po_outstanding` | `partyId`, `warehouseId`, `overdue` |
| Kinerja pemasok | `rpt_supplier_performance` | `partyId`, tanggal |

Ringkasan angka cepat (kas, piutang, hutang, rasio) ada di toolset **dashboard**; laporan di sini lebih rinci dan memakai periode eksplisit.

### Aturan periode dan tanggal

- Format tanggal `YYYY-MM-DD`, dibaca sebagai hari bisnis WIB: `startDate` dari 00:00 WIB, `endDate` dan `date` inklusif sampai akhir hari itu (sebelum 00:00 WIB hari berikutnya). Jurnal bertanggal 1 Feb pukul 02:00 WIB masuk Februari.
- Tanggal tidak valid menghasilkan HTTP 400 ("Parameter startDate tidak valid").
- Perilaku default berbeda per laporan, jadi sebutkan periode secara eksplisit:
  - `get_trial_balance`, `rpt_profit_loss`, `rpt_ledger_book`: tanpa periode = SEMUA transaksi sejak awal (kumulatif).
  - `rpt_cash_flow`, `rpt_hpp`, `rpt_profitability_sku`: default awal tahun berjalan sampai hari ini.
  - `rpt_production_cost_summary`: default awal bulan berjalan sampai hari ini.
  - `rpt_balance_sheet`: default hari ini.
  - `rpt_aging`, jadwal piutang/hutang: selalu per hari ini (tidak ada parameter tanggal).
- Zona waktu: tanggal diparse oleh server; laporan PO memakai hari bisnis lokal (WIB).

### Aturan data (dari mana angka berasal)

- **Laporan berbasis buku besar** (trial balance, laba rugi, neraca, arus kas, ledger): hanya `AccountingLedgerEntry` dengan `isCancelled = false`. Dokumen yang dibatalkan (void/reverse) tidak ikut. Dokumen berstatus Draft tidak punya entri GL sehingga tidak muncul.
- **Konvensi tanda**: saldo ditampilkan pada sisi normal akun. Aset dan beban = debit dikurangi kredit; kewajiban, ekuitas, dan pendapatan = kredit dikurangi debit. Laba bersih = total pendapatan dikurangi total beban.
- **Laba rugi** hanya memuat akun rootType REVENUE dan EXPENSE, berjenjang (grup + anak); akun saldo nol disembunyikan, grup tetap tampil. Beban pokok penjualan (akun 5) dan Selisih Harga Pembelian (5.11) masuk sebagai beban.
- **Neraca** menambahkan baris sintetis "Laba Tahun Berjalan" (akun 3.4) dari total pendapatan dikurangi beban sampai tanggal posisi, dan membuang akun riil 3.3.1 agar tidak ganda. Jadi total ekuitas sudah termasuk laba berjalan.
- **Arus kas** dibangun dari mutasi akun yang dipetakan Kas & Bank (peran CASH) di Akun Sistem, dicocokkan per id (bukan awalan nomor 1.1.x); mutasi dikelompokkan berdasarkan akun lawan: pendapatan/beban/piutang/hutang = operasi, akun 1.6/1.7 = investasi, ekuitas atau 2.3 = pendanaan, sisanya masuk operasi.
- **Aging**: faktur berstatus Submitted/PartiallyPaid/Overdue, jumlah = `outstanding`. Hitung hari = hari ini dikurangi jatuh tempo (jika tanpa jatuh tempo dipakai tanggal faktur). Bucket: `current` (belum jatuh tempo), `1` (1-30), `31` (31-60), `61` (61-90), `91` (>90). Maksimum 10.000 faktur.
- **Jadwal piutang/hutang**: faktur dengan `outstanding > 0` dan status bukan Draft/Cancelled. Status: `overdue` (lewat jatuh tempo), `due_soon` (jatuh tempo <= 7 hari), `on_track`, `no_due_date`.
- **HPP (`rpt_hpp`) dan profitabilitas SKU**: dari nilai yang DIPOSTING, per tanggal Invoice penjualan (status bukan Draft/Cancelled). HPP baris = nilai mutasi keluar Surat Jalan milik baris itu; Invoice lama tanpa Surat Jalan (juga bila Surat Jalan dibuat belakangan dari Invoice) = mutasi keluar milik Invoice, masing-masing sekali. Pendapatan = DPP neto baris sesudah potongan/biaya lain header, tanpa PPN/PPh; Invoice lama dengan PPN header yang dijurnal sebagai pendapatan hanya dihitung DPP-nya dan tercantum di `meta.headerTaxInRevenue`. Retur penjualan aktif mengurangi pendapatan (DPP neto) dan HPP (nilai barang masuk) di periode tanggal retur. Tidak dihitung ulang dengan rata-rata sekarang, jadi laporan bulan lama tidak bergeser. `glCheck` membandingkan HPP laporan dengan mutasi akun peran HPP periode yang sama per asal (`SalesInvoice`, `SalesReturn`, `InventoryTrueUp` koreksi nilai saat batal/edit dokumen, `ProductionRun`, tipe mutasi stok lain, `Other` = jurnal manual dll.); `difference` = HPP yang bukan dari penjualan, `salesDifference` ≠ 0 berarti posting penjualan/retur perlu diperiksa (data lama tanpa jurnal HPP juga muncul di sini). `rpt_profitability_sku`: `loadedCogs`/`postedCogs` = HPP diposting; `materialCogs` = qty neto x rata-rata biaya SAAT INI, hanya pembanding; `coveragePct` = porsi baris Invoice yang mutasi keluarnya ditemukan.
- **Modal produksi (`rpt_production_cost_summary`)**: per production run tidak batal, dari nilai yang DIPOSTING (mutasi stok run, tidak dihitung ulang dengan rata-rata sekarang). Kg lewat satuan massa (kg, ton, kuintal); input bersatuan lain (karung, pcs) = kemasan (`packagingRp`, `packagingPerKg`), tidak masuk kg bahan. `rawMaterialPerKg` = nilai bahan keluar (`materialRp`, tanpa kemasan) dibagi kg output utama; `glPerKg` = nilai output utama yang diposting (bahan + kemasan − NRV produk samping + biaya konversi) dibagi kg; `yieldPct` = kg output utama / kg bahan; `conversionCostRp` = kredit konversi di jurnal aktif run (akun peran PRODUCTION_CONVERSION sekarang atau baris kredit konversi yang diposting, jadi tidak berubah sesudah peran dipindah; bukan baris biaya run). `inputRp` = bahan + kemasan. Run tanpa output utama tampil di baris `withoutMainOutput` dan masuk jumlah total. Yield dan angka per kg (`rawMaterialPerKg`, `packagingPerKg`, `glPerKg`) di baris, grup, dan total hanya dari run berbasis kg (bahan dan semua output utama dalam kg/ton/kuintal); run tanpa output utama atau dengan output utama pcs/karung (`nonMassMainOutput`, jumlahnya di `meta.runsWithNonMassMainOutput`) tetap masuk jumlah Rp dan kg, tidak ke yield dan per kg; `null` bila tidak ada run berbasis kg. `inputPerKg` = nilai bahan / kg bahan semua run. Detail run (`prod_run_get`) `glSummary` memakai angka yang sama. Informasi saja.
- **Keuangan di laporan harian (`rpt_daily`)**: semua angka per **akhir tanggal laporan** dari jurnal aktif, jadi laporan 5 Maret yang dibuka 20 Maret tetap menunjukkan keadaan 5 Maret (saldo kas = Neraca 5 Maret). Pendapatan (`sales.summary.totalRevenue`) = DPP tanpa PPN/PPh, dikurangi DPP retur hari itu (retur Invoice lama ber-PPN header tanpa porsi PPN-nya, sama dengan `rpt_hpp`); bisa negatif bila retur melebihi penjualan. Sisa per Invoice (`outstanding`) dan piutang/hutang baru = sisa per akhir tanggal laporan. Kas masuk/keluar = gerak akun kas hari itu tanpa jurnal saldo awal dan tanpa transfer antarkas; `otherIn`/`otherOut` = gerak kas di luar daftar Pembayaran. Piutang/hutang per pihak dari rekonstruksi aging (`unaged` = penyesuaian + selisih GL). Uang muka Supplier dan Customer = saldo per pihak per tanggal (bukan per dokumen).
- **Produksi di laporan harian (`rpt_daily` → `production`)**: run tidak batal pada tanggal itu. `outputs` = hasil utama lalu produk samping (`isByProduct: true`). Kg lewat satuan massa (kg, ton, kuintal); karung/pcs tidak masuk kg. `summary.totalOutputKg` = kg hasil utama saja, produk samping di `totalByProductKg`. `avgYield` = total kg hasil utama / total kg input dari run berbasis kg (`runsWithYield`), tertimbang kg, bukan rata-rata per run; run tanpa yield tidak dihitung 0%; `null` bila tidak ada run berbasis kg.
- **PO outstanding**: PO status Submitted yang belum ditutup; `remaining = ordered - received`, nilai sisa memakai harga estimasi PO setelah diskon. `overdue=1` hanya PO yang melewati tanggal kirim yang diharapkan. Maksimum 2000 PO.
- **Kinerja pemasok**: ketepatan = STT terakhir (atau pertama) pada/sebelum tanggal kirim yang diharapkan; fill rate = jumlah diterima (dibatasi qty pesanan) dibagi jumlah dipesan; selisih harga = nilai faktur pembelian dibanding nilai PO pada qty faktur. Metrik `null` bila tidak ada data untuk dihitung.
- Pembulatan: angka dalam Rupiah dikirim sebagai number (bukan string); persentase dibulatkan 1-2 desimal sesuai laporan.

### Jebakan umum

- `rpt_aging` namanya "receivable" tetapi `type=Supplier` menghasilkan umur HUTANG. Tanpa `type` hasilnya piutang.
- `rpt_ledger_detail` memulai saldo berjalan dari 0 pada baris pertama hasil filter; ia TIDAK memuat saldo awal sebelum `startDate`. Untuk saldo awal gunakan `rpt_ledger_book` (field `openingBalance`).
- `rpt_ledger_book` bisa sangat besar. Persempit periode.
- Laba rugi tanpa periode adalah laba kumulatif sejak awal, bukan tahun berjalan. Tutup buku tahunan memindahkan ke Laba Ditahan (3.2); bandingkan dengan neraca bila perlu.
- `rpt_hpp` direkonsiliasi dengan akun HPP lewat `glCheck`, bukan dengan menjumlah ulang qty x rata-rata. `materialCogs` di `rpt_profitability_sku` memang bergeser ketika rata-rata berubah; jangan dipakai untuk rekonsiliasi.
- `rpt_dash_*` (toolset dashboard) dan laporan di sini bisa berbeda untuk metrik "sama" (mis. `rpt_dash_cash_flow` dari tabel pembayaran, `rpt_cash_flow` dari jurnal).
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
| HPP / Harga Pokok Penjualan | COGS (akun 5), `average_cost` = WAC |
| Yield | `yieldPct` (kg output utama / kg bahan) |
| Modal per kg | `rawMaterialPerKg` / `glPerKg` |
| STT / BPB | Goods Receipt (penerimaan barang) |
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
| [`rpt_ledger_book`](#rpt_ledger_book) | read | - | `GET /api/reports/ledger-book` |
| [`rpt_ledger_detail`](#rpt_ledger_detail) | read | - | `GET /api/reports/ledger-detail` |
| [`rpt_po_outstanding`](#rpt_po_outstanding) | read | - | `GET /api/reports/po-outstanding` |
| [`rpt_production_cost_summary`](#rpt_production_cost_summary) | read | - | `GET /api/reports/production-cost-summary` |
| [`rpt_profit_loss`](#rpt_profit_loss) | read | - | `GET /api/reports/profit-loss` |
| [`rpt_profitability_sku`](#rpt_profitability_sku) | read | - | `GET /api/reports/profitability-per-sku` |
| [`rpt_supplier_performance`](#rpt_supplier_performance) | read | - | `GET /api/reports/supplier-performance` |

## Rincian tool

### get_payable_schedule

**Ringkasan:** Jadwal jatuh tempo hutang: semua faktur pembelian bersisa per hari ini (bukan Draft/Cancelled, sisa tersimpan sekarang: termasuk Invoice bertanggal sesudah hari ini, dan pembayaran bertanggal sesudah hari ini sudah mengurangi sisa) urut hari mulai umur; daysUntilDue = hari kalender menurut tanggal WIB sampai jatuh tempo, atau sampai tanggal Invoice bila tanpa jatuh tempo (jadi Invoice tanpa jatuh tempo langsung terlambat sejak hari sesudah tanggalnya). Status overdue/due_soon (<=7 hari)/on_track. Tanpa parameter.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/payable-schedule` (src/routes/reports/operational.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "get_payable_schedule",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{invoices[] {id, invoiceNumber, supplierName, supplierId, date, dueDate (null bila tanpa j>"
}
```

**Isi hasil:** {invoices[] {id, invoiceNumber, supplierName, supplierId, date, dueDate (null bila tanpa jatuh tempo), grandTotal, outstanding, daysUntilDue, status}, summary {totalOutstanding, overdueAmount, dueSoonAmount, totalInvoices}}.

**Tool terkait:** [`rpt_aging`](#rpt_aging), [`rpt_dash_upcoming_due`](dashboard.md#rpt_dash_upcoming_due)

### get_receivable_schedule

**Ringkasan:** Jadwal jatuh tempo piutang: semua faktur penjualan bersisa per hari ini (bukan Draft/Cancelled, sisa tersimpan sekarang: termasuk Invoice bertanggal sesudah hari ini, dan pembayaran bertanggal sesudah hari ini sudah mengurangi sisa) urut hari mulai umur; daysUntilDue = hari kalender menurut tanggal WIB sampai jatuh tempo, atau sampai tanggal Invoice bila tanpa jatuh tempo (jadi Invoice tanpa jatuh tempo langsung terlambat sejak hari sesudah tanggalnya). Status overdue/due_soon (<=7 hari)/on_track. Tanpa parameter.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/receivable-schedule` (src/routes/reports/operational.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "get_receivable_schedule",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{invoices[] {id, invoiceNumber, customerName, customerId, date, dueDate (null bila tanpa j>"
}
```

**Isi hasil:** {invoices[] {id, invoiceNumber, customerName, customerId, date, dueDate (null bila tanpa jatuh tempo), grandTotal, outstanding, daysUntilDue, status}, summary {totalOutstanding, overdueAmount, dueSoonAmount, totalInvoices}}.

**Tool terkait:** [`rpt_aging`](#rpt_aging), [`rpt_dash_overdue`](dashboard.md#rpt_dash_overdue)

### get_trial_balance

**Ringkasan:** Neraca saldo (trial balance): total debit, total kredit, dan saldo per akun dari buku besar (hanya jurnal tidak dibatalkan). Filter periode opsional startDate/endDate. Tanpa startDate/endDate laporan mencakup SEMUA transaksi sejak awal.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/trial-balance` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<Array akun {id, name, accountNumber, accountType, rootType, debit, credit, balance}; akun >"
}
```

**Isi hasil:** Array akun {id, name, accountNumber, accountType, rootType, debit, credit, balance}; akun tanpa mutasi tidak ditampilkan. balance = saldo pada sisi normal akun.

**Prasyarat**

- Jurnal sudah diposting ke buku besar

**Error umum**

- 400: startDate/endDate tidak valid

**Tool terkait:** [`rpt_profit_loss`](#rpt_profit_loss), [`rpt_balance_sheet`](#rpt_balance_sheet), [`rpt_ledger_detail`](#rpt_ledger_detail)

### rpt_aging

**Ringkasan:** Umur piutang (type=Customer, default) atau umur hutang (type=Supplier) per pihak (per partyId, bukan per nama) pada akhir tanggal asOf (default hari ini), direkonstruksi dari dokumen bertanggal (Invoice bukan Draft/Cancelled sekarang dikurangi pembayaran, uang muka, retur, tutup sisa, dan revisi harga sampai tanggal itu) plus saldo awal pihak, lalu diikat ke buku besar akun Piutang/Hutang: baris per pihak = ember umur + penyesuaian manual (jurnal manual/impor/berulang ber-pihak) + selisih terhadap GL, sehingga total = GL. Ember: current (belum JT), 1-30, 31-60, 61-90, >90 hari; umur = hari kalender menurut tanggal WIB sejak jatuh tempo, atau sejak tanggal Invoice bila tanpa jatuh tempo. Baris partyId null = baris buku besar Piutang/Hutang tanpa pihak. Catatan: nama tool menyebut receivable tetapi juga melayani hutang lewat type=Supplier.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/aging` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `type` | query | enum: `Customer`, `Supplier` | tidak | Jenis pihak: Customer = piutang, Supplier = hutang (default Customer) |
| `asOf` | query | `date` | tidak | Posisi akhir hari (default hari ini) (format YYYY-MM-DD) |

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
  "kind": "read",
  "data": "<{type, asOf, parties[] {partyId|null, name, current, d1to30, d31to60, d61to90, over90, ope>"
}
```

**Isi hasil:** {type, asOf, parties[] {partyId|null, name, current, d1to30, d31to60, d61to90, over90, opening (bagian saldo awal di ember), adjustments, difference, total (= GL pihak)}, buckets {current, d1to30, d31to60, d61to90, over90}, documents, opening, adjustments, difference, glTotal (= total), total, legacy[] {name, current, 1, 31, 61, 91, total} (bentuk lama: hanya jumlah berumur, akan dihapus)}.

**Error umum**

- 400: asOf tidak valid

**Tool terkait:** [`get_receivable_schedule`](#get_receivable_schedule), [`get_payable_schedule`](#get_payable_schedule), [`rpt_dash_aging_summary`](dashboard.md#rpt_dash_aging_summary)

### rpt_balance_sheet

**Ringkasan:** Neraca (balance sheet) per tanggal: aset, kewajiban, ekuitas berjenjang. Di dalam grup ekuitas, baris "Laba Tahun Berjalan" (id current-profit) = laba rugi sejak awal tahun buku yang memuat tanggal itu (tanpa jurnal tutup buku; tanggal tanpa tahun buku dihitung sejak 1 Januari), dan baris "Laba Ditahan" (id retained-earnings) = laba tahun-tahun sebelumnya dengan rincian (saldo akun Laba Ditahan, posting lain ke akun Laba Tahun Berjalan selain jurnal tutup buku, laba tahun lalu yang belum dipindahkan jurnal tutup buku). Saldo grup = jumlah baris di bawahnya. Pada tanggal akhir tahun buku yang sudah ditutup, Laba Tahun Berjalan tetap laba setahun penuh dan jurnal tutup buku tahun itu tidak ikut dalam rincian (penyajian sebelum penutupan). Parameter date (default hari ini) = tanggal posisi.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/balance-sheet` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal posisi neraca (default hari ini) (format YYYY-MM-DD) |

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
  "kind": "read",
  "data": "<{assets[], liabilities[], equity[] (node {id, name, accountNumber, balance, children[], ki>"
}
```

**Isi hasil:** {assets[], liabilities[], equity[] (node {id, name, accountNumber, balance, children[], kind: account|currentProfit|retainedEarnings|detail, detail, accountId}), totalAssets, totalLiabilities, totalEquity, meta {asOf, currentProfitFrom, fiscalYear {id,name,isClosed} | null, equityMappingMissing[]}}.

**Error umum**

- 400: date tidak valid

**Tool terkait:** [`get_trial_balance`](#get_trial_balance), [`rpt_profit_loss`](#rpt_profit_loss)

### rpt_cash_flow

**Ringkasan:** Laporan arus kas (metode langsung dari mutasi akun kas/bank sistem) dikelompokkan operasi/investasi/pendanaan. Filter startDate/endDate; default awal tahun berjalan s.d. hari ini.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/cash-flow` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<{operating, investing, financing, netChange, details:{operating[],investing[],financing[]}>"
}
```

**Isi hasil:** {operating, investing, financing, netChange, details:{operating[],investing[],financing[]}} dalam Rupiah; klasifikasi berdasarkan nomor/tipe akun lawan.

**Error umum**

- 400: startDate/endDate tidak valid

**Tool terkait:** [`rpt_dash_cash_flow`](dashboard.md#rpt_dash_cash_flow), [`get_cash_position`](dashboard.md#get_cash_position)

### rpt_daily

**Ringkasan:** Laporan operasional harian: faktur penjualan & pembelian, produksi, pembayaran, jurnal manual, saldo kas, piutang/hutang dan uang muka per akhir tanggal laporan (dari jurnal, bukan saldo hari ini). Parameter date (default hari ini).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/daily` (src/routes/reports/operational.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal laporan (default hari ini) (format YYYY-MM-DD) |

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
  "kind": "read",
  "data": "<{date, sales, purchases, production, finance, receivables, payables, vendorDeposits, custo>"
}
```

**Isi hasil:** {date, sales, purchases, production, finance, receivables, payables, vendorDeposits, customerDeposits, stock} — stock = snapshot nilai persediaan per gudang pada akhir tanggal tsb. production: runs[] (inputs, outputs = hasil utama lalu produk samping isByProduct=true, yieldPct tersimpan, inputKg/outputKg/byProductKg) + summary {totalRuns, totalInputKg, totalOutputKg (hasil utama saja), totalByProductKg, avgYield, runsWithYield}; semua kg lewat satuan massa (kg/ton/kuintal, karung/pcs tidak dihitung); avgYield = total kg hasil utama / total kg input dari produksi berbasis kg (tertimbang, bukan rata-rata per run), null bila tidak ada. sales.summary.totalRevenue = DPP (jumlah baris − potongan + biaya lain, tanpa PPN/PPh) Invoice hari itu dikurangi DPP retur bertanggal hari itu (returnRevenue; retur Invoice lama ber-PPN header tanpa porsi PPN-nya, aturan yang sama dengan rpt_hpp); tiap invoice membawa dpp di samping grandTotal; outstanding tiap invoice (penjualan dan pembelian) dan totalNewReceivables/totalNewPayables = sisa per akhir tanggal laporan (dokumen aging yang sama), bukan sisa hari ini. finance: semua angka per AKHIR tanggal laporan dari jurnal aktif: cashBankBalances = saldo tiap akun kas (akun yang dipetakan ke peran Kas, per id) pada akhir hari itu (sama dengan Neraca tanggal itu); summary.totalIn/totalOut = debit/kredit akun kas hari itu tanpa jurnal saldo awal (OPENING) dan tanpa jurnal yang semua barisnya akun kas (transfer antarkas: menggeser saldo, bukan kas masuk/keluar); paymentsIn/paymentsOut = rincian Pembayaran di akun kas (tanpa saldo awal uang muka); summary.otherIn/otherOut = gerak kas jurnal yang tidak ada di daftar Pembayaran (jurnal manual, buku kas, pengajuan pembayaran, split non-kas); totalCash = jumlah saldo kas. receivables.byCustomer / payables.bySupplier: umur piutang/hutang per pihak (partyId) per tanggal laporan dari rekonstruksi aging yang sama dengan laporan aging, umur dari jatuh tempo atau tanggal Invoice; unaged = penyesuaian manual + selisih terhadap jurnal; total = saldo GL pihak; summary.totalOutstanding = GL piutang/hutang. vendorDeposits / customerDeposits: saldo uang muka Supplier / Customer per pihak per akhir tanggal dari jurnal (deposits[] = {partyId, supplierName|customerName, remaining}); summary totalDeposits (masuk, termasuk saldo awal), totalApplied (dipakai), totalRefunded (direfund), totalRemaining (= Σ baris).

**Error umum**

- 400: date tidak valid

### rpt_hpp

**Ringkasan:** Laporan HPP/margin kotor per item dari nilai yang DIPOSTING pada periode (Invoice penjualan bukan Draft/Cancelled, menurut tanggal Invoice): HPP = nilai mutasi keluar Surat Jalan aktif yang ditagih baris itu (Invoice lama tanpa Surat Jalan: mutasi keluar milik Invoice), pendapatan = DPP neto baris (sesudah potongan/biaya lain header, tanpa PPN/PPh), dikurangi retur penjualan aktif bertanggal di periode (DPP neto retur dan nilai barang masuk retur). Tidak dihitung ulang dengan rata-rata biaya sekarang. Invoice lama yang PPN header-nya dijurnal sebagai pendapatan hanya dihitung DPP-nya (meta.headerTaxInRevenue). glCheck membandingkan HPP laporan dengan mutasi akun peran HPP periode yang sama per asal (SalesInvoice, SalesReturn, InventoryTrueUp, ProductionRun, tipe mutasi stok lain, Other); difference = HPP yang bukan dari penjualan (produksi, true-up, opname, manual). Default awal tahun s.d. hari ini.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/hpp` (src/routes/reports/operational.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<{period, items[] {itemId, itemCode, itemName, category, unit, totalQty (neto retur), soldQ>"
}
```

**Isi hasil:** {period, items[] {itemId, itemCode, itemName, category, unit, totalQty (neto retur), soldQty, returnedQty, totalRevenue (DPP neto, neto retur), salesRevenue, returnRevenue, totalCogs (HPP diposting, neto retur), salesCogs, returnCogs, grossMargin, marginPct}, summary {totalRevenue, totalCogs, grossProfit, grossMarginPct}, glCheck {glCogs, salesGlCogs, reportCogs, difference, salesDifference, sources[] {source, amount}}, meta {basis: posted, invoiceTotalMismatch[], headerTaxInRevenue[] {invoiceNumber, amount}}}.

**Tool terkait:** [`rpt_profitability_sku`](#rpt_profitability_sku), [`rpt_profit_loss`](#rpt_profit_loss)

### rpt_ledger_book

**Ringkasan:** Buku besar lengkap semua akun aktif non-grup yang punya mutasi/saldo awal, dengan saldo awal (openingBalance sebelum startDate), mutasi, dan closingBalance. Filter startDate/endDate opsional. Output besar — gunakan periode sempit.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/ledger-book` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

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
  "kind": "read",
  "data": "<Array per akun {accountId, accountNumber, accountName, rootType, openingBalance, entries[]>"
}
```

**Isi hasil:** Array per akun {accountId, accountNumber, accountName, rootType, openingBalance, entries[], totalDebit, totalCredit, closingBalance}.

**Tool terkait:** [`rpt_ledger_detail`](#rpt_ledger_detail)

### rpt_ledger_detail

**Ringkasan:** Mutasi buku besar satu akun (wajib accountId) dengan saldo berjalan. Filter startDate/endDate opsional; maks. 10.000 baris. Saldo berjalan dimulai dari 0 pada baris pertama hasil filter (TIDAK memuat saldo awal sebelum startDate).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/ledger-detail` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `accountId` | query | `string` | ya | ID akun (COA) yang dilihat mutasinya |
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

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
  "kind": "read",
  "data": "<{accountId, accountName, accountNumber, entries[] {date, debit, credit, description, refer>"
}
```

**Isi hasil:** {accountId, accountName, accountNumber, entries[] {date, debit, credit, description, referenceType, runningBalance}}.

**Error umum**

- 400: accountId wajib / tanggal tidak valid
- 404: akun tidak ditemukan

**Tool terkait:** [`rpt_ledger_book`](#rpt_ledger_book), [`get_trial_balance`](#get_trial_balance)

### rpt_po_outstanding

**Ringkasan:** PO yang masih outstanding (status Submitted, belum ditutup) dengan qty dipesan vs diterima, sisa, nilai sisa, dan penanda overdue vs tanggal kirim. Filter partyId, warehouseId, startDate/endDate (tanggal PO), overdue=1 untuk hanya yang telat. Maks. 2000 PO.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/po-outstanding` (src/routes/reports/purchasing.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `string` | tidak | Filter pemasok |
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
  "kind": "read",
  "data": "<{rows[] per baris PO {poNumber, supplier, itemName, unit, ordered, received, remaining, un>"
}
```

**Isi hasil:** {rows[] per baris PO {poNumber, supplier, itemName, unit, ordered, received, remaining, unitValue, remainingValue, isOverdue, daysOverdue, ...}, summary {poCount, lineCount, remainingValue, overduePoCount}}.

**Error umum**

- 400: format tanggal harus YYYY-MM-DD

**Tool terkait:** [`rpt_supplier_performance`](#rpt_supplier_performance)

### rpt_production_cost_summary

**Ringkasan:** Modal produksi per periode dari nilai yang diposting: per output utama x gudang, kg bahan (kg/ton/kuintal lewat satuan massa), nilai bahan keluar dan nilai kemasan keluar (input bukan satuan massa, mis. karung/pcs) terpisah, kg output utama, yield (kg output utama / kg bahan), nilai bahan keluar per kg (rawMaterialPerKg), kemasan per kg, HPP GL/kg, dan biaya konversi = kredit konversi di jurnal aktif run (akun peran PRODUCTION_CONVERSION sekarang atau baris kredit konversi yang diposting, tetap sesudah peran dipindah). Run tanpa output utama tampil di baris sendiri (withoutMainOutput) dan masuk jumlah total. Yield dan angka per kg (baris, grup, total) hanya dari run berbasis kg (bahan dan semua output utama dalam satuan massa); run lain masuk jumlah Rp/kg tetapi tidak ke yield dan per kg. Informasi saja, tidak membuat jurnal. Default bulan berjalan; filter opsional warehouseId.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/production-cost-summary` (src/routes/reports/operational.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<{period, summary[] per output+gudang {outputName, warehouseName, withoutMainOutput, runCou>"
}
```

**Isi hasil:** {period, summary[] per output+gudang {outputName, warehouseName, withoutMainOutput, runCount, inputKg, inputRp (bahan + kemasan), materialRp, packagingRp, mainKg, mainRp, byproductKg, byproductRp, conversionCostRp (kredit akun konversi), yieldPct, inputPerKg, rawMaterialPerKg, packagingPerKg, glPerKg}, total (semua run, termasuk tanpa output utama), runs[] per production run (+ runId, runNumber, date, byproductNames), meta {basis: posted, runsWithoutMainOutput, runsWithNonMassMainOutput}}; runs[] juga nonMassMainOutput. Yield dan per kg (rawMaterialPerKg, packagingPerKg, glPerKg) hanya dari run berbasis kg, null bila tidak ada; inputPerKg dari semua run. Run batal dikeluarkan.

**Tool terkait:** [`rpt_hpp`](#rpt_hpp)

### rpt_profit_loss

**Ringkasan:** Laporan laba rugi: pendapatan (REVENUE) dikurangi beban (EXPENSE) per akun berjenjang, dengan totalRevenue, totalExpense, netProfit. Filter periode opsional startDate/endDate. Tanpa startDate/endDate laporan mencakup SEMUA transaksi sejak awal.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/profit-loss` (src/routes/reports.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<{revenue[], expense[] (pohon akun {id,name,accountNumber,isGroup,balance,children}), total>"
}
```

**Isi hasil:** {revenue[], expense[] (pohon akun {id,name,accountNumber,isGroup,balance,children}), totalRevenue, totalExpense, netProfit}. Pendapatan = kredit-debit; beban = debit-kredit.

**Error umum**

- 400: startDate/endDate tidak valid

**Tool terkait:** [`rpt_balance_sheet`](#rpt_balance_sheet), [`rpt_hpp`](#rpt_hpp)

### rpt_profitability_sku

**Ringkasan:** Profitabilitas per SKU dari nilai yang DIPOSTING (sama dengan rpt_hpp): loadedCogs/postedCogs = HPP diposting (mutasi keluar Surat Jalan/Invoice lama, neto retur periode), totalRevenue = DPP neto neto retur; materialCogs = qty neto x rata-rata biaya item SAAT INI, hanya pembanding. coveragePct = porsi baris Invoice yang mutasi keluarnya ditemukan (linesWithBatch/totalLines). glCheck seperti rpt_hpp. Default awal tahun s.d. hari ini.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/profitability-per-sku` (src/routes/reports/operational.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<{period, items[] {itemId, itemCode, itemName, unit, category, totalQty, totalRevenue, mate>"
}
```

**Isi hasil:** {period, items[] {itemId, itemCode, itemName, unit, category, totalQty, totalRevenue, materialCogs (pembanding rata-rata sekarang), loadedCogs (= postedCogs, HPP diposting), postedCogs, coveragePct, ...}, summary {materialGrossProfit, loadedGrossProfit, materialMarginPct, loadedMarginPct}, glCheck {glCogs, reportCogs, difference, salesDifference, sources[]}, meta {basis, invoiceTotalMismatch[], headerTaxInRevenue[]}}.

**Tool terkait:** [`rpt_hpp`](#rpt_hpp)

### rpt_supplier_performance

**Ringkasan:** Kinerja pemasok dari PO Submitted: ketepatan kirim (STT terakhir/pertama vs expectedDeliveryDate), rata-rata lead time, fill rate qty, dan selisih harga faktur vs PO. Filter partyId dan startDate/endDate (tanggal PO). Maks. 5000 PO.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Handler:** `GET /api/reports/supplier-performance` (src/routes/reports/purchasing.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `string` | tidak | Filter satu pemasok |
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
  "kind": "read",
  "data": "<{rows[] {supplierId, supplierName, poCount, evaluatedCount, onTimeRate %, firstOnTimeRate >"
}
```

**Isi hasil:** {rows[] {supplierId, supplierName, poCount, evaluatedCount, onTimeRate %, firstOnTimeRate %, avgLeadTimeDays, fillRate %, priceVariancePct, priceVarianceAmount}} urut poCount terbanyak.

**Error umum**

- 400: format tanggal harus YYYY-MM-DD

**Tool terkait:** [`rpt_po_outstanding`](#rpt_po_outstanding)

