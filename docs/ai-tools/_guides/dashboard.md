Toolset **dasbor** adalah ringkasan angka cepat yang sama dengan kartu dan grafik di halaman Dasbor Entaris: posisi kas, piutang/hutang, tren laba, Invoice jatuh tempo, peringatan stok, dan pemeliharaan. Semua tool read-only dan murah dijalankan (tanpa parameter atau dengan `startDate`/`endDate`). Gunakan untuk "gambaran singkat sekarang"; untuk angka resmi per periode gunakan toolset **laporan**.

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
