Toolset **laporan** berisi laporan keuangan dan operasional yang dihitung server dari data yang sudah tercatat (buku besar, Invoice, pembelian, produksi). Semuanya read-only: tidak ada jurnal, stok, atau dokumen yang berubah. Gunakan toolset ini untuk menjawab pertanyaan seperti "berapa laba bulan ini?", "siapa yang menunggak?", "PO mana yang belum datang?", atau "berapa modal per kg hasil giling?". Semua tool berada di bawah izin modul `reports` (view): bawaan Admin, Accountant, dan Viewer; StaffProduksi tidak punya akses laporan.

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
