# Akhir bulan

Membereskan satu bulan sebelum dikunci: draft, penyusutan, transaksi berulang, tagihan yang tertinggal, dan rekonsiliasi.

**Urutan**

1. `fy_month_check` dengan `month` (YYYY-MM). Kerjakan butir `block` dulu, lalu bahas butir `warn` dengan pengguna. Butir yang lebih banyak dari yang tampil: panggil lagi dengan `check`. Tool ini butuh hak `doc.cancel` dan izin lihat Jurnal (bawaannya Admin dan Akuntan). Tanpa itu: kerjakan langkah 2 sampai 5 dan minta pemegang haknya menjalankan ceknya.
2. Draft bulan itu: posting atau buang menurut prosedurnya masing-masing.
3. Penyusutan: `fa_depreciate_bulk` dengan `month` dan `dryRun` true dulu; itu hanya menghitung. Tunjukkan `totalAmount`, asetnya (`items`), dan `skippedItems` beserta alasannya. Sesudah pengguna setuju: panggil lagi tanpa `dryRun` untuk memposting.
4. Transaksi berulang: `rec_list` menunjukkan yang `overdueCount`-nya lebih dari 0. `rec_execute` memposting satu jatuh tempo satu template; tanyakan dulu yang mana.
5. STT dan Surat Jalan yang belum ditagih: prosedur beli-barang langkah 4 dan jual-barang langkah 5. Kas dan bank: prosedur rekonsiliasi. Sisa pembayaran tanpa tujuan: `pay_rests`, lalu `pay_rest_decide` menurut keputusan pengguna.
6. `fy_month_check` sekali lagi. Lalu laporannya: `rpt_profit_loss`, `rpt_balance_sheet`, dan `rpt_aging`; PDF-nya lewat `doc_pdf_get`.
7. Mengunci bulan itu hanya bila pengguna memintanya. `period_lock_accruals` dulu: bila akrual aktif, sebutkan jumlah dan total Surat Jalan yang pendapatannya ikut diposting. Harga yang kosong diisi lewat `do_set_prices`, dari pengguna. Lalu `period_lock_set` dengan `lockDate` hari terakhir bulan itu.

**Persetujuan**

- Level Standar: `fa_depreciate_bulk` (hitungan `dryRun`-nya juga), `rec_execute`, `pay_rest_decide`, `do_set_prices`, dan `period_lock_set`, masing-masing satu persetujuan. Ceknya sendiri hanya membaca.
- Level Langsung: tidak ada. `period_lock_set` butuh hak `period.lock` (bawaannya hanya Admin).

**Cara lanjut**

- Ceknya boleh diulang kapan saja; yang sudah beres tidak muncul lagi. `ended` false berarti bulannya belum selesai.
- Selisih buku dengan rinciannya: laporkan, jangan dijurnal. Penyebabnya dicari dulu (`hc_run` untuk yang berhak).

**Membatalkan**

Penyusutan: `fa_depreciation_cancel`, dari bulan terakhir. Jurnal berulang: `je_cancel`. Kunci: `period_lock_set` dengan `lockDate` lebih awal dan `reason`. Transaksi yang tertinggal di bulan yang sudah dikunci dicatat di bulan berjalan, kecuali Admin memundurkan kuncinya.
