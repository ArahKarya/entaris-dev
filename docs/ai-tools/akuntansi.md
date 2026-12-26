# Toolset: Akuntansi (`akuntansi`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan edit manual. Panduan alur: `docs/ai-tools/_guides/`.

46 tool (read 20, write 6, critical 20)

## Tujuan

Toolset Akuntansi memungkinkan AIRA membaca dan memelihara inti pembukuan Entaris: bagan akun (COA), jurnal umum/buku besar, tahun buku (periode dan tutup buku), pemetaan akun sistem untuk auto-posting, konfigurasi dan laporan pajak, aset tetap beserta penyusutannya, dan antrian backfill HPP. Hampir semua tool tulis di sini bersifat critical karena langsung memengaruhi saldo buku besar; tool baca aman dipanggil otomatis. Pengajuan pembayaran dan persetujuan dokumen punya toolset sendiri (lihat Pengajuan Pembayaran dan Persetujuan).

## ALUR BISNIS

### Alur bisnis

Entaris memakai pembukuan double-entry otomatis: setiap transaksi (faktur, pembayaran, stok, penyusutan) menghasilkan jurnal seimbang yang masuk ke buku besar tak-terhapus (`AccountingLedgerEntry`). Toolset ini adalah jalur manual/administratif di sekitar itu.

1. **Bagan akun (COA)**: pohon akun bernomor bertitik (`1.1.1`, `2.1.1`, ...). Digit pertama menentukan golongan: 1 Aset, 2 Kewajiban, 3 Ekuitas, 4 dan 7 Pendapatan, 5, 6, dan 8 Beban. Tipe akun selalu diturunkan dari digit pertama; nilai `rootType`/`accountType` yang berbeda ditolak. Akun grup (`isGroup`) hanya pengelompok dan tidak boleh dijurnal; transaksi selalu ke akun detail aktif. Cari `accountId` lewat `coa_flat` (butuh izin lihat `coa`, memuat saldo) atau `coa_reference` (semua pengguna AIRA, tanpa saldo) sebelum membuat jurnal atau pengajuan.
2. **Jurnal manual**: `je_create` memposting jurnal `JV-…` langsung berstatus Submitted (tidak ada draf). Dipakai untuk koreksi, transfer antar bank, dan penyesuaian. Aturannya sama dengan seluruh posting buku besar: minimal 2 baris bernilai, total debit tepat sama dengan total kredit (tanpa toleransi sen, `JOURNAL_UNBALANCED`), maksimal 2 desimal, akun detail yang aktif. Baris ke akun kontrol (Piutang Usaha, Hutang Usaha, Persediaan, PPN Masukan/Keluaran, Hutang Belum Tagih) butuh capability `journal.control` (default hanya Admin, `ACCOUNT_CONTROL`); akun Uang Muka Customer/Supplier selalu ditolak, koreksinya lewat modul Uang Muka. **Akun register** harus sama dengan catatan modulnya: aset tetap (1.6.x) dan akumulasi penyusutan (1.7.x), serta setiap akun yang dipakai aset terdaftar walau tidak dipetakan di Akun Sistem, butuh `journal.control` dan jurnalnya dibalas dengan `warnings` untuk menautkannya ke aset (sampaikan ke pengguna); uang jaminan proyek (1.8), uang muka karyawan (1.5.6), dan hutang reimburse karyawan selalu ditolak `ACCOUNT_CONTROL`, lewat modul Uang Jaminan Proyek (`pg_create`, `pg_settle`), Pengajuan Dana, atau (kasbon) baris `uang_muka`/`terima_kasbon` Buku Kas. Pihak (`partyId`) wajib di baris Piutang Usaha (Customer) dan Hutang Usaha (Supplier) dan dilarang di baris lain (`PARTY_REQUIRED`, `PARTY_NOT_ALLOWED`, `PARTY_TYPE_MISMATCH`); untuk beban, tulis nama Supplier di keterangan. Saldo piutang/hutang pihak dihitung ulang dari dokumen ditambah penyesuaian manual, juga saat jurnal dibatalkan. `je_cancel` hanya membatalkan jurnal buatan manusia: sumber MANUAL (`je_create`), IMPORT, RECURRING, atau CASH_BOOK (Draft Buku Kas), dan butuh capability `doc.cancel` (ditambah `journal.control` bila memuat akun kontrol, PPN, atau akun register). Jurnal dari modul lain (pembayaran, faktur, STT, HPP, uang muka, tutup buku, penyusutan, saldo awal) dan jurnal lama yang sumbernya tidak tercatat ditolak dengan `JOURNAL_NOT_MANUAL`; batalkan dari dokumen asalnya, atau buat jurnal balik manual dengan `je_create`.
3. **Saldo awal**: `coa_set_balance` menetapkan saldo akun neraca (aset, kewajiban, ekuitas) **per tanggal cut-over** (awal tahun buku terbuka paling awal, tersimpan saat saldo awal pertama diposting; `asOfDate` lain ditolak `OPENING_DATE_MISMATCH`). Selisih terhadap buku besar sebelum tanggal itu diposting sebagai satu jurnal `JV-…` bersumber OPENING bertanggal cut-over melawan Ekuitas Saldo Awal (3.1); input ulang mengganti jurnal saldo awal berkunci akun itu, nilai yang sama tidak menulis apa pun. Pendapatan/beban, akun kontrol (piutang, hutang, uang muka, hutang belum ditagih), persediaan, 3.1 dan 3.4 ditolak. Akun yang masih punya jurnal saldo awal lama tanpa kunci ditolak `OPENING_LEGACY_REVIEW` sampai akuntan menjalankan audit saldo awal. Bulan cut-over yang terkunci hanya bisa ditembus pemegang `period.lock` dari layar COA, tidak lewat AIRA.
4. **Tahun buku**: setiap posting wajib jatuh pada tahun buku yang terbuka (`getOpenFiscalYear`). `fy_create` membuat periode; `fy_close` menutup buku (jurnal `CLOSE-<nama>`); `fy_reopen` membukanya lagi. Periode yang ditutup menolak posting baru dengan kode `PERIOD_CLOSED`; tanggal yang tidak tercakup tahun buku mana pun ditolak dengan `FISCAL_YEAR_MISSING`. Di dalam tahun buku yang terbuka berlaku **kunci periode bulanan**: `period_lock_get` menampilkan tanggal kuncinya, dan posting, edit, atau pembatalan bertanggal pada atau sebelum tanggal itu ditolak dengan `PERIOD_LOCKED` (quotation, SO, PO, proforma, inquiry, dan surat jalan sementara dikecualikan karena tanpa efek GL/stok). `period_lock_set` memajukan, memundurkan, atau membuka kunci; butuh capability `period.lock` (default hanya Admin), dan memundurkan atau membuka kunci wajib alasan. Koreksi untuk bulan yang terkunci dibuat di periode terbuka, atau minta pemegang `period.lock` memundurkan kunci. Selama tutup atau buka buku tahun itu masih berjalan, posting ke tahun tersebut menunggu paling lama 3 detik lalu ditolak dengan `PERIOD_BUSY`; tidak ada yang tersimpan, jadi ulangi setelah proses itu selesai.
5. **Akun sistem**: `sysacct_get`/`sysacct_update` memetakan peran akun (Piutang, Hutang, Persediaan, HPP, Uang Muka Karyawan, Laba Ditahan, dst.) ke akun COA konkret; sisa saldo di akun lama sebuah peran dipindahkan dengan `sysacct_sweep` (Admin; satu jurnal reklas bertanggal hari ini). Semua auto-posting membaca pemetaan ini. Peran `ASSET_DISPOSAL_GAIN_LOSS` (Laba/Rugi Pelepasan Aset, bawaan 8.6) dan `EMPLOYEE_REIMBURSE_PAYABLE` (Hutang Reimburse Karyawan, tanpa bawaan, wajib akun khusus) bersifat opsional: tidak menahan posting lain bila kosong.
6. **Pajak**: `tax_get_config`, `tax_create_config`, `tax_update_config`, dan `tax_delete_config` mengelola tarif (PPN penjualan/pembelian, PPh potong). `tax_report` meringkas PPN keluaran dan PPN masukan per bulan dari faktur berstatus Submitted/Paid/PartiallyPaid/Overdue, dihitung dari jumlah sebelum pajak. PPh belum dihitung di laporan ini (`pph: null`): katakan belum dihitung, bukan Rp 0; potongan per faktur ada di `taxSummary.pph` (`si_get`, `pi_get`).
7. **Aset tetap** (`fa_update` hanya mengubah nama, kategori, dan deskripsi, bukan nilai, umur, atau akunnya): aset dicatat (`fa_create`, nomor `FA-YYYYMM-NNNN` menurut bulan pencatatan) bersama jurnal perolehannya: `NEW_JOURNAL` memposting Dr akun aset / Cr kas, bank, atau hutang non-kontrol; `LINK_JOURNAL` menautkan jurnal pembelian yang sudah ada (manual, impor, Buku Kas, Pengajuan Dana), dan harga semua aset yang tertaut tidak boleh melebihi debit akun aset di jurnal itu. Jurnal yang ditautkan paling lambat bertanggal 1 bulan sesudah perolehan (`ACQUISITION_JOURNAL_TOO_LATE`) dan tidak boleh memuat akumulasi penyusutan (`ACQUISITION_JOURNAL_HAS_ACCUMULATED`). `LINK_PI` menautkan Invoice Pembelian yang barisnya memakai akun aset itu (`pi_create`), dengan aturan yang sama terhadap nilai yang dibukukan Invoice di akun tersebut; Invoice itu tidak bisa dibatalkan selama asetnya terdaftar (`PI_LINE_HAS_FIXED_ASSET`), dan harga baris asetnya tidak bisa direvisi. Bila pembeliannya sudah dijurnal, selalu `LINK_JOURNAL` (atau `LINK_PI` untuk Invoice Pembelian); `NEW_JOURNAL` akan mencatatnya dua kali. Bila sebagian bulan penyusutannya ada di tahun buku tertutup atau sebelum cut-over, pendaftaran meminta keputusan (`CLOSED_MONTHS_UNDECIDED`): `IN_OPENING` = sudah dibebankan di buku besar, `ARREARS` = belum, langsung disusulkan ke Laba Ditahan (ke beban penyusutan untuk bulan sebelum cut-over yang tahunnya masih terbuka). Tanpa bulan seperti itu, `closedMonths` dan angka awal ditolak (`CLOSED_MONTHS_NOT_APPLICABLE`). `NEW_JOURNAL` ditolak bila ada bulan penyusutan sebelum cut-over (`ACQUISITION_BEFORE_CUTOVER`). `OPENING` untuk aset yang dimiliki sebelum tanggal cut-over: isi akumulasi sampai sehari sebelum cut-over dan sisa bulan, jadwalnya mulai bulan cut-over; `alreadyInGl=true` bila saldo awalnya sudah diimpor (tanpa jurnal, dibatasi saldo akun yang belum terdaftar, sekarang dan di tanggal cut-over). Tanah memakai `depreciationMethod=none`: tanpa jadwal dan tanpa akun penyusutan. Banyak aset sekaligus: `fa_import`, aturannya sama, satu `acquisitionSource` untuk seluruh daftar (LINK_JOURNAL: satu jurnal; LINK_PI: satu Invoice), angka awal dan `closedMonths` per aset; semua tersimpan atau tidak sama sekali, dan `alreadyInGl` dibatasi jumlah daftar per akun. Jurnal yang tertaut ke aset terdaftar tidak bisa dibatalkan (`JOURNAL_LINKED_FIXED_ASSET`). Akun aset, akumulasi, dan beban harus dipetakan ke perannya di Akun Sistem. Bersamanya dibuat jadwal penyusutan garis lurus: satu baris per bulan mulai bulan sesudah perolehan, sisa pembulatan di bulan terakhir. Nilai sisa tidak boleh melebihi harga perolehan; bila sama, aset tidak punya jadwal. Penyusutan diposting per baris (`fa_depreciate`) atau massal per bulan (`fa_depreciate_bulk`, selalu coba `dryRun=true` dulu), urut bulan; bulan yang terlewat di tahun buku tertutup disusulkan lewat `fa_depreciation_arrears`; bulan sebelum tahun buku pertama atau sebelum tanggal cut-over biasanya sudah ada di saldo awal dan tidak disusulkan. Aset lama (`acquisitionSource` LEGACY, cari dengan `fa_list`) perlu dipastikan lewat `fa_confirm_legacy`: `OPENING` dengan akumulasi awal bila saldo awalnya sudah ada di buku besar, atau `LINK_JOURNAL` ke jurnal pembeliannya. Pendaftaran yang salah ketik dibatalkan lewat `fa_cancel_registration` selama belum ada penyusutan terposting, lalu didaftarkan ulang. Pelepasan (`fa_dispose`, didahului `fa_dispose_preview`) memposting penyusutan sampai bulan pelepasan, lalu satu jurnal yang mengeluarkan aset dari buku; batalnya lewat `fa_dispose_cancel`.
8. **Backfill HPP (antrean lama)**: antrean HPP susulan dari mekanisme lama (`cogs_backfill_list`/`cogs_backfill_summary`) hanya dibaca; baris yang masih terbuka tidak diselesaikan otomatis lagi, tetapi oleh skrip perbaikan data lama `e11-cogs-queue-legacy` yang dijalankan operator atas persetujuan akuntan. Baris milik Invoice batal tidak tampil dan tidak dihitung, kecuali diminta dengan status `Cancelled`. Stok minus yang baru diselesaikan saat barang masuk: bagian yang menutup minus dinilai ulang pada harga masuk, dengan baris Revaluation "Penyelesaian Stok Minus" dan jurnal HPP lawan Persediaan. Item yang masih punya antrean lama terbuka dilewati penyelesaian ini sampai antreannya tuntas.

### Aturan posting

| Aksi | Debit | Kredit | Catatan |
|------|-------|--------|---------|
| `je_create` | sesuai baris | sesuai baris | Total debit tepat = total kredit; satu baris tidak boleh debit sekaligus kredit; akun kontrol, aset tetap, dan akumulasi penyusutan butuh `journal.control`; akun uang muka, uang jaminan, dan hutang reimburse ditolak |
| `je_cancel` | (membalik) | (membalik) | Saldo akun dibalik, status Cancelled |
| `coa_set_balance` aset naik (per cut-over) | akun | Ekuitas Saldo Awal 3.1 | Turun: kebalikannya |
| `coa_set_balance` kewajiban/ekuitas naik (per cut-over) | Ekuitas Saldo Awal 3.1 | akun | Turun: kebalikannya |
| `fy_close` (laba) | Laba Tahun Berjalan 3.4 | Laba Ditahan 3.2 | Rugi: kebalikannya; saldo tersimpan akun pendapatan & beban tidak berubah |
| `fy_reopen` | (tanpa jurnal baru) | (tanpa jurnal baru) | Jurnal penutup `CLOSE-<nama>` yang aktif dibatalkan, bukan dibalik dan bukan dihapus (status Cancelled beserta alasannya); efeknya pada 3.2 dan 3.4 hilang; saldo tersimpan akun pendapatan/beban tidak berubah. Penutupan berikutnya bernomor `CLOSE-<nama>-R2`, `-R3`, ... |
| `fa_create` / `fa_import` NEW_JOURNAL | Akun aset tetap | Kas & Bank atau hutang non-kontrol | Bertanggal perolehan, tanpa PPN; LINK_JOURNAL tidak membuat jurnal perolehan |
| `fa_create` / `fa_import` OPENING | Akun aset tetap (harga) | Akumulasi Penyusutan (akumulasi awal) dan Ekuitas Saldo Awal 3.1 (sisanya) | Bertanggal cut-over; dengan `alreadyInGl` tidak ada jurnal |
| `fa_depreciate` / bulk | Beban Penyusutan (akun aset) | Akumulasi Penyusutan | Jurnal `DEP-YYYYMM-NNNN` bertanggal 1 bulan itu; nilai buku aset berkurang |
| `fa_depreciation_arrears` | Laba Ditahan 3.2 (atau Beban Penyusutan) | Akumulasi Penyusutan | Satu jurnal per bulan, bertanggal hari pertama periode terbuka |
| `fa_dispose` | Akumulasi Penyusutan + akun hasil jual | Akun aset sebesar harga perolehan | Selisih ke Laba/Rugi Pelepasan Aset 8.6: rugi debit, laba kredit. Nilai jual tanpa PPN |

Akun sistem utama (jangan dihapus/diubah; didefinisikan di `constants/accountNumbers.ts`): 1.1.x Kas/Bank (akun kas/bank = yang dipetakan peran CASH di Akun Sistem, per id, bukan awalan nomor), 1.2.1 Piutang Usaha, 1.3 Uang Muka Pembelian, 1.4.0 Persediaan, 1.5.6 Uang Muka Karyawan, 2.1.1 Hutang Usaha, 2.2.3 Hutang Pembelian Belum Ditagih, 3.1 Ekuitas Saldo Awal, 3.2 Laba Ditahan, 3.4 Laba Tahun Berjalan, 4.1 Penjualan, 4.2 Pendapatan Jasa, 5 HPP, 5.11 Selisih Harga Pembelian.

Yang TIDAK menghasilkan jurnal (sering disangka sebaliknya): `fa_create` dan `fa_import` dengan LINK_JOURNAL (kecuali susulan `ARREARS`) atau OPENING `alreadyInGl`, dan `fa_confirm_legacy` (kecuali susulan `ARREARS`).

### Persetujuan

Toolset ini tidak memakai antrian `ApprovalRequest`. Pengamanannya berlapis:
- Izin modul: `coa`, `journal`, `fixed_assets`, `settings` (edit). Default hanya Admin untuk `coa` dan `settings`; Accountant bisa `journal` dan `fixed_assets`.
- Capability `doc.cancel` (default Admin dan Akuntan) untuk `coa_delete`, `fy_close_checklist`, `fy_month_check` (ditambah izin lihat Jurnal), `fy_close`, `fy_reopen`, `tax_delete_config`.
- Capability `period.lock` (default hanya Admin) untuk `period_lock_set`.
- Capability `journal.control` (default hanya Admin) untuk `fa_depreciation_arrears`, `fa_confirm_legacy`, dan untuk `closedMonths=ARREARS` di `fa_create`; `doc.cancel` untuk `fa_cancel_registration`.
- `fa_import` hanya untuk super-admin (impor data, keputusan pemilik); peran lain memakai `fa_create` per aset.
- `sysacct_update` memeriksa role Admin secara eksplisit.
- `sysacct_update` mengganti seluruh pemetaan setiap peran yang dikirim (peran Kas & Bank juga): ambil daftar CASH terbaru dari `sysacct_get` tepat sebelumnya dan kirim lengkap. Untuk akun bank baru, pakai `coa_create` dengan `mapAsCash: true` (Admin): pemetaan ditambahkan tanpa melepas akun kas lain.
Lewat AIRA, tool tulis di toolset ini menunggu persetujuan manusia di level Standar; di level Langsung dijalankan langsung sebatas hak di atas.

### Jebakan umum

- **Tahun buku tidak terbuka**: posting jurnal/saldo awal ditolak ("tahun buku tidak ditemukan/ditutup"). Periksa `fy_list` lebih dulu.
- **Jurnal tidak seimbang**: total debit dan kredit harus tepat sama, tanpa toleransi sen (`JOURNAL_UNBALANCED`). Jangan memecah satu baris menjadi debit dan kredit sekaligus.
- **`je_cancel` pada jurnal otomatis** selalu ditolak (`JOURNAL_NOT_MANUAL`); gunakan pembatalan dokumen asal (faktur, pembayaran, aplikasi/offset uang muka) atau jurnal balik manual untuk jurnal lama tanpa sumber. Jurnal koreksi dari skrip perbaikan data lama ditolak dengan `JOURNAL_REPAIR_USE_UNDO`: hanya operator yang membaliknya, jangan buat jurnal baliknya.
- **`coa_update`** hanya menyimpan nomor, nama, status grup, dan aktif; tipe akun dan induk tidak dapat diubah, dan mengganti nama tidak mengubah tipe. Nomor akun yang dipetakan sebagai akun sistem tidak boleh diganti; akun grup yang masih punya anak tidak bisa dijadikan akun detail. Akun yang sudah punya transaksi tidak boleh berganti digit pertama nomor atau status grup (`ACCOUNT_STRUCTURE_LOCKED`; nomor yang masih dalam golongan yang sama boleh diganti). Menonaktifkan akun ditolak (`ACCOUNT_DEACTIVATE_BLOCKED`) bila saldo tersimpan akun neraca tidak tepat nol, akun dipetakan sebagai akun sistem, masih punya sub-akun aktif, atau masih bersaldo di buku besar. Untuk akun pendapatan/beban saldo tersimpan (jumlah sepanjang masa, termasuk tahun tertutup) tidak dipakai; yang menahan hanya saldo buku besarnya di tahun buku terbuka, jadi akun yang hanya bertransaksi di tahun tertutup boleh dinonaktifkan.
- **`coa_delete`** menolak bila ada sub-akun, pemetaan akun sistem, tautan ke item persediaan/jasa, mutasi buku besar, atau saldo bukan nol.
- **Tutup buku** mengunci tahun itu dan memindahkan labanya ke Laba Ditahan; saldo tersimpan akun pendapatan/beban (jumlah ledger sepanjang masa) tidak berubah, kolom Saldo COA untuk akun itu menampilkan tahun buku berjalan. Jangan dipanggil sebelum jurnal penyesuaian selesai. Panggil `fy_close_checklist` dulu: `fy_close` ditolak dengan `CLOSE_CHECKLIST_FAILED` selama ada butir yang memblokir (tahun sebelumnya masih terbuka, jurnal/invoice/pembayaran Draft di tahun itu, penyusutan bulan-bulan tahun itu sejak cut-over belum diposting, ledger tidak seimbang atau tidak sinkron dengan jurnal, akun sistem penutup belum dipetakan, atau aset tetap, uang jaminan, uang muka karyawan, atau hutang reimburse karyawan di Buku Besar per akhir tahun berbeda dengan registernya). Peringatan (draft lain, surat jalan belum ditagih, transaksi berulang yang belum diposting, belanja karyawan tahun itu yang dibebankan di tahun lain) tidak memblokir. Selisih ledger lama yang tercatat di baseline saat rilis tidak memblokir selama nominalnya sama; laporkan butir yang memblokir ke pengguna, jangan mencoba menutup ulang. `fy_reopen` membatalkan jurnal penutupnya (tidak memposting jurnal balik) dan wajib alasan 5-500 karakter. Ditolak dengan `FY_LATER_CLOSED` bila tahun buku sesudahnya masih ditutup (buka kembali tahun itu dulu), dan dengan `PERIOD_LOCKED` bila kunci periode mencakup tanggal akhir tahun buku (mundurkan kunci dulu).
- **Cek akhir bulan** (`fy_month_check`, `month=YYYY-MM`): jalankan sesudah semua transaksi bulan itu dicatat dan sebelum bulannya dikunci. Tool ini hanya membaca. Selesaikan butir `block` dulu, lalu bahas butir `warn` dengan pengguna: STT yang belum ditagih dan kas yang belum direkonsiliasi bisa memang menunggu dokumen dari luar. Untuk kas fisik tanpa rekening koran, cocokkan saldo dengan hitungan kas. Bila `ended=false`, bulan itu belum selesai dan jatuh tempo yang belum tiba ikut tampil. `count` yang lebih besar dari jumlah `items` berarti masih ada butir lain: panggil lagi dengan `check=<id>`. Butir piutang, hutang, atau uang muka Customer dengan `historyOnly=true` hanya selisih di masa lalu: hari ini saldonya sudah cocok dan tutup buku tidak menolaknya. Penyebabnya riwayat lama yang tidak bisa disusun ulang (mis. refund lama yang mengurangi alokasi pembayarannya langsung), atau salah catat yang sudah dikoreksi di bulan sesudahnya. Sebutkan ke pengguna, jangan dikoreksi. Selisih yang tidak dijelaskan dokumen dilaporkan ke pengguna, jangan ditutup dengan jurnal tebakan.
- **Aturan bulan penyusutan** (tunggal, bulk, dan dry-run sama): bulan di tahun terbuka diposting urut, bulan lebih awal yang bisa diposting tetapi belum diposting menahan berikutnya (`DEPRECIATION_NOT_NEXT` menyebut bulannya). Bulan yang terkunci di tahun terbuka dijurnal di hari pertama periode terbuka dengan narasi periode asal; bila tahun itu terkunci sampai akhir tahun, posting ditolak `PERIOD_LOCKED` sampai kunci dimundurkan, tanpa menahan bulan di tahun berikutnya (tutup buku tahun itu tetap menunggu). Bulan di tahun buku tertutup atau tanpa tahun buku dilewati (`DEPRECIATION_PERIOD_CLOSED`) dan tidak menahan bulan berikutnya. Bulan sebelum tanggal cut-over saldo awal di tahun yang masih terbuka juga dilewati (`DEPRECIATION_MAY_BE_IN_OPENING`), tanpa menahan bulan berikutnya maupun tutup buku tahunnya. Bulan yang belum tiba tidak bisa diposting. Bulk hanya untuk aset Active; baris yang tertahan ada di `skippedItems` beserta alasannya, sisanya tetap diposting.
- **`fa_depreciation_arrears`** butuh capability `journal.control` dan alasan; hanya untuk bulan di tahun tertutup, tanpa tahun buku, atau sebelum tanggal cut-over saldo awal. Jangan dipakai untuk bulan yang masih bisa diposting biasa (`DEPRECIATION_NOT_ARREARS`). Bulan sebelum tahun buku pertama atau sebelum cut-over biasanya sudah termasuk akumulasi penyusutan di saldo awal, jadi menyusulkannya mencatat akumulasi dua kali: permintaan dijawab `DEPRECIATION_MAY_BE_IN_OPENING` sampai `confirmNotInOpening=true`. Minta pengguna memeriksa saldo awal akun akumulasi dulu; jangan mengisi konfirmasi itu sendiri. Baris susulan bisa dibatalkan (`fa_depreciation_cancel`) tanpa membatalkan bulan sesudahnya.
- **`fa_confirm_legacy`** mengubah nilai buku tanpa jurnal, dan akumulasi awal yang salah membuat laba/rugi pelepasan salah sebesar itu. Angkanya dari akuntan atau pengguna, tanpa bulan yang sudah diposting dari jadwal aset itu; jangan mencoba-coba angka sampai `OPENING_EXCEEDS_LEDGER` hilang.
- **`fa_cancel_registration`** tidak bisa dikembalikan; hanya untuk salah ketik, bukan untuk aset yang dijual atau rusak.
- **`fa_dispose`**: tanyakan tanggal, jenis (`SALE`, `SCRAP`, `LOST`), nilai jual **tanpa PPN**, dan akun penerimanya; jangan mengisi 0 atau hari ini sendiri, karena nilai 0 memposting seluruh nilai buku sebagai rugi. Jual kredit masuk Piutang Lain-lain (1.2.4), bukan Piutang Usaha. PPN Keluaran (Pasal 16D) dan PPh final tanah/bangunan tidak dihitung; bila terutang, dijurnal terpisah. `SCRAP` dan `LOST` wajib keterangan. Ditolak bila penyusutan sesudah tanggal lepas sudah diposting (`DISPOSAL_BEFORE_POSTED_DEPRECIATION`) atau aset lama belum dipastikan (`ASSET_LEGACY_UNCONFIRMED`). `DISPOSAL_HAS_ARREARS` (409): ada bulan yang tidak pernah dibebankan; tunjukkan nilainya, tawarkan `fa_depreciation_arrears`, dan isi `acknowledgeUnposted=true` hanya bila pengguna setuju nilainya masuk laba/rugi.
- **`fa_dispose_cancel`** mem-void jurnal pelepasan dan mengaktifkan aset lagi; penyusutan yang ikut diposting tetap. Pelepasan lama tanpa jurnal tidak bisa dibatalkan (`DISPOSAL_JOURNAL_MISSING`); asetnya disebut di pesan `hc_run` (`Fixed Assets vs GL`), dan nilainya yang masih di buku besar tampil di baris `legacyDisposed`. Pelepasan lama yang dijurnal susulan juga tidak bisa dibatalkan di sini (`DISPOSAL_IS_CATCH_UP`; koreksi nilainya dengan jurnal manual).
- **`sysacct_update`** mengubah akun DR/CR semua posting otomatis berikutnya; salah petakan berarti pembukuan salah di seluruh modul.
- **Hak baca data acuan**: `coa_reference`, `fy_list`, `tax_get_config`, `sysacct_get`, dan `payreqtype_list` terbuka bagi semua pengguna AIRA; tool tulisnya tetap dibatasi. Saldo tidak ikut terbuka: `coa_list`, `coa_flat`, dan `coa_get_opening` butuh izin lihat `coa`, dan `formerResidues` di `sysacct_get` hanya ada bagi pemegang izin lihat `coa` atau `settings`. Laporan pajak (`tax_report`) butuh izin lihat Laporan.

### Peta istilah

| Istilah bisnis | Kode / field |
|----------------|--------------|
| Bagan akun, COA | `Account`, `accountNumber`, `rootType`, `isGroup` |
| Jurnal umum / JV | `JournalEntry`, `entryNumber` `JV-…`, status `Submitted`/`Cancelled` |
| Buku besar | `AccountingLedgerEntry` (ledger tak-terhapus) |
| Saldo awal | Jurnal `JV-…` bersumber OPENING bertanggal cut-over (jurnal lama `OB-…`), akun sistem `OPENING_EQUITY` (3.1) |
| Tahun buku, periode | `FiscalYear`, `isClosed`, `getOpenFiscalYear` |
| Tutup buku | Jurnal `CLOSE-<nama>`, `RETAINED_EARNINGS` (3.2), `CURRENT_PROFIT` (3.4) |
| Akun sistem | `SystemAccountMapping`, peran akun (role) |
| PPN keluaran / masukan, PPh | `TaxConfig.type` = `sales` / `purchase` / `withholding` |
| Aset tetap | `FixedAsset`, `FA-YYYYMM-NNNN` (lama: `FA-NNNN`), `status` Active/Disposed |
| Penyusutan | `DepreciationEntry`, jurnal `DEP-YYYYMM-NNNN` (lama: `DEP-NNNNNN`), `isPosted` |
| Akumulasi penyusutan, nilai buku | `accumulatedDepreciation`, `bookValue` |
| Backfill HPP | `CogsBackfillQueue` (Pending / PartiallySettled / Settled) |
| WAC / HPP | Harga rata-rata tertimbang / Harga Pokok Penjualan (akun 5) |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`coa_create`](#coa_create) | write | tidak | `POST /api/coa` |
| [`coa_delete`](#coa_delete) | critical | tidak | `DELETE /api/coa/:id` |
| [`coa_flat`](#coa_flat) | read | - | `GET /api/coa/flat` |
| [`coa_get_opening`](#coa_get_opening) | read | - | `GET /api/coa/:id/opening` |
| [`coa_list`](#coa_list) | read | - | `GET /api/coa` |
| [`coa_reference`](#coa_reference) | read | - | `GET /api/coa/reference` |
| [`coa_set_balance`](#coa_set_balance) | critical | tidak | `PATCH /api/coa/:id/balance` |
| [`coa_update`](#coa_update) | write | tidak | `PUT /api/coa/:id` |
| [`cogs_backfill_list`](#cogs_backfill_list) | read | - | `GET /api/cogs-backfill` |
| [`cogs_backfill_summary`](#cogs_backfill_summary) | read | - | `GET /api/cogs-backfill/summary` |
| [`fa_cancel_registration`](#fa_cancel_registration) | critical | tidak | `POST /api/fixed-assets/:id/cancel-registration` |
| [`fa_categories`](#fa_categories) | read | - | `GET /api/fixed-assets/categories` |
| [`fa_confirm_legacy`](#fa_confirm_legacy) | critical | tidak | `POST /api/fixed-assets/:id/confirm-legacy` |
| [`fa_create`](#fa_create) | critical | tidak | `POST /api/fixed-assets` |
| [`fa_depreciate`](#fa_depreciate) | critical | tidak | `POST /api/fixed-assets/:id/depreciate` |
| [`fa_depreciate_bulk`](#fa_depreciate_bulk) | critical | tidak | `POST /api/fixed-assets/depreciate-bulk` |
| [`fa_depreciation_arrears`](#fa_depreciation_arrears) | critical | tidak | `POST /api/fixed-assets/:id/depreciation/arrears` |
| [`fa_depreciation_cancel`](#fa_depreciation_cancel) | critical | tidak | `POST /api/fixed-assets/:id/depreciation/:entryId/cancel` |
| [`fa_dispose`](#fa_dispose) | critical | tidak | `POST /api/fixed-assets/:id/dispose` |
| [`fa_dispose_cancel`](#fa_dispose_cancel) | critical | tidak | `POST /api/fixed-assets/:id/dispose/cancel` |
| [`fa_dispose_preview`](#fa_dispose_preview) | read | - | `GET /api/fixed-assets/:id/dispose/preview` |
| [`fa_get`](#fa_get) | read | - | `GET /api/fixed-assets/:id` |
| [`fa_import`](#fa_import) | critical | tidak | `POST /api/fixed-assets/import` |
| [`fa_list`](#fa_list) | read | - | `GET /api/fixed-assets` |
| [`fa_summary_by_category`](#fa_summary_by_category) | read | - | `GET /api/fixed-assets/summary/by-category` |
| [`fa_update`](#fa_update) | write | tidak | `PUT /api/fixed-assets/:id` |
| [`fy_close`](#fy_close) | critical | tidak | `POST /api/fiscal-years/:id/close` |
| [`fy_close_checklist`](#fy_close_checklist) | read | - | `GET /api/fiscal-years/:id/close-checklist` |
| [`fy_create`](#fy_create) | write | tidak | `POST /api/fiscal-years` |
| [`fy_list`](#fy_list) | read | - | `GET /api/fiscal-years` |
| [`fy_month_check`](#fy_month_check) | read | - | `GET /api/fiscal-years/month-check` |
| [`fy_reopen`](#fy_reopen) | critical | tidak | `POST /api/fiscal-years/:id/reopen` |
| [`je_cancel`](#je_cancel) | critical | tidak | `PATCH /api/journals/:id/cancel` |
| [`je_create`](#je_create) | critical | tidak | `POST /api/journals` |
| [`je_get`](#je_get) | read | - | `GET /api/journals/:id` |
| [`je_list`](#je_list) | read | - | `GET /api/journals` |
| [`period_lock_get`](#period_lock_get) | read | - | `GET /api/period-lock` |
| [`period_lock_set`](#period_lock_set) | critical | tidak | `PUT /api/period-lock` |
| [`sysacct_get`](#sysacct_get) | read | - | `GET /api/system-accounts` |
| [`sysacct_sweep`](#sysacct_sweep) | critical | tidak | `POST /api/system-accounts/:role/sweep` |
| [`sysacct_update`](#sysacct_update) | critical | tidak | `PUT /api/system-accounts` |
| [`tax_create_config`](#tax_create_config) | write | tidak | `POST /api/tax/config` |
| [`tax_delete_config`](#tax_delete_config) | critical | tidak | `DELETE /api/tax/config/:id` |
| [`tax_get_config`](#tax_get_config) | read | - | `GET /api/tax/config` |
| [`tax_report`](#tax_report) | read | - | `GET /api/tax/report` |
| [`tax_update_config`](#tax_update_config) | write | tidak | `PUT /api/tax/config/:id` |

## Rincian tool

### coa_create

**Ringkasan:** Membuat akun baru di bagan akun (akun detail atau akun grup). Nomor akun harus angka bertitik dengan digit pertama 1-8; rootType/accountType diturunkan dari digit pertama (1 aset, 2 kewajiban, 3 ekuitas, 4 dan 7 pendapatan, 5, 6, dan 8 beban) dan boleh dikosongkan; nilai yang berbeda ditolak 400. Bila parentId diisi, induk harus akun grup bertipe sama dan nomor akun baru harus diawali nomor induk. reportGroup dan cashFlowCategory (atribut penyajian laporan) opsional: kosongkan agar mewarisi akun induk.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `coa` / `edit`)
- **Handler:** `POST /api/coa` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `accountNumber` | body | `string` | ya | Nomor akun unik, angka bertitik dengan digit pertama 1-8 (mis. 1.1.6). Digit pertama menentukan golongan. |
| `name` | body | `string` | ya | Nama akun. |
| `accountType` | body | enum: `ASSET`, `LIABILITY`, `EQUITY`, `REVENUE`, `EXPENSE` | tidak | Opsional; diturunkan dari digit pertama nomor akun. Nilai yang berbeda ditolak 400 (ACCOUNT_TYPE_MISMATCH). |
| `rootType` | body | enum: `ASSET`, `LIABILITY`, `EQUITY`, `REVENUE`, `EXPENSE` | tidak | Opsional; diturunkan dari digit pertama nomor akun. Nilai yang berbeda ditolak 400 (ACCOUNT_TYPE_MISMATCH). |
| `parentId` | body | `string` | tidak | ID akun induk (harus akun grup bertipe sama) atau null untuk akun akar. |
| `isGroup` | body | `boolean` | tidak | true = akun grup (tidak boleh dijurnal langsung). |
| `currency` | body | enum: `IDR` | tidak | Hanya 'IDR': pembukuan hanya rupiah, nilai lain ditolak 400. Boleh dikosongkan (akun selalu IDR). |
| `mapAsCash` | body | `boolean` | tidak | Hanya Admin. true = akun baru sekaligus dipetakan ke peran Kas & Bank (CASH) di Akun Sistem, ditambahkan di samping akun kas yang sudah dipetakan (tidak ada yang dilepas), dalam transaksi yang sama. Kas/bank = akun yang dipetakan CASH per id, bukan nomor 1.1.x. |
| `reportGroup` | body | enum: `CURRENT_ASSET`, `NON_CURRENT_ASSET`, `CURRENT_LIABILITY`, `NON_CURRENT_LIABILITY`, `EQUITY`, `REVENUE`, `COGS`, `OPERATING_EXPENSE`, `OTHER_INCOME`, `OTHER_EXPENSE`, `FINANCE_COST`, `INCOME_TAX` | tidak | Kelompok penyajian laporan (E2-R22): ASSET -> CURRENT_ASSET/NON_CURRENT_ASSET, LIABILITY -> CURRENT_LIABILITY/NON_CURRENT_LIABILITY, EQUITY -> EQUITY, REVENUE -> REVENUE/OTHER_INCOME, EXPENSE -> COGS/OPERATING_EXPENSE/OTHER_EXPENSE/FINANCE_COST/INCOME_TAX. null/kosong = mewarisi akun induk (nilai efektif dan sumbernya ada di coa_list reportAttributes). Nilai yang tidak cocok dengan tipe akun ditolak 400 (ACCOUNT_REPORT_GROUP_MISMATCH). |
| `cashFlowCategory` | body | enum: `CASH`, `OPERATING`, `INVESTING`, `FINANCING`, `NON_CASH` | tidak | Kategori arus kas akun lawan kas (E2-R22): CASH (hanya akun Aset), OPERATING, INVESTING, FINANCING, NON_CASH. null/kosong = mewarisi akun induk. CASH di akun non-Aset ditolak 400 (ACCOUNT_CASH_FLOW_MISMATCH). Bukan definisi akun kas: akun kas tetap akun yang dipetakan ke Akun Sistem CASH. |

**Contoh pemanggilan**

```json
{
  "tool": "coa_create",
  "args": {
    "accountNumber": "<accountNumber>",
    "name": "<name>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat akun <accountNumber> - <name> ({accountType})?"
}
```

**Isi hasil:** Akun yang dibuat (id, accountNumber, name, tipe, parentId).

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya menambah master akun (saldo awal 0). Dengan mapAsCash akun ikut menjadi Kas & Bank: Pembayaran, Pengajuan Pembayaran, Buku Kas, rekonsiliasi, uang jaminan, refund uang muka, Buku Kas & Bank, laporan harian, arus kas, dan KPI kas memperlakukannya sebagai kas.

**Teks konfirmasi:** Buat akun {accountNumber} - {name} ({accountType})?

**Prasyarat**

- Nomor akun belum dipakai akun lain.

**Error umum**

- 409: Nomor akun sudah digunakan.
- 400 ACCOUNT_NUMBER_FORMAT: nomor akun bukan angka bertitik dengan digit pertama 1-8.
- 400 ACCOUNT_TYPE_MISMATCH: rootType/accountType berbeda dari digit pertama nomor akun.
- 400 ACCOUNT_PARENT_NOT_FOUND: akun induk tidak ditemukan.
- 400 ACCOUNT_PARENT_NOT_GROUP: induk bukan akun grup.
- 400 ACCOUNT_PARENT_MISMATCH: tipe induk berbeda atau nomor tidak diawali nomor induk.
- 400: Pembukuan hanya rupiah: mata uang akun harus IDR.
- 400 ACCOUNT_REPORT_GROUP_MISMATCH: reportGroup tidak cocok dengan tipe akun.
- 400 ACCOUNT_CASH_FLOW_MISMATCH: cashFlowCategory CASH pada akun selain Aset.
- 403 (mapAsCash): hanya Admin yang dapat mengubah konfigurasi akun sistem; akun tidak dibuat.
- 400 ACCOUNT_GROUP / ACCOUNT_ROOT_TYPE (mapAsCash): akun grup atau bukan ASSET tidak bisa menjadi Kas & Bank; akun tidak dibuat.

**Tool terkait:** [`coa_update`](#coa_update), [`coa_flat`](#coa_flat), [`sysacct_get`](#sysacct_get)

### coa_delete

**Ringkasan:** Menghapus akun COA yang aman dihapus: tanpa sub-akun, tidak dipetakan sebagai Akun Sistem, tidak tertaut ke item persediaan/jasa, dan tidak punya mutasi buku besar, dan bersaldo nol.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `coa` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/coa/:id` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "coa_delete",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "HAPUS permanen akun <id> dari bagan akun?"
}
```

**Isi hasil:** Konfirmasi penghapusan.

**Efek pembukuan/stok:** Tidak ada jurnal; menghapus master akun secara permanen (tidak dapat dibatalkan).

**Teks konfirmasi:** HAPUS permanen akun {id} dari bagan akun?

**Prasyarat**

- Capability doc.cancel.
- Akun tidak punya transaksi dan saldo 0.

**Error umum**

- 400: masih punya sub-akun / dipakai Akun Sistem / tertaut item / punya transaksi

**Tool terkait:** [`coa_update`](#coa_update)

### coa_flat

**Ringkasan:** Daftar akun AKTIF datar (id, nomor, nama, tipe, isGroup) untuk dropdown/pencarian akun. Gunakan untuk mencari accountId sebelum membuat jurnal atau pengajuan. rule=purchase_line hanya mengembalikan akun yang boleh dipakai baris jasa/biaya Invoice pembelian (akun beban detail aktif atau akun Biaya Dibayar Dimuka; bukan akun kontrol, pajak, aset tetap, uang jaminan, uang muka karyawan, atau kelompok Persediaan). rule=purchase_asset_line: akun aset tetap detail aktif (dipetakan ke peran Aset Tetap di Akun Sistem) untuk baris Invoice pembelian yang membeli aset; tidak untuk biayaLain. rule=sales_line: akun pendapatan detail aktif (baris Invoice penjualan dan item layanan); bukan akun kontrol atau pajak. rule=payment_split: akun Kas & Bank (yang dipetakan di Akun Sistem) atau akun beban/pendapatan detail aktif untuk split pembayaran; bukan akun kontrol atau pajak. rule=payment_split_receive: sama dengan payment_split ditambah akun PPh 23 dipotong Customer (1.5.4), untuk split penerimaan (Receive). rule=cash_book: akun lawan Buku Kas; akun kontrol dan akun di kelompok Persediaan tidak pernah muncul, akun pajak hanya bagi pemegang hak journal.control. rule=payment_account: hanya akun Kas & Bank detail aktif yang dipetakan di Akun Sistem, untuk accountId pay_record (semua jenis, termasuk uang muka dan refund). rule=disposal_proceeds: akun hasil pelepasan aset tetap; akun aset detail aktif seperti Kas & Bank atau Piutang Lain-lain, bukan akun kontrol, Cadangan Kerugian Piutang, pajak (termasuk PPh dibayar di muka 1.5.4/1.5.5), persediaan, atau register (aset tetap, akumulasi, uang jaminan, uang muka karyawan, dan akun lain yang dipakai aset tetap mana pun).  rule=asset_acquisition_counter: akun lawan jurnal perolehan aset tetap (fa_create NEW_JOURNAL): akun Kas & Bank atau akun hutang detail aktif; bukan akun kontrol, pajak, atau hutang reimburse karyawan. rule=disposal_proceeds: akun hasil pelepasan aset tetap; akun aset detail aktif seperti Kas & Bank atau Piutang Lain-lain, bukan akun kontrol, Cadangan Kerugian Piutang, pajak (termasuk PPh dibayar di muka 1.5.4/1.5.5), persediaan, atau register (aset tetap, akumulasi, uang jaminan, uang muka karyawan, dan akun lain yang dipakai aset tetap mana pun).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `coa` / `view`)
- **Catatan akses:** GET data referensi terbuka bagi semua user login (requireWrite). Lewat AIRA butuh izin lihat modul coa: jawabannya memuat saldo akun. Tanpa izin itu pakai coa_reference (daftar akun tanpa saldo).
- **Handler:** `GET /api/coa/flat` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `rule` | query | enum: `purchase_line`, `sales_line`, `payment_split`, `payment_split_receive`, `cash_book`, `payment_account`, `disposal_proceeds`, `stock_offset`, `asset_acquisition_counter`, `purchase_asset_line`, `manual_journal` | tidak | Opsional: saring ke akun yang diterima aturan posting itu. purchase_line = akun baris jasa/biaya Invoice pembelian; purchase_asset_line = akun baris Invoice pembelian yang membeli aset tetap; sales_line = akun pendapatan baris Invoice penjualan; payment_split = akun split pembayaran; payment_split_receive = akun split penerimaan dari Customer (payment_split ditambah akun PPh 23 dipotong 1.5.4); cash_book = akun lawan Buku Kas (menurut hak pengguna); manual_journal = akun baris jurnal manual (menurut hak pengguna; baris ke akun dengan partyRole tetap butuh partyId); payment_account = akun Kas & Bank untuk accountId pembayaran; disposal_proceeds = akun penerima hasil pelepasan aset tetap; asset_acquisition_counter = akun lawan perolehan aset tetap; disposal_proceeds = akun penerima hasil pelepasan aset tetap; stock_offset = akun lawan gerakan stok manual. Nilai lain ditolak 400. |

**Contoh pemanggilan**

```json
{
  "tool": "coa_flat",
  "args": {
    "rule": "purchase_line"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array akun aktif tanpa hierarki; tiap akun: id, accountNumber, name, accountType, rootType>"
}
```

**Isi hasil:** Array akun aktif tanpa hierarki; tiap akun: id, accountNumber, name, accountType, rootType, isGroup, isActive, balance, partyRole (AR/AP/CUSTOMER_DEPOSIT/VENDOR_DEPOSIT atau null: baris jurnal manual di akun ber-partyRole wajib partyId, akun lain menolak partyId).

**Tool terkait:** [`coa_list`](#coa_list), [`coa_reference`](#coa_reference), [`je_create`](#je_create)

### coa_get_opening

**Ringkasan:** Membaca saldo awal akun neraca: saldo awal tercatat (jurnal saldo awal berkunci + buku besar sebelum cut-over), tanggal cut-over, daftar jurnal saldo awal, jurnal saldo awal lama tanpa kunci, dan apakah akun bisa diubah lewat coa_set_balance. Gunakan sebelum coa_set_balance; tidak menulis apa pun.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `coa` / `view`)
- **Catatan akses:** GET data referensi terbuka bagi semua user login (requireWrite). Lewat AIRA butuh izin lihat modul coa: jawabannya memuat saldo akun. Tanpa izin itu pakai coa_reference (daftar akun tanpa saldo).
- **Handler:** `GET /api/coa/:id/opening` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID akun. |

**Contoh pemanggilan**

```json
{
  "tool": "coa_get_opening",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<cutoverDate (YYYY-MM-DD) dan cutoverStored (false = turunan dari awal tahun buku terbuka p>"
}
```

**Isi hasil:** cutoverDate (YYYY-MM-DD) dan cutoverStored (false = turunan dari awal tahun buku terbuka paling awal, belum tersimpan); amount = saldo awal di sisi normal akun pada tanggal cut-over (jurnal saldo awal berkunci ditambah saldo buku besar sebelum cut-over dan setoran modal awal hari itu; null bila nol dan belum ada jurnal berkunci) — pakai nilai ini sebagai dasar sebelum coa_set_balance; journals = jurnal saldo awal berkunci aktif {id, entryNumber, date, amount}; legacyJournals = jurnal saldo awal lama tanpa kunci (akuntan menentukannya lewat audit saldo awal sebelum saldo awal diubah); sameDayOpeningEquity = nomor jurnal lain pada hari cut-over yang melawan Ekuitas Saldo Awal dan sudah dihitung sebagai dasar; editable false bila reason berisi ACCOUNT_GROUP, ACCOUNT_INACTIVE, ACCOUNT_ROOT_TYPE, ACCOUNT_CONTROL, OPENING_ACCOUNT_KIND atau OPENING_LEGACY_REVIEW. Periode tertutup/terkunci baru ditolak saat coa_set_balance.

**Error umum**

- 404: akun tidak ditemukan
- 400: tidak ada tahun buku terbuka dan tanggal cut-over belum tersimpan (FISCAL_YEAR_MISSING)

**Tool terkait:** [`coa_set_balance`](#coa_set_balance), [`coa_flat`](#coa_flat)

### coa_list

**Ringkasan:** Bagan akun (COA) dalam bentuk pohon bertingkat (children) terurut nomor akun, termasuk akun nonaktif, saldo tersimpan tiap akun, dan untuk akun pendapatan/beban saldo tahun buku berjalan dari buku besar (periodBalance).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `coa` / `view`)
- **Catatan akses:** GET data referensi terbuka bagi semua user login (requireWrite). Lewat AIRA butuh izin lihat modul coa: jawabannya memuat saldo akun. Tanpa izin itu pakai coa_reference (daftar akun tanpa saldo).
- **Handler:** `GET /api/coa` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "coa_list",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array akar pohon; tiap node: id, accountNumber, name, accountType, rootType, isGroup, isAc>"
}
```

**Isi hasil:** Array akar pohon; tiap node: id, accountNumber, name, accountType, rootType, isGroup, isActive, balance, periodBalance, periodYearName, periodApplies, reportGroup, cashFlowCategory, reportAttributes, children[]. reportGroup/cashFlowCategory = nilai tersimpan (null = mewarisi induk); reportAttributes = nilai efektif {reportGroup, cashFlowCategory}, masing-masing {value, source: OWN | INHERITED | PATTERN | null, from: nomor akun asal nilai (nomor pola seed untuk PATTERN)}; value null = belum diklasifikasi. periodApplies = true pada akun pendapatan/beban dan CURRENT_PROFIT. periodBalance = saldo tahun buku berjalan dari buku besar untuk akun pendapatan/beban dan laba tahun berjalan untuk akun CURRENT_PROFIT; null untuk akun neraca lain, dan null (dengan periodApplies true) bila tidak ada tahun buku berjalan: saldo tersimpan akun CURRENT_PROFIT bukan laba berjalan.

**Tool terkait:** [`coa_flat`](#coa_flat), [`coa_create`](#coa_create)

### coa_reference

**Ringkasan:** Daftar akun AKTIF tanpa saldo (id, nomor, nama, tipe, isGroup) untuk mencari accountId, bagi semua pengguna AIRA. Dengan izin lihat Bagan Akun, coa_flat memberi daftar yang sama beserta saldonya. rule menyaring ke akun yang diterima satu aturan posting, sama dengan coa_flat.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `coa` / `view`)
- **Catatan akses:** Terbuka untuk semua pengguna AIRA tanpa izin modul di atas, seperti rutenya untuk semua user login.
- **Handler:** `GET /api/coa/reference` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `rule` | query | enum: `purchase_line`, `sales_line`, `payment_split`, `payment_split_receive`, `cash_book`, `payment_account`, `disposal_proceeds`, `stock_offset`, `asset_acquisition_counter`, `purchase_asset_line`, `manual_journal` | tidak | Opsional: saring ke akun yang diterima aturan posting itu. purchase_line = akun baris jasa/biaya Invoice pembelian; purchase_asset_line = akun baris Invoice pembelian yang membeli aset tetap; sales_line = akun pendapatan baris Invoice penjualan; payment_split = akun split pembayaran; payment_split_receive = akun split penerimaan dari Customer (payment_split ditambah akun PPh 23 dipotong 1.5.4); cash_book = akun lawan Buku Kas (menurut hak pengguna); manual_journal = akun baris jurnal manual (menurut hak pengguna; baris ke akun dengan partyRole tetap butuh partyId); payment_account = akun Kas & Bank untuk accountId pembayaran; disposal_proceeds = akun penerima hasil pelepasan aset tetap; asset_acquisition_counter = akun lawan perolehan aset tetap; disposal_proceeds = akun penerima hasil pelepasan aset tetap; stock_offset = akun lawan gerakan stok manual. Nilai lain ditolak 400. |

**Contoh pemanggilan**

```json
{
  "tool": "coa_reference",
  "args": {
    "rule": "purchase_line"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array akun aktif tanpa hierarki dan tanpa angka; tiap akun: id, accountNumber, name, accou>"
}
```

**Isi hasil:** Array akun aktif tanpa hierarki dan tanpa angka; tiap akun: id, accountNumber, name, accountType, rootType, isGroup, partyRole (AR/AP/CUSTOMER_DEPOSIT/VENDOR_DEPOSIT atau null).

**Tool terkait:** [`coa_flat`](#coa_flat), [`sysacct_get`](#sysacct_get)

### coa_set_balance

**Ringkasan:** Menetapkan saldo awal akun neraca (aset, kewajiban, ekuitas) per tanggal cut-over. balance = saldo akun pada tanggal cut-over di sisi normalnya (negatif untuk akun kontra). Selisih terhadap buku besar sebelum tanggal cut-over (ditambah saldo awal yang sudah tercatat dengan cara lain pada hari itu, mis. setoran modal berlawanan 3.1) diposting sebagai satu jurnal saldo awal berlawanan dengan Ekuitas Saldo Awal (3.1). Saldo awal piutang, hutang, dan uang muka diisi per pihak; persediaan lewat impor stok awal.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `coa` / `edit`)
- **Handler:** `PATCH /api/coa/:id/balance` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID akun detail neraca (bukan grup, bukan akun kontrol, bukan 3.1/3.4). |
| `balance` | body | `number` | ya | Saldo akun pada tanggal cut-over (rupiah, paling banyak 2 desimal; bukan selisih). Negatif untuk saldo kontra. |
| `asOfDate` | body | `date` | tidak | Opsional, YYYY-MM-DD. Harus sama dengan tanggal cut-over; kosongkan untuk memakai tanggal cut-over. |

**Contoh pemanggilan**

```json
{
  "tool": "coa_set_balance",
  "args": {
    "id": "<id>",
    "balance": 1
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Set saldo awal akun <id> per tanggal cut-over menjadi 1? Selisih terhadap buku besar sebelum cut-over diposting ke Ekuitas Saldo Awal (3.1); jurnal saldo awal berkunci yang lama diganti."
}
```

**Isi hasil:** Akun terbaru + opening { asOfDate (tanggal cut-over), action posted|replaced|cancelled|unchanged, journalNumber, cancelled (nomor jurnal saldo awal lama yang dibatalkan) }.

**Efek pembukuan/stok:** Satu jurnal JV- bersumber OPENING (kunci per akun) bertanggal cut-over: selisih = balance − saldo buku besar sebelum cut-over. Akun ASET selisih>0 → DR akun / CR 3.1 (selisih<0 sebaliknya); KEWAJIBAN/EKUITAS selisih>0 → CR akun / DR 3.1. Bila sudah ada jurnal saldo awal berkunci untuk akun ini, jurnal itu dibatalkan (void) dulu lalu diganti; nilai yang sama tidak menulis apa pun (unchanged). Jurnal saldo awal lama tanpa kunci tidak pernah dibatalkan otomatis; tanggal cut-over tersimpan saat saldo awal pertama diposting.

**Teks konfirmasi:** Set saldo awal akun {id} per tanggal cut-over menjadi {balance}? Selisih terhadap buku besar sebelum cut-over diposting ke Ekuitas Saldo Awal (3.1); jurnal saldo awal berkunci yang lama diganti.

**Prasyarat**

- Ada tahun buku terbuka (tanggal cut-over = awal tahun buku terbuka paling awal bila belum tersimpan).
- Akun detail aktif bertipe aset, kewajiban, atau ekuitas; bukan akun kontrol (piutang, hutang, uang muka, hutang belum ditagih, persediaan) dan bukan 3.1/3.4.
- Akun tidak punya jurnal saldo awal lama tanpa kunci (jalankan audit saldo awal dulu).
- Akun sistem OPENING_EQUITY terpetakan.

**Error umum**

- 400: akun grup, tidak aktif, pendapatan/beban, atau akun kontrol/persediaan (ACCOUNT_GROUP, ACCOUNT_INACTIVE, ACCOUNT_ROOT_TYPE, ACCOUNT_CONTROL)
- 400: akun Ekuitas Saldo Awal atau Laba Tahun Berjalan (OPENING_ACCOUNT_KIND)
- 400: asOfDate bukan tanggal cut-over (OPENING_DATE_MISMATCH)
- 400: masih ada jurnal saldo awal lama tanpa kunci (OPENING_LEGACY_REVIEW)
- 400: saldo Uang Muka Karyawan diturunkan sampai kurang dari kasbon yang terdaftar per karyawan (ADVANCE_OPENING_UNCOVERED); saldo awal kasbon karyawannya dibatalkan dulu oleh manusia
- 400: tahun buku tanggal cut-over tertutup (PERIOD_CLOSED) atau bulannya terkunci (PERIOD_LOCKED); AIRA tidak dapat menembus kunci periode
- 400: tidak ada tahun buku terbuka (FISCAL_YEAR_MISSING)
- 400: balance bukan angka dengan paling banyak 2 desimal

**Tool terkait:** [`coa_flat`](#coa_flat), [`je_list`](#je_list)

### coa_update

**Ringkasan:** Mengubah akun: nomor akun, nama, status grup, atau aktif/nonaktif. accountType, rootType, dan parentId tidak dapat diubah (diabaikan). Mengganti nama tidak mengubah tipe akun. Akun yang sudah punya transaksi tidak boleh berganti digit pertama nomor maupun status grup (ACCOUNT_STRUCTURE_LOCKED); akun tanpa transaksi yang digit pertamanya berubah diturunkan ulang tipenya; akun yang punya sub-akun tidak boleh berganti nomor sama sekali. Menonaktifkan akun hanya bila bukan Akun Sistem, tanpa sub-akun aktif, dan tanpa saldo di buku besar (akun pendapatan/beban: tahun buku terbuka saja); akun neraca juga wajib bersaldo tersimpan tepat 0, sedangkan saldo tersimpan akun pendapatan/beban (sepanjang masa) tidak dipakai. currency hanya boleh 'IDR' (pembukuan hanya rupiah, nilai lain ditolak 400) dan tidak disimpan. Nomor akun yang dipetakan sebagai Akun Sistem tidak boleh diganti. reportGroup dan cashFlowCategory mengubah penyajian akun di laporan (Neraca, Laba Rugi, Arus Kas), bukan saldo; dikosongkan (argumen kosongkan) = mewarisi induk.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `coa` / `edit`)
- **Handler:** `PUT /api/coa/:id` (src/routes/coa.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `accountNumber` | body | `string` | tidak |  |
| `name` | body | `string` | tidak | Nama. |
| `isGroup` | body | `boolean` | tidak |  |
| `currency` | body | enum: `IDR` | tidak | Hanya 'IDR': pembukuan hanya rupiah, nilai lain ditolak 400. |
| `isActive` | body | `boolean` | tidak | Status aktif. |
| `reportGroup` | body | enum: `CURRENT_ASSET`, `NON_CURRENT_ASSET`, `CURRENT_LIABILITY`, `NON_CURRENT_LIABILITY`, `EQUITY`, `REVENUE`, `COGS`, `OPERATING_EXPENSE`, `OTHER_INCOME`, `OTHER_EXPENSE`, `FINANCE_COST`, `INCOME_TAX` | tidak | Kelompok penyajian laporan (E2-R22): ASSET -> CURRENT_ASSET/NON_CURRENT_ASSET, LIABILITY -> CURRENT_LIABILITY/NON_CURRENT_LIABILITY, EQUITY -> EQUITY, REVENUE -> REVENUE/OTHER_INCOME, EXPENSE -> COGS/OPERATING_EXPENSE/OTHER_EXPENSE/FINANCE_COST/INCOME_TAX. Dikosongkan = mewarisi akun induk (nilai efektif dan sumbernya ada di coa_list reportAttributes). Nilai yang tidak cocok dengan tipe akun ditolak 400 (ACCOUNT_REPORT_GROUP_MISMATCH). |
| `cashFlowCategory` | body | enum: `CASH`, `OPERATING`, `INVESTING`, `FINANCING`, `NON_CASH` | tidak | Kategori arus kas akun lawan kas (E2-R22): CASH (hanya akun Aset), OPERATING, INVESTING, FINANCING, NON_CASH. Dikosongkan = mewarisi akun induk. CASH di akun non-Aset ditolak 400 (ACCOUNT_CASH_FLOW_MISMATCH). Bukan definisi akun kas: akun kas tetap akun yang dipetakan ke Akun Sistem CASH. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["reportGroup"]`): `reportGroup`, `cashFlowCategory`

**Contoh pemanggilan**

```json
{
  "tool": "coa_update",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah akun <id>: nomor/nama/status sesuai input?"
}
```

**Isi hasil:** Akun setelah diperbarui (termasuk reportGroup dan cashFlowCategory tersimpan; null = mewarisi induk).

**Efek pembukuan/stok:** Tidak ada efek GL/stok; mengubah label/status master akun. Menonaktifkan akun menyembunyikannya dari dropdown tetapi riwayat jurnal tetap.

**Teks konfirmasi:** Ubah akun {id}: nomor/nama/status sesuai input?

**Prasyarat**

- Akun bukan akun sistem bila nomor diganti atau akun dinonaktifkan.
- Akun grup yang masih punya sub-akun tidak bisa diubah menjadi akun detail.
- Akun yang sudah punya transaksi: digit pertama nomor dan status grup terkunci.

**Error umum**

- 409: nomor akun dipakai akun lain
- 400: akun sistem tidak boleh diganti nomor
- 400 ACCOUNT_NUMBER_FORMAT: nomor akun bukan angka bertitik dengan digit pertama 1-8.
- 400 ACCOUNT_STRUCTURE_LOCKED: awalan nomor atau status grup terkunci (ada transaksi), atau nomor akun yang punya sub-akun.
- 400 ACCOUNT_HAS_CHILDREN: akun grup masih punya sub-akun.
- 400 ACCOUNT_PARENT_MISMATCH: nomor baru tidak diawali nomor induk.
- 400 ACCOUNT_DEACTIVATE_BLOCKED: saldo tidak nol, Akun Sistem, sub-akun aktif, atau saldo buku besar.
- 400 ACCOUNT_REPORT_GROUP_MISMATCH: reportGroup tidak cocok dengan tipe akun (juga nilai tersimpan saat digit pertama nomor berubah; kirim nilai baru atau null).
- 400 ACCOUNT_CASH_FLOW_MISMATCH: cashFlowCategory CASH pada akun selain Aset.
- 404: akun tidak ditemukan
- 400: Pembukuan hanya rupiah: mata uang akun harus IDR.

**Tool terkait:** [`coa_create`](#coa_create), [`coa_delete`](#coa_delete)

### cogs_backfill_list

**Ringkasan:** Antrian backfill HPP: penjualan yang terjadi saat stok/HPP belum ada sehingga HPP diposting provisional. Antrean lama ini tidak bertambah dan tidak diselesaikan otomatis lagi; sisanya dibereskan skrip perbaikan data lama atas persetujuan akuntan. Baris milik Invoice batal tidak tampil, kecuali status=Cancelled. Filter: status (default Pending & PartiallySettled), itemId, limit (maks 200).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cogs-backfill` (src/routes/cogsBackfill.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | `string` | tidak | Filter status dokumen. |
| `itemId` | query | `string` | tidak |  |
| `limit` | query | `string` | tidak | Jumlah baris per halaman. |

**Contoh pemanggilan**

```json
{
  "tool": "cogs_backfill_list",
  "args": {
    "status": "<status>",
    "itemId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: entri antrian + item + faktur + riwayat settlement }.>"
}
```

**Isi hasil:** { data: entri antrian + item + faktur + riwayat settlement }.

**Tool terkait:** [`cogs_backfill_summary`](#cogs_backfill_summary)

### cogs_backfill_summary

**Ringkasan:** Ringkasan antrian backfill HPP yang belum tuntas: jumlah entri pending dan rincian qty pending per item. Baris milik Invoice batal tidak dihitung.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cogs-backfill/summary` (src/routes/cogsBackfill.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "cogs_backfill_summary",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ pendingCount, breakdown per item }.>"
}
```

**Isi hasil:** { pendingCount, breakdown per item }.

**Tool terkait:** [`cogs_backfill_list`](#cogs_backfill_list)

### fa_cancel_registration

**Ringkasan:** Membatalkan pendaftaran aset tetap yang salah ketik (harga, akun, umur, sumber) sebelum penyusutan pertamanya diposting: status menjadi Cancelled, jurnal perolehan atau saldo awal yang dibuat pendaftarannya di-void, jadwalnya dihapus, dan tautan ke jurnal, Invoice Pembelian, serta aset EAM dilepas sehingga aset bisa didaftarkan ulang (fa_create). Jurnal yang hanya ditautkan (LINK_JOURNAL) dan Invoice Pembelian (LINK_PI) tidak dibatalkan. Tidak bisa dikembalikan. Untuk aset yang benar-benar dijual atau dibuang pakai fa_dispose. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/fixed-assets/:id/cancel-registration` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan di jejak audit dan di jurnal yang di-void. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_cancel_registration",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan pendaftaran aset <id>? Jurnal perolehan yang dibuatnya di-void dan jadwal penyusutannya dihapus. Alasan: {reason}"
}
```

**Isi hasil:** { message, id (aset), assetNumber, voidedJournal (nomor jurnal yang di-void; null bila pendaftarannya tidak membuat jurnal) }.

**Efek pembukuan/stok:** NEW_JOURNAL dan OPENING berjurnal: jurnalnya di-void (Cancelled, ledger isCancelled, saldo akun dibalik). LINK_JOURNAL, LINK_PI, OPENING alreadyInGl, dan aset lama LEGACY: tidak ada efek GL.

**Teks konfirmasi:** Batalkan pendaftaran aset {id}? Jurnal perolehan yang dibuatnya di-void dan jadwal penyusutannya dihapus. Alasan: {reason}

**Prasyarat**

- Aset berstatus Active dan belum punya bulan penyusutan terposting.
- User memiliki capability doc.cancel.

**Error umum**

- 400 FIXED_ASSET_HAS_DEPRECIATION: ada bulan penyusutan yang sudah diposting; batalkan dulu lewat fa_depreciation_cancel dari bulan terakhir
- 400 STALE_STATUS: pendaftarannya sudah dibatalkan (juga hasil klik ganda/retry)
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah dilepas
- 400 PERIOD_CLOSED / PERIOD_LOCKED: jurnal perolehannya ada di tahun buku tertutup atau periode terkunci
- 400: aset tidak ditemukan
- 403: tanpa capability doc.cancel

**Tool terkait:** [`fa_get`](#fa_get), [`fa_create`](#fa_create), [`fa_depreciation_cancel`](#fa_depreciation_cancel)

### fa_categories

**Ringkasan:** Daftar kategori aset tetap yang tersedia untuk filter/pengisian.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `fixed_assets` / `view`)
- **Handler:** `GET /api/fixed-assets/categories` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "fa_categories",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array kategori.>"
}
```

**Isi hasil:** Array kategori.

**Tool terkait:** [`fa_list`](#fa_list)

### fa_confirm_legacy

**Ringkasan:** Memastikan perolehan satu aset lama (acquisitionSource LEGACY: aset hasil impor atau yang didaftarkan sebelum ada sumber perolehan). Selama belum dipastikan, harga dan akumulasinya belum terbukti ada di buku besar. Dua cara: OPENING untuk aset yang dimiliki sebelum tanggal cut-over dan saldo awalnya sudah ada di buku besar (isi openingAccumulated); LINK_JOURNAL untuk aset yang dibeli sesudahnya (tautkan jurnal pembeliannya). Harga aset tidak dijurnal. Bulan yang sudah diposting tidak disentuh; sisa nilai yang belum disusutkan dibagi ulang ke bulan yang belum diposting, bulan terakhirnya tetap. Akumulasi awal harus dari catatan akuntan: tanyakan ke pengguna, jangan menebak atau mengisi 0 sendiri. Butuh capability journal.control.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `fixed_assets` / `edit`, capability `journal.control`)
- **Handler:** `POST /api/fixed-assets/:id/confirm-legacy` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset (dari fa_list acquisitionSource=LEGACY). |
| `acquisitionSource` | body | enum: `OPENING`, `LINK_JOURNAL` | ya | OPENING = saldo awal yang sudah ada di buku besar; LINK_JOURNAL = tautkan jurnal pembeliannya. |
| `openingAccumulated` | body | `number` | tidak | OPENING: wajib; akumulasi penyusutan sampai sehari sebelum tanggal cut-over (atau sebelum tahun terbuka paling awal bila tahun cut-over sudah ditutup), TANPA bulan yang sudah diposting dari jadwal aset ini. 0 hanya bila memang belum pernah disusutkan. LINK_JOURNAL dengan closedMonths=IN_OPENING: isi hanya bila yang dibebankan di buku besar berbeda dari jadwal. |
| `remainingMonths` | body | `number` | tidak | Sisa umur dalam bulan. Isi hanya bila masih ada nilai yang belum disusutkan tetapi jadwalnya tidak punya bulan lagi (jawaban atas OPENING_REMAINING_MONTHS_REQUIRED). |
| `acquisitionJournalEntryId` | body | `uuid` | tidak | Wajib untuk LINK_JOURNAL: ID jurnal Submitted yang mendebit akun aset itu; hanya jurnal manual, impor jurnal, Buku Kas, atau Pengajuan Dana. |
| `closedMonths` | body | enum: `IN_OPENING`, `ARREARS` | tidak | LINK_JOURNAL dengan bulan yang belum diposting di tahun buku tertutup atau sebelum cut-over: IN_OPENING = sudah dibebankan di buku besar; ARREARS = belum, langsung disusulkan. Isi hanya sebagai jawaban atas CLOSED_MONTHS_UNDECIDED, dari pengguna. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_confirm_legacy",
  "args": {
    "id": "<id>",
    "acquisitionSource": "OPENING"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Pastikan perolehan aset lama <id> sebagai OPENING (akumulasi awal {openingAccumulated}, jurnal {acquisitionJournalEntryId})?"
}
```

**Isi hasil:** { message, id (aset), assetNumber, acquisitionSource, openingAccumulated, openingAsOf, accumulatedDepreciation, bookValue, unpostedMonths }.

**Efek pembukuan/stok:** Tidak ada jurnal, kecuali LINK_JOURNAL dengan closedMonths=ARREARS: satu jurnal DEP-… per bulan seperti fa_create. Mengubah sumber perolehan, akumulasi, nilai buku, dan nilai baris jadwal yang belum diposting; baris sebelum tanggal awal dihapus. Nilai lama disimpan di jejak audit.

**Teks konfirmasi:** Pastikan perolehan aset lama {id} sebagai {acquisitionSource} (akumulasi awal {openingAccumulated}, jurnal {acquisitionJournalEntryId})?

**Prasyarat**

- Aset berstatus Active dengan acquisitionSource LEGACY.
- User memiliki capability journal.control.

**Error umum**

- 400 ASSET_NOT_LEGACY: perolehan aset ini sudah pasti
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah dilepas atau pendaftarannya dibatalkan
- 400 OPENING_EXCEEDS_LEDGER: saldo akun aset atau akumulasi yang belum terdaftar kurang dari yang diisi, sekarang atau di tanggal cut-over; aset lama lain yang belum dipastikan tidak ikut mengurangi. Periksa angkanya atau saldo awalnya
- 400 OPENING_AFTER_CUTOVER: aset diperoleh pada atau sesudah tanggal cut-over; pakai LINK_JOURNAL
- 400 OPENING_ACCUMULATED_TOO_HIGH: akumulasi awal ditambah bulan yang sudah diposting melebihi harga dikurangi nilai sisa
- 400 OPENING_REMAINING_MONTHS_REQUIRED: masih ada nilai yang belum disusutkan tetapi tidak ada bulan jadwal lagi; tanyakan sisa umurnya
- 400 LEGACY_SCHEDULE_MISSING: LINK_JOURNAL untuk aset tanpa bulan jadwal yang tersisa; batalkan pendaftarannya (fa_cancel_registration) lalu daftarkan ulang
- 400 SALVAGE_EXCEEDS_COST: nilai sisa aset lama melebihi harganya; batalkan pendaftarannya lalu daftarkan ulang
- 409 CLOSED_MONTHS_UNDECIDED: sebagian bulan yang belum diposting ada di tahun tertutup atau sebelum cut-over; tanyakan ke pengguna, lalu ulangi dengan closedMonths
- 400 CLOSED_MONTHS_NOT_APPLICABLE: closedMonths, openingAccumulated, atau remainingMonths diisi padahal tidak dipakai
- 400 ACQUISITION_JOURNAL_NOT_FOUND / ACQUISITION_JOURNAL_INACTIVE / ACQUISITION_JOURNAL_SOURCE / ACQUISITION_JOURNAL_HAS_ACCUMULATED / ACQUISITION_EXCEEDS_JOURNAL: seperti fa_create
- 400 ACQUISITION_JOURNAL_TOO_LATE: jurnalnya bertanggal sesudah penyusutan pertama aset; batalkan posting penyusutan dan pendaftarannya, lalu daftarkan ulang. Bila sebagian penyusutannya terposting di tahun tertutup, jurnal yang lebih akhir diterima sampai akhir tahun terbuka pertama; sesudah itu pembeliannya perlu dijurnal ulang dengan tanggal yang disebut pesan galat
- 400 ACCOUNT_ROLE_REQUIRED: akun aset, akumulasi, atau beban tidak dipetakan ke perannya di Akun Sistem (sysacct_get)
- 400 FISCAL_YEAR_MISSING: tidak ada tahun buku untuk tanggal cut-over (OPENING) atau tanggal perolehan (LINK_JOURNAL)
- 400 PERIOD_LOCKED: susulan ARREARS tidak bisa diposting karena periodenya terkunci
- 403: tanpa capability journal.control

**Tool terkait:** [`fa_list`](#fa_list), [`fa_get`](#fa_get), [`fa_cancel_registration`](#fa_cancel_registration), [`je_list`](#je_list)

### fa_create

**Ringkasan:** Mencatat aset tetap baru (nomor FA-YYYYMM-NNNN otomatis, menurut bulan pencatatan) dan membuat jadwal penyusutan garis lurus: satu baris per bulan sepanjang masa manfaat, mulai bulan sesudah tanggal perolehan (juga untuk tanggal 29-31); sisa pembulatan di bulan terakhir. Nilai sisa sama dengan harga perolehan = tanpa jadwal. Aset tanpa penyusutan (tanah): depreciationMethod none, tanpa umur dan tanpa akun penyusutan. acquisitionSource wajib: NEW_JOURNAL memposting jurnal perolehan (Dr akun aset / Cr counterAccountId) bertanggal perolehan; LINK_JOURNAL menautkan jurnal pembelian yang sudah diposting (acquisitionJournalEntryId) tanpa jurnal baru; LINK_PI menautkan Invoice Pembelian yang barisnya memakai akun aset itu (acquisitionPurchaseInvoiceId), juga tanpa jurnal baru; OPENING untuk aset yang sudah dimiliki sebelum tanggal cut-over: jurnal saldo awal di tanggal cut-over, atau tanpa jurnal bila alreadyInGl=true (harga dan akumulasinya sudah ada di buku besar), dan jadwal mulai bulan cut-over. Jangan pakai NEW_JOURNAL bila pembeliannya sudah dijurnal atau ada di Invoice Pembelian, dan jangan pakai OPENING berjurnal bila saldo awalnya sudah diimpor: nilainya menjadi dobel. Bila LINK_JOURNAL atau LINK_PI menjawab CLOSED_MONTHS_UNDECIDED, atau OPENING menjawab OPENING_MAY_DUPLICATE, tanyakan ke pengguna; jangan menebak closedMonths atau mengisi confirmNotInGl sendiri. Tidak ada hitungan PPN: isi harga tanpa PPN bila PPN-nya dikreditkan, termasuk PPN bila tidak; untuk LINK_PI ikuti nilai yang dibukukan Invoice (pi_get fixedAssets.accounts.left).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`)
- **Handler:** `POST /api/fixed-assets` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama. |
| `category` | body | `string` | ya | Kategori aset tetap. |
| `description` | body | `string` | tidak | Keterangan. |
| `acquisitionDate` | body | `date` | ya | Tanggal perolehan (YYYY-MM-DD). NEW_JOURNAL: menjadi tanggal jurnalnya, jadi harus di tahun buku terbuka dan bulannya tidak terkunci. LINK_JOURNAL: harus ada tahun buku yang mencakupnya (boleh tertutup), dan jurnalnya paling lambat bertanggal 1 bulan sesudah tanggal ini, kecuali aset tanpa jadwal penyusutan. OPENING: tanggal perolehan asli, harus sebelum tanggal cut-over; tidak perlu ada tahun bukunya. |
| `acquisitionCost` | body | `number` | ya | Harga perolehan. LINK_JOURNAL: jumlah harga semua aset yang tertaut ke jurnal itu tidak boleh melebihi debit bersih akun aset di jurnal tersebut. LINK_PI: sama, terhadap nilai yang dibukukan Invoice di akun aset itu. |
| `usefulLifeMonths` | body | `number` | tidak | Masa manfaat dalam bulan, dihitung dari perolehan. Wajib kecuali depreciationMethod none. |
| `salvageValue` | body | `number` | tidak | Nilai sisa (default 0); tidak boleh melebihi harga perolehan. |
| `depreciationMethod` | body | enum: `straight_line`, `none` | tidak | straight_line (default), atau none untuk aset tanpa penyusutan seperti tanah. |
| `assetAccountId` | body | `uuid` | ya | Akun aset tetap; harus dipetakan ke peran FIXED_ASSET di Akun Sistem. |
| `depreciationAccountId` | body | `uuid` | tidak | Akun beban penyusutan; harus dipetakan ke peran DEPRECIATION_EXPENSE di Akun Sistem. Wajib kecuali depreciationMethod none. |
| `accumulatedDepAccountId` | body | `uuid` | tidak | Akun akumulasi penyusutan; harus dipetakan ke peran ACCUM_DEPRECIATION di Akun Sistem. Wajib kecuali depreciationMethod none. |
| `acquisitionSource` | body | enum: `NEW_JOURNAL`, `LINK_JOURNAL`, `LINK_PI`, `OPENING` | ya | Sumber perolehan: NEW_JOURNAL = buat jurnal perolehan; LINK_JOURNAL = tautkan jurnal pembelian yang sudah ada; LINK_PI = tautkan Invoice Pembelian dengan baris akun aset; OPENING = saldo awal aset yang dimiliki sebelum cut-over. |
| `counterAccountId` | body | `uuid` | tidak | Wajib untuk NEW_JOURNAL: akun Kas & Bank, atau akun hutang selain Hutang Usaha (leasing, bank). Ambil dari coa_flat rule=asset_acquisition_counter. |
| `acquisitionJournalEntryId` | body | `uuid` | tidak | Wajib untuk LINK_JOURNAL: ID jurnal Submitted yang mendebit akun aset itu; hanya jurnal manual, impor jurnal, Buku Kas, atau Pengajuan Dana. |
| `acquisitionPurchaseInvoiceId` | body | `uuid` | tidak | Wajib untuk LINK_PI: ID Invoice Pembelian yang sudah diposting dengan baris di akun aset itu (pi_list, pi_get). |
| `openingAccumulated` | body | `number` | tidak | OPENING: akumulasi penyusutan sampai sehari sebelum tanggal cut-over, wajib diisi (0 bila belum pernah disusutkan). LINK_JOURNAL atau LINK_PI dengan closedMonths=IN_OPENING: isi hanya bila yang dibebankan di buku besar berbeda dari jadwal. Selain itu jangan diisi (ditolak CLOSED_MONTHS_NOT_APPLICABLE). Paling banyak harga dikurangi nilai sisa. |
| `remainingMonths` | body | `number` | tidak | OPENING: sisa umur dalam bulan sejak cut-over; wajib selama masih ada nilai yang belum disusutkan. LINK_JOURNAL atau LINK_PI dengan IN_OPENING: opsional, default sisa bulan jadwal. Selain itu jangan diisi. |
| `alreadyInGl` | body | `boolean` | tidak | OPENING: true = harga dan akumulasinya sudah ada di buku besar (saldo awal diimpor), jadi tidak ada jurnal. Hanya bila saldo akun aset dan akumulasi yang belum terdaftar mencukupi, sekarang maupun di tanggal cut-over. Default false. |
| `confirmNotInGl` | body | `boolean` | tidak | OPENING berjurnal: true hanya sesudah pengguna memastikan aset ini belum ada di buku besar (jawaban atas OPENING_MAY_DUPLICATE). |
| `closedMonths` | body | enum: `IN_OPENING`, `ARREARS` | tidak | LINK_JOURNAL atau LINK_PI dengan bulan penyusutan di tahun buku tertutup atau sebelum cut-over: IN_OPENING = sudah dibebankan di buku besar, menjadi akumulasi awal; ARREARS = belum dibebankan, langsung disusulkan: ke beban penyusutan bila tahun bulan itu masih terbuka, selain itu ke Laba Ditahan (butuh journal.control). Isi hanya sebagai jawaban atas CLOSED_MONTHS_UNDECIDED. |
| `gaAssetId` | body | `string` | tidak | ID aset EAM (GaAsset) yang ditautkan; satu aset EAM hanya untuk satu aset tetap. Kosong/null = tidak ditautkan. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_create",
  "args": {
    "name": "<name>",
    "category": "<category>",
    "acquisitionDate": "2026-01-31",
    "acquisitionCost": 1,
    "assetAccountId": "00000000-0000-0000-0000-000000000000",
    "acquisitionSource": "NEW_JOURNAL"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Catat aset tetap <name> (<category>) senilai 1, sumber perolehan NEW_JOURNAL?"
}
```

**Isi hasil:** Aset yang dibuat, dengan jurnal perolehannya (acquisitionJournalEntry; null bila alreadyInGl), openingAccumulated, dan openingAsOf.

**Efek pembukuan/stok:** NEW_JOURNAL: jurnal JV-… (sumber SYSTEM_DOC) Dr akun aset / Cr akun lawan sebesar harga perolehan. LINK_JOURNAL dan LINK_PI: tidak ada jurnal perolehan baru; dengan closedMonths=ARREARS diposting satu jurnal DEP-… per bulan: bulan di tahun tertutup Dr Laba Ditahan / Cr Akumulasi Penyusutan bertanggal hari pertama periode terbuka, bulan sebelum cut-over di tahun terbuka Dr Beban Penyusutan / Cr Akumulasi Penyusutan bertanggal bulan itu sendiri. OPENING: jurnal JV-… (sumber OPENING) di tanggal cut-over, Dr akun aset sebesar harga / Cr Akumulasi Penyusutan sebesar akumulasi awal / Cr Ekuitas Saldo Awal sebesar sisanya; alreadyInGl: tidak ada jurnal. Jurnal perolehan, dan Invoice Pembelian yang ditautkan, tidak bisa dibatalkan selama asetnya terdaftar; pendaftaran yang salah dibatalkan lewat fa_cancel_registration. Tidak ada efek stok.

**Teks konfirmasi:** Catat aset tetap {name} ({category}) senilai {acquisitionCost}, sumber perolehan {acquisitionSource}?

**Error umum**

- 400: acquisitionSource kosong, atau counterAccountId / acquisitionJournalEntryId / acquisitionPurchaseInvoiceId / openingAccumulated yang dibutuhkannya tidak diisi, atau akun penyusutan / umur kosong untuk aset yang disusutkan
- 400 FISCAL_YEAR_MISSING: tidak ada tahun buku untuk tanggal perolehan (NEW_JOURNAL, LINK_JOURNAL) atau untuk tanggal cut-over (OPENING)
- 400 PERIOD_CLOSED: NEW_JOURNAL di tahun buku tertutup
- 400 PERIOD_LOCKED: NEW_JOURNAL bertanggal pada atau sebelum tanggal kunci periode bulanan (period_lock_get), atau tanggal cut-over terkunci untuk OPENING berjurnal; minta pemegang hak period.lock memundurkan kunci. Untuk ARREARS: hari pertama periode terbuka belum tiba, atau tahun bulan itu masih terbuka tetapi terkunci sampai akhir tahun
- 400 ACCOUNT_ROLE_REQUIRED: akun aset, akumulasi, atau beban tidak dipetakan ke perannya di Akun Sistem (sysacct_get)
- 400 ACCOUNT_CONTROL / ACCOUNT_ROOT_TYPE: akun lawan adalah akun kontrol (Hutang Usaha), pajak, atau register, atau bukan Kas & Bank maupun hutang
- 400 ACQUISITION_JOURNAL_NOT_FOUND / ACQUISITION_JOURNAL_INACTIVE: jurnal yang ditautkan tidak ada, belum diposting, dibatalkan, atau sudah dibalik
- 400 ACQUISITION_JOURNAL_SOURCE: jurnal berasal dari modul lain (saldo awal, tutup buku, penyusutan, pemindahan peran akun, jurnal perolehan aset lain)
- 400 ACQUISITION_JOURNAL_TOO_LATE: jurnalnya bertanggal sesudah penyusutan pertama (tanggal 1 bulan sesudah perolehan); isi acquisitionDate di bulan jurnal itu atau sesudahnya
- 400 ACQUISITION_EXCEEDS_JOURNAL: harga perolehan melebihi debit akun aset di jurnal itu yang belum tertaut ke aset lain
- 400 ACQUISITION_INVOICE_NOT_FOUND / ACQUISITION_INVOICE_INACTIVE: Invoice Pembelian (LINK_PI) tidak ada, masih Draft, sudah dibatalkan, atau tidak punya jurnal aktif
- 400 ACQUISITION_INVOICE_NO_ASSET_LINE: Invoice itu tidak punya baris di assetAccountId; pakai akun aset baris Invoice-nya (pi_get fixedAssets.accounts)
- 400 ACQUISITION_INVOICE_TOO_LATE: Invoice bertanggal sesudah penyusutan pertama; isi acquisitionDate di bulan Invoice itu atau sesudahnya
- 400 ACQUISITION_EXCEEDS_INVOICE: harga perolehan melebihi nilai yang dibukukan Invoice di akun aset itu dan belum didaftarkan
- 400 SALVAGE_EXCEEDS_COST: nilai sisa melebihi harga perolehan
- 400: tanggal akuisisi tidak valid
- 400 ACQUISITION_JOURNAL_HAS_ACCUMULATED: jurnalnya juga mengkredit akumulasi penyusutan (saldo awal aset yang sudah pernah disusutkan); daftarkan dengan OPENING dan alreadyInGl=true
- 409 CLOSED_MONTHS_UNDECIDED: sebagian bulan penyusutan ada di tahun tertutup atau sebelum cut-over (pesan menyebut bulan dan nilainya); tanyakan ke pengguna apakah sudah dibebankan, lalu ulangi dengan closedMonths
- 400 OPENING_AFTER_CUTOVER: aset diperoleh pada atau sesudah tanggal cut-over; pakai NEW_JOURNAL atau LINK_JOURNAL
- 400 OPENING_YEAR_CLOSED: tahun buku cut-over sudah ditutup; hanya alreadyInGl=true yang bisa, dan jadwal mulai di tahun terbuka paling awal
- 400 OPENING_EXCEEDS_LEDGER: saldo akun aset atau akumulasi yang belum terdaftar kurang dari yang diisi, sekarang atau di tanggal awal aset itu (alreadyInGl, IN_OPENING), atau debit jurnal yang ditautkan sudah dipakai aset lain yang didaftarkan dengan alreadyInGl
- 400 ACQUISITION_BEFORE_CUTOVER: NEW_JOURNAL untuk aset yang bulan penyusutannya ada sebelum tanggal cut-over; pakai OPENING, atau LINK_JOURNAL bila pembeliannya sudah dijurnal
- 400 CLOSED_MONTHS_NOT_APPLICABLE: closedMonths, openingAccumulated, atau remainingMonths diisi padahal tidak dipakai (NEW_JOURNAL, OPENING dengan closedMonths, LINK_JOURNAL tanpa bulan tertutup, atau ARREARS dengan angka awal). Bila sebagian bulan sudah dijurnal manual, batalkan jurnal itu dulu
- 409 OPENING_MAY_DUPLICATE: akun aset sudah memuat saldo belum terdaftar sebesar harga aset atau lebih; kemungkinan saldo awalnya sudah diimpor, jadi pakai alreadyInGl. confirmNotInGl=true hanya bila pengguna memastikan belum
- 400 OPENING_ACCUMULATED_TOO_HIGH: akumulasi awal melebihi harga dikurangi nilai sisa, atau diisi untuk aset tanpa penyusutan
- 400 OPENING_REMAINING_MONTHS_REQUIRED: masih ada nilai yang belum disusutkan tetapi remainingMonths kosong atau 0
- 403: closedMonths=ARREARS tanpa capability journal.control

**Tool terkait:** [`fa_depreciate`](#fa_depreciate), [`fa_import`](#fa_import), [`coa_flat`](#coa_flat), [`je_list`](#je_list), [`fa_depreciation_arrears`](#fa_depreciation_arrears), [`pi_get`](pembelian.md#pi_get)

### fa_depreciate

**Ringkasan:** Memposting satu baris jadwal penyusutan (entryId) menjadi jurnal. Menaikkan akumulasi penyusutan dan menurunkan nilai buku aset. Harus urut bulan: bulan lebih awal yang masih bisa diposting harus diposting dulu. Bulan yang terkunci di tahun terbuka dijurnal di hari pertama periode terbuka; bulan di tahun buku tertutup tidak diposting di sini (pakai fa_depreciation_arrears). Bulan sebelum tahun buku pertama atau sebelum tanggal cut-over saldo awal termasuk akumulasi di saldo awal, bukan diposting. Bulan yang tidak bisa diposting tidak menahan bulan berikutnya.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`)
- **Handler:** `POST /api/fixed-assets/:id/depreciate` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset pemilik baris jadwal itu. |
| `entryId` | body | `uuid` | ya | ID baris jadwal penyusutan (dari fa_get → depreciationEntries). |

**Contoh pemanggilan**

```json
{
  "tool": "fa_depreciate",
  "args": {
    "id": "<id>",
    "entryId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting penyusutan jadwal 00000000-0000-0000-0000-000000000000 untuk aset <id>?"
}
```

**Isi hasil:** { success, journalEntryId, entryNumber (DEP-YYYYMM-NNNN), journalDate (tanggal jurnal; bergeser bila bulannya terkunci) }.

**Efek pembukuan/stok:** Jurnal DEP-YYYYMM-NNNN status Submitted bertanggal 1 bulan itu, atau hari pertama periode terbuka bila bulannya terkunci (narasi menyebut periode asal): DR Beban Penyusutan (akun beban aset) / CR Akumulasi Penyusutan. Baris jadwal ditandai isPosted; accumulatedDepreciation & bookValue aset diperbarui.

**Teks konfirmasi:** Posting penyusutan jadwal {entryId} untuk aset {id}?

**Prasyarat**

- Tahun buku untuk periode penyusutan ada dan masih terbuka.
- Aset berstatus Active dan bulan-bulan sebelumnya yang bisa diposting sudah diposting.

**Error umum**

- 400 DEPRECIATION_ENTRY_NOT_FOUND: baris jadwal tidak ditemukan atau bukan milik aset ini
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah tidak aktif (dilepas)
- 400 DEPRECIATION_NOT_NEXT: bulan yang disebut di pesan belum diposting; posting bulan itu dulu
- 400 STALE_STATUS: depresiasi sudah diposting (juga klik ganda/retry atau posting lain yang lebih dulu; tidak diposting dua kali)
- 400 DEPRECIATION_PERIOD_CLOSED: tahun buku bulan itu sudah ditutup (susulkan lewat fa_depreciation_arrears) atau tidak ada (buat tahun bukunya; bulan sebelum tahun buku pertama biasanya sudah ada di saldo awal, jangan langsung disusulkan)
- 400 DEPRECIATION_MAY_BE_IN_OPENING: bulan itu sebelum tanggal cut-over saldo awal, jadi biasanya sudah termasuk akumulasi di saldo awal; tidak menahan bulan sejak cut-over. Jangan langsung disusulkan, minta pengguna memeriksa saldo awalnya
- 400 PERIOD_LOCKED: bulannya belum tiba, atau tahun buku terbuka terkunci sampai akhir tahun; minta pemegang hak period.lock memundurkan kunci
- 400 DEPRECIATION_AMOUNT_INVALID: nilai baris jadwal nol atau negatif (jadwal lama)

**Tool terkait:** [`fa_get`](#fa_get), [`fa_depreciate_bulk`](#fa_depreciate_bulk), [`fa_depreciation_arrears`](#fa_depreciation_arrears), [`fa_depreciation_cancel`](#fa_depreciation_cancel)

### fa_depreciate_bulk

**Ringkasan:** Memposting penyusutan semua aset Aktif yang jatuh tempo pada bulan (month YYYY-MM, default bulan berjalan). Dengan dryRun=true hanya menghitung (pratinjau) tanpa memposting, dengan pemeriksaan yang sama. Baris yang tertahan (bulan sebelumnya belum diposting, tahun buku tertutup atau tidak ada, bulan sebelum cut-over saldo awal, terkunci sampai akhir tahun) dilaporkan di skippedItems dengan alasannya dan tidak menggagalkan yang lain. Selalu panggil dryRun dulu.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`)
- **Handler:** `POST /api/fixed-assets/depreciate-bulk` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `month` | body | `string` | tidak | Bulan periode YYYY-MM. |
| `dryRun` | body | `boolean` | tidak | true = pratinjau saja, tidak memposting. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_depreciate_bulk",
  "args": {
    "month": "<month>",
    "dryRun": true
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting penyusutan massal bulan <month> (dryRun=true)?"
}
```

**Isi hasil:** { posted, totalAmount, jeNumbers, skipped (jumlah), items[] (yang diposting; pada dryRun yang akan diposting: assetNumber, name, amount, periodDate, journalDate), skippedItems[] (assetNumber, periodDate, amount, code, message), message } (dryRun: dryRun=true, posted 0).

**Efek pembukuan/stok:** Per baris jadwal jatuh tempo: jurnal DEP-YYYYMM-NNNN DR Beban Penyusutan / CR Akumulasi Penyusutan; aset diperbarui. Bulan yang terkunci di tahun terbuka dijurnal di hari pertama periode terbuka. Baris yang tertahan, sudah diposting permintaan lain, atau asetnya dilepas dilewati (skipped). dryRun=true: tidak ada efek.

**Teks konfirmasi:** Posting penyusutan massal bulan {month} (dryRun={dryRun})?

**Prasyarat**

- Tahun buku untuk periode penyusutan ada dan masih terbuka; posting mulai dari bulan tertinggal yang paling awal.

**Error umum**

- 400: format month bukan YYYY-MM
- skippedItems[].code: DEPRECIATION_NOT_NEXT, DEPRECIATION_PERIOD_CLOSED, DEPRECIATION_MAY_BE_IN_OPENING, PERIOD_LOCKED, DEPRECIATION_AMOUNT_INVALID, FIXED_ASSET_NOT_ACTIVE, STALE_STATUS, ACCOUNT_INACTIVE (status tetap 200)

**Tool terkait:** [`fa_depreciate`](#fa_depreciate), [`fa_depreciation_arrears`](#fa_depreciation_arrears), [`fa_list`](#fa_list)

### fa_depreciation_arrears

**Ringkasan:** Menyusulkan penyusutan satu aset untuk bulan-bulan yang tahun bukunya sudah ditutup atau tidak ada (sebelum tahun buku pertama), atau yang sebelum tanggal cut-over saldo awal. Satu jurnal per bulan, bertanggal hari pertama periode terbuka, lawan Laba Ditahan (default) atau beban penyusutan. Semua baris berhasil atau tidak sama sekali. Bulan sejak cut-over di tahun yang masih terbuka ditolak: pakai fa_depreciate. PERINGATAN: bulan sebelum tahun buku pertama atau sebelum cut-over biasanya sudah termasuk akumulasi penyusutan di saldo awal; menyusulkannya membuat akumulasi tercatat dua kali. Jangan sarankan susulan untuk bulan itu sebelum pengguna memeriksa saldo awal akun akumulasi. Butuh capability journal.control.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `fixed_assets` / `edit`, capability `journal.control`)
- **Handler:** `POST /api/fixed-assets/:id/depreciation/arrears` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset. |
| `entryIds` | body | `array<string>` | ya | ID baris jadwal yang disusulkan (dari fa_get → depreciationEntries, isPosted=false), 1-1200 baris. |
| `counter` | body | enum: `RETAINED_EARNINGS`, `EXPENSE` | tidak | Akun debit: RETAINED_EARNINGS = Laba Ditahan (default), EXPENSE = akun beban penyusutan aset (masuk laba rugi tahun berjalan). |
| `reason` | body | `string` | ya | Alasan 5-500 karakter; ditulis di narasi jurnal. |
| `confirmNotInOpening` | body | `boolean` | tidak | true = pengguna sudah memeriksa dan memastikan bulan tanpa tahun buku atau sebelum cut-over itu belum pernah dibebankan di saldo awal. Jangan diisi tanpa konfirmasi pengguna. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_depreciation_arrears",
  "args": {
    "id": "<id>",
    "entryIds": [],
    "reason": "<reason>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Susulkan penyusutan [...] aset <id> ke {counter}? Alasan: <reason>"
}
```

**Isi hasil:** { message, id (aset), posted, totalAmount, jeNumbers, items[] (entryId, periodDate, amount, journalDate, entryNumber, journalEntryId) }.

**Efek pembukuan/stok:** Per baris: jurnal DEP-YYYYMM-NNNN bertanggal hari pertama periode terbuka (bulan sebelum cut-over di tahun yang masih terbuka: tanggal 1 bulan itu), DR Laba Ditahan (atau Beban Penyusutan) / CR Akumulasi Penyusutan. Baris jadwal ditandai isPosted; accumulatedDepreciation dan bookValue aset diperbarui. Bisa dibatalkan lewat fa_depreciation_cancel selama periode jurnalnya terbuka, juga bila bulan sesudahnya sudah terposting.

**Teks konfirmasi:** Susulkan penyusutan {entryIds} aset {id} ke {counter}? Alasan: {reason}

**Prasyarat**

- Aset berstatus Active.
- User memiliki capability journal.control.

**Error umum**

- 400 DEPRECIATION_NOT_ARREARS: tahun buku bulan itu masih terbuka dan bulannya tidak sebelum cut-over; posting lewat fa_depreciate
- 409 DEPRECIATION_MAY_BE_IN_OPENING: bulan itu tidak punya tahun buku atau sebelum tanggal cut-over, dan mungkin sudah ada di saldo awal; minta pengguna memeriksa, lalu ulangi dengan confirmNotInOpening=true hanya bila belum pernah dibebankan
- 400 DEPRECIATION_ENTRY_NOT_FOUND: ada baris yang tidak ditemukan atau bukan milik aset ini
- 400 STALE_STATUS: ada baris yang sudah diposting
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah tidak aktif (dilepas)
- 400 DEPRECIATION_AMOUNT_INVALID: nilai baris jadwal nol atau negatif (jadwal lama)
- 400 PERIOD_LOCKED: hari pertama periode terbuka belum tiba
- 400 FISCAL_YEAR_MISSING: tidak ada tahun buku terbuka sesudah bulan itu
- 400 ACCOUNT_MAPPING_MISSING: akun sistem Laba Ditahan belum dipetakan
- 400: alasan kurang dari 5 karakter
- 403: tanpa capability journal.control

**Tool terkait:** [`fa_get`](#fa_get), [`fa_depreciate`](#fa_depreciate), [`fa_depreciation_cancel`](#fa_depreciation_cancel)

### fa_depreciation_cancel

**Ringkasan:** Membatalkan posting satu baris jadwal penyusutan aset: jurnal DEP-… di-void, baris kembali belum diposting, akumulasi penyusutan turun dan nilai buku naik sebesar nilai baris. Hanya baris terposting terakhir (seq terbesar) per aset; batalkan mundur satu per satu. Pengecualian: baris susulan (fa_depreciation_arrears) bisa dibatalkan kapan saja selama periode jurnalnya terbuka. Setelah dibatalkan baris bisa diposting ulang (fa_depreciate) dengan nomor DEP baru. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/fixed-assets/:id/depreciation/:entryId/cancel` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset. |
| `entryId` | path | `string` | ya | ID baris jadwal penyusutan yang sudah diposting (dari fa_get → depreciationEntries). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal penyusutan. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_depreciation_cancel",
  "args": {
    "id": "<id>",
    "entryId": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan posting penyusutan baris <id> aset <id>? Jurnal penyusutannya di-void dan nilai buku aset dipulihkan."
}
```

**Isi hasil:** { message: 'Posting penyusutan dibatalkan.', id (aset), entryId, journalEntryId, entryNumber, amount, accumulatedDepreciation, bookValue }.

**Efek pembukuan/stok:** Void jurnal DEP-… baris itu (DR Beban Penyusutan, atau Laba Ditahan untuk susulan / CR Akumulasi Penyusutan): jurnal Cancelled dengan ID pembatal dan alasan, ledger isCancelled, saldo akun dibalik. Baris jadwal isPosted=false (journalEntryId dikosongkan); accumulatedDepreciation aset berkurang dan bookValue bertambah sebesar nilai baris. Nomor DEP tidak dipakai ulang.

**Teks konfirmasi:** Batalkan posting penyusutan baris {entryId} aset {id}? Jurnal penyusutannya di-void dan nilai buku aset dipulihkan.

**Prasyarat**

- Aset berstatus Active (untuk aset yang sudah dilepas, batalkan pelepasannya dulu lewat fa_dispose_cancel) dan baris jadwal yang dibatalkan adalah baris terposting dengan periode paling akhir, atau baris susulan.
- Tahun buku jurnal penyusutan masih terbuka.
- User memiliki capability doc.cancel.

**Error umum**

- 400 DEPRECIATION_NOT_LAST: masih ada baris periode lebih akhir yang terposting; batalkan dari periode terakhir dulu (tidak berlaku untuk baris susulan)
- 400 STALE_STATUS: baris belum diposting atau postingnya sudah dibatalkan (juga hasil klik ganda/retry; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku jurnal penyusutan tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah dilepas (Disposed); batalkan pelepasannya dulu (fa_dispose_cancel). Aset lama yang dilepas tanpa jurnal dikoreksi lewat jurnal manual
- 400 DEPRECIATION_ENTRY_NOT_FOUND: baris jadwal tidak ditemukan atau bukan milik aset ini
- 400 DEPRECIATION_JOURNAL_MISSING: jurnal penyusutan baris ini tidak ada atau sudah dibatalkan di luar modul Aset Tetap; koreksi lewat jurnal manual
- 400: aset tidak ditemukan
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter

**Tool terkait:** [`fa_get`](#fa_get), [`fa_depreciate`](#fa_depreciate), [`fa_dispose_cancel`](#fa_dispose_cancel)

### fa_dispose

**Ringkasan:** Melepas aset tetap (dijual, dibuang, atau hilang) beserta jurnalnya. Penyusutan sampai bulan pelepasan yang belum diposting ikut diposting, lalu satu jurnal menghapus harga dan akumulasi aset; selisihnya dengan nilai jual menjadi laba/rugi pelepasan (8.6). Nilai jual selalu tanpa PPN: PPN Keluaran tidak dihitung. Selalu panggil fa_dispose_preview dulu dan tunjukkan laba/ruginya. Bisa dibatalkan lewat fa_dispose_cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`)
- **Handler:** `POST /api/fixed-assets/:id/dispose` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset. |
| `disposalDate` | body | `date` | ya | Tanggal pelepasan (YYYY-MM-DD): sejak aset tercatat di pembukuan sampai hari ini, di periode yang terbuka. Tanyakan ke pengguna, jangan dianggap hari ini. |
| `kind` | body | enum: `SALE`, `SCRAP`, `LOST` | ya | SALE = dijual, SCRAP = dibuang, LOST = hilang. |
| `disposalAmount` | body | `number` | tidak | Nilai jual TANPA PPN. Wajib > 0 untuk SALE; default 0. |
| `proceedsAccountId` | body | `uuid` | tidak | Akun penerima hasil jual (dari coa_flat rule=disposal_proceeds): Kas & Bank, atau Piutang Lain-lain (1.2.4) bila dijual kredit. Wajib bila disposalAmount > 0. Akun kontrol seperti Piutang Usaha ditolak. |
| `buyerPartyId` | body | `uuid` | tidak | Pembeli (ID pihak); disimpan di aset, tidak di baris jurnal. |
| `notes` | body | `string` | tidak | Keterangan, maks. 500 karakter. Wajib untuk SCRAP dan LOST. |
| `acknowledgeUnposted` | body | `boolean` | tidak | true = pengguna setuju bulan penyusutan yang tidak pernah dibebankan masuk ke laba/rugi pelepasan. Jangan diisi tanpa konfirmasi pengguna. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_dispose",
  "args": {
    "id": "<id>",
    "disposalDate": "2026-01-31",
    "kind": "SALE"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Lepas aset <id> pada 2026-01-31 (SALE) dengan nilai jual tanpa PPN {disposalAmount}? Jurnal pelepasan dan laba/ruginya langsung diposting."
}
```

**Isi hasil:** { success, id, journalEntryId, entryNumber, acquisitionCost, accumulatedDepreciation, bookValue, disposalAmount, gainLoss (positif = laba, negatif = rugi), items[] (penyusutan yang ikut diposting), neverChargedAmount, skippedItems[], warnings[] }.

**Efek pembukuan/stok:** Jurnal DEP-… per bulan penyusutan yang belum diposting s.d. bulan pelepasan, lalu satu jurnal JV-YYYYMM-NNNN bertanggal pelepasan: DR Akumulasi Penyusutan, DR akun hasil jual (bila > 0) / CR Akun Aset sebesar harga perolehan; selisih ke Laba/Rugi Pelepasan Aset 8.6 (rugi DR, laba CR). Aset berstatus Disposed.

**Teks konfirmasi:** Lepas aset {id} pada {disposalDate} ({kind}) dengan nilai jual tanpa PPN {disposalAmount}? Jurnal pelepasan dan laba/ruginya langsung diposting.

**Prasyarat**

- Aset berstatus Active dan sudah dipastikan (bukan aset lama LEGACY).
- Tanggal pelepasan di periode yang terbuka.

**Error umum**

- 409 DISPOSAL_HAS_ARREARS: ada bulan penyusutan yang tidak pernah dibebankan dan tidak bisa diposting; susulkan lewat fa_depreciation_arrears, atau ulangi dengan acknowledgeUnposted=true bila pengguna setuju
- 400 DISPOSAL_INPUT_INVALID: SALE tanpa nilai jual, nilai jual tanpa akun, SCRAP/LOST tanpa keterangan, atau pembeli tidak ditemukan
- 400 ASSET_LEGACY_UNCONFIRMED: aset lama yang harga dan akumulasinya belum dipastikan terhadap buku besar; harus dipastikan dulu
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah dilepas
- 400 DISPOSAL_DATE_INVALID: tanggal sebelum aset tercatat di pembukuan, atau sesudah hari ini
- 400 DISPOSAL_BEFORE_POSTED_DEPRECIATION: penyusutan sesudah tanggal lepas sudah diposting (bulannya disebut); batalkan dulu lewat fa_depreciation_cancel, atau pilih tanggal yang lebih akhir
- 400 PERIOD_CLOSED / PERIOD_LOCKED / FISCAL_YEAR_MISSING: tanggal lepas di tahun buku tertutup, periode terkunci, atau tanpa tahun buku; PERIOD_LOCKED juga bila bulan penyusutan sebelumnya ada di tahun terbuka yang terkunci sampai akhir tahun
- 400 ACCOUNT_CONTROL / ACCOUNT_ROOT_TYPE / ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun hasil jual tidak boleh dipakai; ACCOUNT_GROUP / ACCOUNT_INACTIVE juga untuk akun aset, akumulasi, atau Laba/Rugi Pelepasan Aset yang tidak bisa diposting
- 400 ACCOUNT_MAPPING_MISSING: akun sistem Laba/Rugi Pelepasan Aset (ASSET_DISPOSAL_GAIN_LOSS) belum dipetakan
- 404: aset tidak ditemukan

**Tool terkait:** [`fa_dispose_preview`](#fa_dispose_preview), [`fa_dispose_cancel`](#fa_dispose_cancel), [`fa_depreciation_arrears`](#fa_depreciation_arrears), [`fa_get`](#fa_get)

### fa_dispose_cancel

**Ringkasan:** Membatalkan pelepasan aset: jurnal pelepasannya di-void dan aset kembali Active, sehingga bisa disusutkan dan dilepas lagi. Penyusutan yang ikut diposting saat pelepasan TETAP terposting. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/fixed-assets/:id/dispose/cancel` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal pelepasan. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_dispose_cancel",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan pelepasan aset <id>? Jurnal pelepasannya di-void dan aset kembali aktif."
}
```

**Isi hasil:** { message, id (aset), journalEntryId, entryNumber }.

**Efek pembukuan/stok:** Void jurnal pelepasan: jurnal Cancelled dengan ID pembatal dan alasan, ledger isCancelled, saldo akun dibalik. Aset kembali Active; tanggal, nilai, jenis, akun, pembeli, dan keterangan pelepasan dikosongkan.

**Teks konfirmasi:** Batalkan pelepasan aset {id}? Jurnal pelepasannya di-void dan aset kembali aktif.

**Prasyarat**

- Aset berstatus Disposed dengan jurnal pelepasan.
- Periode jurnal pelepasan masih terbuka.
- User memiliki capability doc.cancel.

**Error umum**

- 400 STALE_STATUS: aset tidak sedang dilepas atau pelepasannya sudah dibatalkan (juga hasil klik ganda/retry)
- 400 DISPOSAL_JOURNAL_MISSING: aset lama yang dilepas tanpa jurnal; tidak bisa dibatalkan di sini
- 400 DISPOSAL_IS_CATCH_UP: aset lama yang pelepasannya dijurnal susulan; tidak bisa dibatalkan di sini, koreksi nilainya dengan jurnal manual
- 400 PERIOD_CLOSED / PERIOD_LOCKED: periode jurnal pelepasan tertutup atau terkunci
- 400: alasan pembatalan maksimal 500 karakter
- 403: tanpa capability doc.cancel
- 404: aset tidak ditemukan

**Tool terkait:** [`fa_dispose`](#fa_dispose), [`fa_get`](#fa_get)

### fa_dispose_preview

**Ringkasan:** Pratinjau pelepasan aset tanpa menulis apa pun: nilai buku, laba/rugi, baris jurnal, bulan penyusutan yang ikut diposting, bulan yang tidak pernah dibebankan, dan peringatan PPN. Menolak dengan kode yang sama seperti fa_dispose. Panggil sebelum fa_dispose.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `fixed_assets` / `view`)
- **Handler:** `GET /api/fixed-assets/:id/dispose/preview` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID aset. |
| `disposalDate` | query | `date` | ya | Tanggal pelepasan (YYYY-MM-DD): sejak aset tercatat di pembukuan sampai hari ini, di periode yang terbuka. Tanyakan ke pengguna, jangan dianggap hari ini. |
| `disposalAmount` | query | `number` | tidak | Nilai jual TANPA PPN; default 0. |
| `proceedsAccountId` | query | `uuid` | tidak | Akun penerima hasil jual (coa_flat rule=disposal_proceeds). Boleh kosong: barisnya tampil tanpa akun. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_dispose_preview",
  "args": {
    "id": "<id>",
    "disposalDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ id, assetNumber, name, disposalDate, acquisitionCost, accumulatedDepreciation, bookValue>"
}
```

**Isi hasil:** { id, assetNumber, name, disposalDate, acquisitionCost, accumulatedDepreciation, bookValue, disposalAmount, gainLoss (positif = laba), lines[] (accountNumber, accountName, debit, credit), items[] (penyusutan yang ikut diposting), needsAcknowledge, neverChargedAmount, skippedItems[] (bulan yang tidak pernah dibebankan), warnings[] }.

**Error umum**

- 400 ASSET_LEGACY_UNCONFIRMED: aset lama yang harga dan akumulasinya belum dipastikan terhadap buku besar; harus dipastikan dulu
- 400 FIXED_ASSET_NOT_ACTIVE: aset sudah dilepas
- 400 DISPOSAL_DATE_INVALID: tanggal sebelum aset tercatat di pembukuan, atau sesudah hari ini
- 400 DISPOSAL_BEFORE_POSTED_DEPRECIATION: penyusutan sesudah tanggal lepas sudah diposting (bulannya disebut); batalkan dulu lewat fa_depreciation_cancel, atau pilih tanggal yang lebih akhir
- 400 PERIOD_CLOSED / PERIOD_LOCKED / FISCAL_YEAR_MISSING: tanggal lepas di tahun buku tertutup, periode terkunci, atau tanpa tahun buku; PERIOD_LOCKED juga bila bulan penyusutan sebelumnya ada di tahun terbuka yang terkunci sampai akhir tahun
- 400 ACCOUNT_CONTROL / ACCOUNT_ROOT_TYPE / ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun hasil jual tidak boleh dipakai; ACCOUNT_GROUP / ACCOUNT_INACTIVE juga untuk akun aset, akumulasi, atau Laba/Rugi Pelepasan Aset yang tidak bisa diposting
- 400 ACCOUNT_MAPPING_MISSING: akun sistem Laba/Rugi Pelepasan Aset (ASSET_DISPOSAL_GAIN_LOSS) belum dipetakan
- 404: aset tidak ditemukan

**Tool terkait:** [`fa_dispose`](#fa_dispose), [`fa_get`](#fa_get), [`coa_flat`](#coa_flat)

### fa_get

**Ringkasan:** Detail satu aset tetap beserta jadwal penyusutan bulanan (entry terposting/belum), akun aset/beban/akumulasi, sumber perolehan (acquisitionSource), jurnal perolehannya (acquisitionJournalEntry), dan Invoice Pembeliannya bila dari sana (acquisitionPurchaseInvoice).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `fixed_assets` / `view`)
- **Handler:** `GET /api/fixed-assets/:id` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "fa_get",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Aset + depreciationEntries[] urut seq (nomor bulan dalam jadwal): { id, seq, periodDate (t>"
}
```

**Isi hasil:** Aset + depreciationEntries[] urut seq (nomor bulan dalam jadwal): { id, seq, periodDate (tanggal 1 bulan itu), amount, isPosted, journalEntryId }; aset yang dilepas juga memuat disposalJournalEntry, disposalKind, disposalAmount (tanpa PPN), proceedsAccount, buyerParty, disposalNotes.

**Tool terkait:** [`fa_depreciate`](#fa_depreciate), [`fa_list`](#fa_list)

### fa_import

**Ringkasan:** Hanya super-admin yang dapat mengimpor data; peran lain mendaftarkan aset satu per satu dengan fa_create. Mendaftarkan banyak aset tetap sekaligus dari JSON (body JSON biasa, bukan unggah berkas), paling banyak 500 aset, dengan aturan yang sama dengan fa_create: nomor FA-YYYYMM-NNNN berurutan, jadwal penyusutan, pemeriksaan peran akun, dan jurnal menurut acquisitionSource. acquisitionSource berlaku untuk seluruh daftar, begitu juga akun lawan (NEW_JOURNAL), satu jurnal pembelian (LINK_JOURNAL), satu Invoice Pembelian (LINK_PI), dan alreadyInGl (OPENING); akumulasi awal, sisa umur, dan closedMonths diisi per aset. Satu transaksi: satu aset salah membatalkan semuanya, dan galat menyebut urutan serta nama asetnya. Aset yang sudah dimiliki sebelum cut-over memakai OPENING, dengan alreadyInGl=true bila saldo awalnya sudah ada di buku besar: jumlah harga dan jumlah akumulasi seluruh aset per akun harus tercakup saldo yang belum terdaftar. Jangan menebak acquisitionSource, closedMonths, atau confirmNotInGl; tanyakan ke pengguna.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `fixed_assets` / `edit`, hanya super-admin)
- **Handler:** `POST /api/fixed-assets/import` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `acquisitionSource` | body | enum: `NEW_JOURNAL`, `LINK_JOURNAL`, `LINK_PI`, `OPENING` | ya | Sumber perolehan untuk semua aset di daftar: NEW_JOURNAL = buat jurnal perolehan per aset; LINK_JOURNAL = tautkan semuanya ke satu jurnal pembelian yang sudah ada; LINK_PI = tautkan semuanya ke satu Invoice Pembelian; OPENING = saldo awal aset yang dimiliki sebelum cut-over. |
| `counterAccountId` | body | `uuid` | tidak | Wajib untuk NEW_JOURNAL, dipakai semua aset: akun Kas & Bank, atau akun hutang selain Hutang Usaha (leasing, bank). Ambil dari coa_flat rule=asset_acquisition_counter. |
| `acquisitionJournalEntryId` | body | `uuid` | tidak | Wajib untuk LINK_JOURNAL: ID satu jurnal Submitted yang mendebit akun aset itu; jumlah harga aset di daftar per akun tidak boleh melebihi debit yang belum tertaut. |
| `acquisitionPurchaseInvoiceId` | body | `uuid` | tidak | Wajib untuk LINK_PI: ID satu Invoice Pembelian yang sudah diposting dengan baris di akun aset itu; jumlah harga aset di daftar per akun tidak boleh melebihi nilai yang belum didaftarkan. |
| `alreadyInGl` | body | `boolean` | tidak | OPENING: true = harga dan akumulasi semua aset sudah ada di buku besar (saldo awal diimpor), jadi tidak ada jurnal. Jumlah per akun dibatasi saldo yang belum terdaftar, sekarang maupun di tanggal cut-over. Default false. |
| `confirmNotInGl` | body | `boolean` | tidak | OPENING berjurnal: true hanya sesudah pengguna memastikan tidak satu pun aset di daftar sudah ada di buku besar (jawaban atas OPENING_MAY_DUPLICATE); berlaku untuk seluruh daftar, bukan hanya aset yang disebut pesannya. |
| `assets` | body | `array<object>` | ya | Daftar aset yang didaftarkan, 1 sampai 500. |
| `assets[].name` | body | `string` | ya | Nama. |
| `assets[].category` | body | `string` | ya | Kategori aset tetap. |
| `assets[].description` | body | `string` | tidak | Keterangan. |
| `assets[].acquisitionDate` | body | `date` | ya | Tanggal perolehan (YYYY-MM-DD). NEW_JOURNAL: menjadi tanggal jurnal aset itu; OPENING: tanggal perolehan asli, sebelum tanggal cut-over. |
| `assets[].acquisitionCost` | body | `number` | ya | Harga perolehan. |
| `assets[].usefulLifeMonths` | body | `number` | tidak | Masa manfaat dalam bulan, dihitung dari perolehan. Wajib kecuali depreciationMethod none. |
| `assets[].salvageValue` | body | `number` | tidak | Nilai sisa (default 0); tidak boleh melebihi harga perolehan. |
| `assets[].depreciationMethod` | body | enum: `straight_line`, `none` | tidak | straight_line (default), atau none untuk aset tanpa penyusutan seperti tanah. |
| `assets[].assetAccountId` | body | `uuid` | ya | Akun aset tetap; harus dipetakan ke peran FIXED_ASSET di Akun Sistem. |
| `assets[].depreciationAccountId` | body | `uuid` | tidak | Akun beban penyusutan; harus dipetakan ke peran DEPRECIATION_EXPENSE di Akun Sistem. Wajib kecuali depreciationMethod none. |
| `assets[].accumulatedDepAccountId` | body | `uuid` | tidak | Akun akumulasi penyusutan; harus dipetakan ke peran ACCUM_DEPRECIATION di Akun Sistem. Wajib kecuali depreciationMethod none. |
| `assets[].openingAccumulated` | body | `number` | tidak | OPENING: akumulasi penyusutan sampai sehari sebelum tanggal cut-over, wajib diisi (0 bila belum pernah disusutkan). LINK_JOURNAL dengan closedMonths=IN_OPENING: isi hanya bila yang dibebankan di buku besar berbeda dari jadwal. Selain itu jangan diisi (ditolak CLOSED_MONTHS_NOT_APPLICABLE). Paling banyak harga dikurangi nilai sisa. |
| `assets[].remainingMonths` | body | `number` | tidak | OPENING: sisa umur dalam bulan sejak cut-over; wajib selama masih ada nilai yang belum disusutkan. LINK_JOURNAL dengan IN_OPENING: opsional, default sisa bulan jadwal. Selain itu jangan diisi. |
| `assets[].closedMonths` | body | enum: `IN_OPENING`, `ARREARS` | tidak | LINK_JOURNAL dengan bulan penyusutan di tahun buku tertutup atau sebelum cut-over: IN_OPENING = sudah dibebankan di buku besar, menjadi akumulasi awal; ARREARS = belum dibebankan, langsung disusulkan: ke beban penyusutan bila tahun bulan itu masih terbuka, selain itu ke Laba Ditahan (butuh journal.control). Isi hanya sebagai jawaban atas CLOSED_MONTHS_UNDECIDED. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_import",
  "args": {
    "acquisitionSource": "NEW_JOURNAL",
    "assets": [
      {
        "name": "<name>",
        "category": "<category>",
        "acquisitionDate": "2026-01-31",
        "acquisitionCost": 1,
        "assetAccountId": "00000000-0000-0000-0000-000000000000"
      }
    ]
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Daftarkan [...] aset tetap sekaligus, sumber perolehan NEW_JOURNAL?"
}
```

**Isi hasil:** { success, count, scheduleEntries, created[]: { id, assetNumber, name, journalEntryId } } menurut urutan masukan; journalEntryId null bila alreadyInGl.

**Efek pembukuan/stok:** Per aset, sama dengan fa_create. NEW_JOURNAL: jurnal JV-… (sumber SYSTEM_DOC) Dr akun aset / Cr akun lawan bertanggal perolehan. OPENING: jurnal JV-… (sumber OPENING) di tanggal cut-over, Dr akun aset / Cr Akumulasi Penyusutan sebesar akumulasi awal / Cr Ekuitas Saldo Awal sebesar sisanya; alreadyInGl: tidak ada jurnal. LINK_JOURNAL dan LINK_PI: tidak ada jurnal perolehan baru; aset dengan closedMonths=ARREARS diposting satu jurnal DEP-… per bulan. Tidak ada efek stok.

**Teks konfirmasi:** Daftarkan {assets} aset tetap sekaligus, sumber perolehan {acquisitionSource}?

**Error umum**

- 400: acquisitionSource kosong, daftar kosong, atau lebih dari 500 aset. Isian aset yang salah disebut dengan urutan, nama aset, dan kolomnya
- Galat di bawah diawali 'Aset ke-n (nama):', atau 'Jumlah n aset di akun …:' bila yang melebihi buku besar adalah jumlah beberapa aset. Tidak ada aset yang tersimpan
- 400 FISCAL_YEAR_MISSING: tidak ada tahun buku untuk tanggal perolehan (NEW_JOURNAL, LINK_JOURNAL) atau untuk tanggal cut-over (OPENING)
- 400 PERIOD_CLOSED: NEW_JOURNAL di tahun buku tertutup
- 400 PERIOD_LOCKED: NEW_JOURNAL bertanggal pada atau sebelum tanggal kunci periode bulanan (period_lock_get), atau tanggal cut-over terkunci untuk OPENING berjurnal; minta pemegang hak period.lock memundurkan kunci. Untuk ARREARS: hari pertama periode terbuka belum tiba, atau tahun bulan itu masih terbuka tetapi terkunci sampai akhir tahun
- 400 ACCOUNT_ROLE_REQUIRED: akun aset, akumulasi, atau beban tidak dipetakan ke perannya di Akun Sistem (sysacct_get)
- 400 ACCOUNT_CONTROL / ACCOUNT_ROOT_TYPE: akun lawan adalah akun kontrol (Hutang Usaha), pajak, atau register, atau bukan Kas & Bank maupun hutang
- 400 ACQUISITION_JOURNAL_NOT_FOUND / ACQUISITION_JOURNAL_INACTIVE: jurnal yang ditautkan tidak ada, belum diposting, dibatalkan, atau sudah dibalik
- 400 ACQUISITION_JOURNAL_SOURCE: jurnal berasal dari modul lain (saldo awal, tutup buku, penyusutan, pemindahan peran akun, jurnal perolehan aset lain)
- 400 ACQUISITION_JOURNAL_TOO_LATE: jurnalnya bertanggal sesudah penyusutan pertama (tanggal 1 bulan sesudah perolehan); isi acquisitionDate di bulan jurnal itu atau sesudahnya
- 400 ACQUISITION_JOURNAL_HAS_ACCUMULATED: jurnalnya juga mengkredit akumulasi penyusutan (saldo awal aset yang sudah pernah disusutkan); daftarkan dengan OPENING dan alreadyInGl=true
- 400 ACQUISITION_EXCEEDS_JOURNAL: jumlah harga sampai aset itu melebihi debit akun aset di jurnal yang ditautkan
- 400 ACQUISITION_INVOICE_NOT_FOUND / ACQUISITION_INVOICE_INACTIVE: Invoice Pembelian (LINK_PI) tidak ada, masih Draft, sudah dibatalkan, atau tidak punya jurnal aktif
- 400 ACQUISITION_INVOICE_NO_ASSET_LINE: Invoice itu tidak punya baris di assetAccountId; pakai akun aset baris Invoice-nya (pi_get fixedAssets.accounts)
- 400 ACQUISITION_INVOICE_TOO_LATE: Invoice bertanggal sesudah penyusutan pertama; isi acquisitionDate di bulan Invoice itu atau sesudahnya
- 400 ACQUISITION_EXCEEDS_INVOICE: jumlah harga sampai aset itu melebihi nilai yang dibukukan Invoice di akun asetnya dan belum didaftarkan
- 400 OPENING_EXCEEDS_LEDGER: jumlah harga atau akumulasi per akun melebihi saldo yang belum terdaftar, sekarang atau di tanggal awal asetnya (alreadyInGl, IN_OPENING), atau debit jurnal yang ditautkan sudah dipakai aset lain yang didaftarkan dengan alreadyInGl
- 400 OPENING_AFTER_CUTOVER: aset diperoleh pada atau sesudah tanggal cut-over; pakai NEW_JOURNAL atau LINK_JOURNAL
- 400 OPENING_YEAR_CLOSED: tahun buku cut-over sudah ditutup; hanya alreadyInGl=true yang bisa, dan jadwal mulai di tahun terbuka paling awal
- 400 ACQUISITION_BEFORE_CUTOVER: NEW_JOURNAL untuk aset yang bulan penyusutannya ada sebelum tanggal cut-over; pakai OPENING, atau LINK_JOURNAL bila pembeliannya sudah dijurnal
- 400 CLOSED_MONTHS_NOT_APPLICABLE: closedMonths, openingAccumulated, atau remainingMonths diisi padahal tidak dipakai (NEW_JOURNAL, OPENING dengan closedMonths, LINK_JOURNAL tanpa bulan tertutup, atau ARREARS dengan angka awal). Bila sebagian bulan sudah dijurnal manual, batalkan jurnal itu dulu
- 400 OPENING_ACCUMULATED_TOO_HIGH: akumulasi awal melebihi harga dikurangi nilai sisa, atau diisi untuk aset tanpa penyusutan
- 400 OPENING_REMAINING_MONTHS_REQUIRED: masih ada nilai yang belum disusutkan tetapi remainingMonths kosong atau 0
- 400 SALVAGE_EXCEEDS_COST: nilai sisa melebihi harga perolehan
- 400: tanggal akuisisi tidak valid
- 409 CLOSED_MONTHS_UNDECIDED: sebagian bulan penyusutan ada di tahun tertutup atau sebelum cut-over (pesan menyebut bulan dan nilainya); tanyakan ke pengguna apakah sudah dibebankan, lalu ulangi dengan closedMonths
- 409 OPENING_MAY_DUPLICATE: akun aset sudah memuat saldo belum terdaftar sebesar harga satu aset atau lebih; kemungkinan saldo awalnya sudah diimpor. Pesan menyebut semua asetnya per akun (paling banyak 20 nama, sisanya jumlah). Tunjukkan semuanya ke pengguna; aset yang sudah ada di buku besar diimpor terpisah dengan alreadyInGl=true, dan confirmNotInGl=true hanya bila tidak satu pun sudah ada
- 403 IMPORT_SUPER_ADMIN_ONLY: pemanggil bukan super-admin; pakai fa_create untuk satu aset

**Tool terkait:** [`fa_create`](#fa_create), [`coa_flat`](#coa_flat), [`je_list`](#je_list), [`fa_list`](#fa_list)

### fa_list

**Ringkasan:** Daftar aset tetap. Tanpa parameter page → semua aset; dengan page/limit → paging (maks 500). Filter: status (Active/Disposed/Cancelled), category; dengan page juga acquisitionSource (LEGACY = aset lama yang belum dipastikan), startDate/endDate (tanggal perolehan), search, sort. Cancelled = pendaftaran yang dibatalkan: jangan dihitung dalam jumlah atau nilai aset.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `fixed_assets` / `view`)
- **Handler:** `GET /api/fixed-assets` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | `string` | tidak | Active, Disposed (dilepas), atau Cancelled (pendaftaran dibatalkan). |
| `category` | query | `string` | tidak | Kategori aset tetap. |
| `acquisitionSource` | query | enum: `NEW_JOURNAL`, `LINK_JOURNAL`, `LINK_PI`, `OPENING`, `LEGACY` | tidak | Sumber perolehan; hanya berlaku bersama page. LEGACY = aset lama yang perolehannya belum dipastikan (fa_confirm_legacy). |
| `page` | query | `number` | tidak | Nomor halaman mulai 1; mengaktifkan paging. |
| `limit` | query | `number` | tidak | Baris per halaman (default 25, maks 500). |
| `startDate` | query | `date` | tidak | Tanggal perolehan mulai (YYYY-MM-DD); hanya berlaku bersama page. |
| `endDate` | query | `date` | tidak | Tanggal perolehan sampai (YYYY-MM-DD); hanya berlaku bersama page. |
| `search` | query | `string` | tidak | Cari nomor, nama, atau kategori aset; hanya berlaku bersama page. |
| `sort` | query | `string` | tidak | Kolom urut, mis. assetNumber, name, acquisitionDate; awalan - = menurun. Hanya berlaku bersama page. |

**Contoh pemanggilan**

```json
{
  "tool": "fa_list",
  "args": {
    "status": "<status>",
    "category": "<category>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array aset (atau {data,total,page,limit}) dengan nilai buku, akumulasi penyusutan, akun te>"
}
```

**Isi hasil:** Array aset (atau {data,total,page,limit}) dengan nilai buku, akumulasi penyusutan, akun terkait.

**Tool terkait:** [`fa_get`](#fa_get), [`fa_summary_by_category`](#fa_summary_by_category), [`fa_confirm_legacy`](#fa_confirm_legacy)

### fa_summary_by_category

**Ringkasan:** Ringkasan aset tetap per kategori: jumlah aset, total harga perolehan, akumulasi penyusutan, nilai buku.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `fixed_assets` / `view`)
- **Handler:** `GET /api/fixed-assets/summary/by-category` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "fa_summary_by_category",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array ringkasan per kategori.>"
}
```

**Isi hasil:** Array ringkasan per kategori.

**Tool terkait:** [`fa_list`](#fa_list)

### fa_update

**Ringkasan:** Mengubah metadata aset: nama, kategori, deskripsi. Nominal, masa manfaat, dan akun TIDAK bisa diubah.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `fixed_assets` / `edit`)
- **Handler:** `PUT /api/fixed-assets/:id` (src/routes/fixedAssets.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `name` | body | `string` | tidak | Nama. |
| `category` | body | `string` | tidak | Kategori aset tetap. |
| `description` | body | `string` | tidak | Keterangan. |
| `gaAssetId` | body | `string` | tidak | ID aset EAM (GaAsset) yang ditautkan; satu aset EAM hanya untuk satu aset tetap. Dikosongkan = tautan dilepas. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["description"]`): `description`, `gaAssetId`

**Contoh pemanggilan**

```json
{
  "tool": "fa_update",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah data aset <id> (nama/kategori/deskripsi)?"
}
```

**Isi hasil:** Aset setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek GL/stok (hanya label).

**Teks konfirmasi:** Ubah data aset {id} (nama/kategori/deskripsi)?

**Error umum**

- 404: aset tidak ditemukan
- 400 FIXED_ASSET_NOT_ACTIVE: pendaftaran aset sudah dibatalkan

**Tool terkait:** [`fa_get`](#fa_get)

### fy_close

**Ringkasan:** Tutup buku: menjalankan daftar cek tutup buku (lihat fy_close_checklist) di dalam transaksi, lalu menghitung laba/rugi tahun itu dari ledger pendapatan dan beban, memposting jurnal penutup, dan menandai tahun buku isClosed sehingga tidak ada posting baru pada periode tersebut. Ditolak selama ada butir daftar cek yang memblokir.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/fiscal-years/:id/close` (src/routes/fiscalYears.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "fy_close",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "TUTUP BUKU tahun <id>? Posting baru pada periode ini akan ditolak."
}
```

**Isi hasil:** Tahun buku yang ditutup (isClosed, closedAt, closedBy).

**Efek pembukuan/stok:** Jurnal CLOSE-<nama tahun> pada tanggal akhir tahun (penutupan ulang setelah dibuka kembali: CLOSE-<nama tahun>-R2, -R3, ...): laba → DR Laba Tahun Berjalan (3.4) / CR Laba Ditahan (3.2); rugi sebaliknya. Saldo tersimpan akun pendapatan & beban tidak berubah (saldo akun = jumlah ledger aktif sepanjang masa; ledger tetap utuh). Tahun buku ditandai ditutup (closedAt/closedBy) dan satu baris riwayat tutup buku dicatat (fiscal_year_events). Laba tepat 0 (dihitung desimal) → tanpa jurnal penutup.

**Teks konfirmasi:** TUTUP BUKU tahun {id}? Posting baru pada periode ini akan ditolak.

**Prasyarat**

- Capability doc.cancel.
- Akun sistem RETAINED_EARNINGS & CURRENT_PROFIT terpetakan ke akun detail yang aktif (butir daftar cek system-accounts).
- Daftar cek tutup buku tanpa butir yang memblokir (cek dulu dengan fy_close_checklist): tahun buku sebelumnya sudah ditutup; tidak ada jurnal, invoice, atau pembayaran Draft bertanggal di tahun ini; penyusutan aset aktif bulan-bulan tahun ini sudah diposting; ledger tahun ini seimbang dan sinkron dengan baris jurnal (selisih lama yang tercatat di baseline dengan nominal sama diabaikan).

**Error umum**

- 400 CLOSE_CHECKLIST_FAILED: daftar cek tutup buku masih memblokir; body memuat `checklist` (sama dengan fy_close_checklist) yang merinci butirnya
- 400 ACCOUNT_MAPPING_MISSING: akun sistem Laba Tahun Berjalan (CURRENT_PROFIT) atau Laba Ditahan (RETAINED_EARNINGS) belum dipetakan
- 400 ACCOUNT_INACTIVE / ACCOUNT_GROUP / ACCOUNT_NOT_FOUND: akun yang dipetakan untuk Laba Tahun Berjalan atau Laba Ditahan tidak aktif, akun grup, atau tidak ada (daftar cek system-accounts melaporkannya lebih dulu); petakan ke akun detail yang aktif di Pengaturan > Akun Sistem
- 400 JOURNAL_FY_MISMATCH: tanggal akhir tahun buku jatuh di tahun buku lain (rentang tahun buku tumpang tindih); jurnal penutup tidak diposting
- 400: tahun buku sudah ditutup
- 400: tahun buku tidak ditemukan
- 403: tanpa capability doc.cancel atau tanpa izin edit modul settings

**Tool terkait:** [`fy_close_checklist`](#fy_close_checklist), [`fy_reopen`](#fy_reopen), [`fy_list`](#fy_list)

### fy_close_checklist

**Ringkasan:** Daftar cek tutup buku satu tahun buku (pratinjau, tidak mengubah data): butir yang memblokir tutup buku (block) dan yang hanya peringatan (warn), per pemeriksaan. Pemeriksaan bawaan: prev-year-open (tahun buku sebelumnya masih terbuka, block), drafts-ledger (jurnal/invoice/pembayaran Draft bertanggal di tahun ini, block), drafts-other (draft buku kas, draft produksi, transfer stok, stok opname Draft, dan draf hitungan opname DSO yang terbuka, warn), depreciation-unposted (penyusutan aset aktif bulan-bulan tahun ini belum diposting, block), ledger-balanced (baris ledger aktif per dokumen tidak seimbang, block), ale-vs-journal (baris ledger tidak sama dengan baris jurnal per jurnal dan akun, block), non-journal-ale-duplicate (dokumen yang punya baris ledger sendiri di samping jurnalnya sendiri di tahun buku yang sama (JV-<nomor> atau jurnal pembayarannya) sehingga laba tahun itu terhitung dua kali, butir berkunci <tipe>:<id>@<id tahun buku>, block; baris yang hanya mirip baris jurnal lain dengan nominal sama hanya dilaporkan di Pemeriksaan Sistem dan audit ledger), legacy-stt-cancel (STT yang dibatalkan dengan cara lama: jurnal asli Cancelled di samping JV-<STT>-CXL dan belum dipasangkan, kelas A/B/C/REVIEW, butir berkunci GoodsReceipt:<id>, warn; dibereskan dengan skrip e1-stt-cancel-model atas persetujuan akuntan), system-accounts (Laba Tahun Berjalan / Laba Ditahan belum dipetakan, block), do-uninvoiced (surat jalan Submitted s.d. akhir tahun yang belum ditagih, warn). Pemeriksaan tambahan: ar-subledger (Piutang di Buku Besar vs sisa tagihan invoice + saldo awal piutang per Customer, block), customer-deposit-subledger (Uang Muka Customer di Buku Besar vs sisa uang muka per Customer, block), dan ap-subledger (Hutang di Buku Besar vs sisa tagihan invoice pembelian + saldo awal hutang per Supplier, block); ketiganya memakai saldo hari ini, hanya untuk mitra yang punya baris ledger atau dokumen (invoice, uang muka, pemakaian uang muka) di tahun itu, butir berkunci Party:<id> atau Party:none:<id tahun buku> (baris tanpa party bertanggal di tahun itu). Lalu inventory-vs-gl (saldo akun persediaan di Buku Besar per akhir tahun vs nilai buku persediaan, Surat Jalan yang belum ditagih per akhir tahun diperhitungkan, butir berkunci Account:<id akun>, block; bila akun persediaan dipindah (remap INVENTORY atau ganti akun item) sesudah akhir tahun, yang memblokir hanya butir Total:<id tahun buku>) dan inventory-vs-gl-notes (warn: angka per akun yang tidak tepat karena pemindahan akun itu, atau akun yang nilai persediaannya tidak tersedia sebelum tanggal nilai awal buku nilai, tanpa nominal). Lalu empat cek register per hari terakhir tahun itu, sehingga transaksi tahun berikutnya yang sudah diposting tidak dihitung, block, butir berkunci Account:<id akun>: fixed-asset-register (akun aset tetap dan akumulasi penyusutan di Buku Besar vs register aset), guarantee-register (uang jaminan vs jaminan yang belum kembali), employee-advance-register (uang muka karyawan vs uang muka per karyawan), reimbursement-payable-register (hutang reimburse karyawan, kredit dikurangi debit, vs reimbursement disetujui yang belum dibayar); rinciannya lewat hc_run (saldo hari ini), pg_summary dan payreq_advances_ledger dengan asOf akhir tahun. Dua peringatan (warn): recurring-backlog (jatuh tempo template jurnal berulang aktif di tahun itu yang belum punya jurnal) dan expense-cutoff (reimbursement atau pertanggungjawaban uang muka bertanggal belanja di tahun itu yang dibebankan di tahun lain atau belum dibebankan; amount = bagian itu, butir berkunci PaymentRequest:<id>). Selisih ledger lama yang tercatat di baseline dengan nominal yang sama ditandai baselined dan tidak memblokir; untuk ar-subledger, customer-deposit-subledger, ap-subledger, inventory-vs-gl, dan keempat cek register selisih bertanda sama yang tidak lebih besar dari baseline juga baselined (Total: terhadap jumlah baseline per akun).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `settings` / `view`, capability `doc.cancel`)
- **Catatan akses:** GET di /api/fiscal-years terbuka bagi semua user login, tetapi endpoint ini memerlukan capability doc.cancel karena menyebut dokumen. Lewat AIRA juga butuh izin lihat modul settings: daftarnya menyebut dokumen dan selisih, bukan data acuan.
- **Handler:** `GET /api/fiscal-years/:id/close-checklist` (src/routes/fiscalYears.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "fy_close_checklist",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ fiscalYear: { id, name, startDay, endDay, isClosed }, canClose, blocking, warnings, chec>"
}
```

**Isi hasil:** { fiscalYear: { id, name, startDay, endDay, isClosed }, canClose, blocking, warnings, checks: [{ id, severity: block|warn, status: ok|fail, count, baselinedCount, items: [{ key, kind, label, date?, amount?, baselined? }] (maks. 50 per cek) }] }.

**Prasyarat**

- Capability doc.cancel.

**Error umum**

- 400: tahun buku tidak ditemukan
- 403: tanpa capability doc.cancel

**Tool terkait:** [`fy_close`](#fy_close), [`fy_list`](#fy_list), [`fy_month_check`](#fy_month_check)

### fy_create

**Ringkasan:** Membuat tahun buku baru (nama unik, startDate < endDate, tidak boleh tumpang tindih dengan tahun buku lain).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `POST /api/fiscal-years` (src/routes/fiscalYears.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama. |
| `startDate` | body | `date` | ya | Tanggal awal (YYYY-MM-DD). |
| `endDate` | body | `date` | ya | Tanggal akhir (YYYY-MM-DD). |

**Contoh pemanggilan**

```json
{
  "tool": "fy_create",
  "args": {
    "name": "<name>",
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat tahun buku <name> (2026-01-31 s/d 2026-01-31)?"
}
```

**Isi hasil:** Tahun buku yang dibuat.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya membuka periode baru untuk posting.

**Teks konfirmasi:** Buat tahun buku {name} ({startDate} s/d {endDate})?

**Error umum**

- 400: tanggal mulai harus sebelum akhir
- 400: bertumpang tindih
- 409: nama sudah dipakai

**Tool terkait:** [`fy_list`](#fy_list)

### fy_list

**Ringkasan:** Daftar tahun buku (nama, rentang tanggal, status isClosed). Dipakai untuk mengetahui periode yang masih terbuka sebelum memposting.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `settings` / `view`)
- **Catatan akses:** Terbuka untuk semua pengguna AIRA tanpa izin modul di atas, seperti rutenya untuk semua user login.
- **Handler:** `GET /api/fiscal-years` (src/routes/fiscalYears.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "fy_list",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array tahun buku terurut terbaru.>"
}
```

**Isi hasil:** Array tahun buku terurut terbaru.

**Tool terkait:** [`fy_close`](#fy_close), [`fy_close_checklist`](#fy_close_checklist)

### fy_month_check

**Ringkasan:** Cek akhir bulan: apa yang masih terbuka di satu bulan, sebelum bulan itu dikunci. Hanya membaca; tidak mengunci atau menutup apa pun. Memakai pemeriksaan daftar cek tutup buku (arti tiap id ada di fy_close_checklist) dengan rentang satu bulan: draft, penyusutan, transaksi berulang yang belum diposting, belanja karyawan yang dibebankan di bulan lain, jurnal vs buku besar, serta piutang, hutang, uang muka Customer, persediaan, aset tetap, uang jaminan, uang muka karyawan, dan hutang reimburse karyawan vs Buku Besar per hari terakhir bulan itu. Ditambah tiga peringatan bulanan: stt-unbilled (STT s.d. akhir bulan yang belum ditagih penuh; amount = hutang belum tertagihnya), cash-unreconciled (akun kas/bank yang rekonsiliasi selesainya belum mencakup akhir bulan; date = tanggal terakhir yang tercakup, kosong bila belum pernah; amount = saldo buku), dan negative-stock (stok di bawah nol per gudang per akhir bulan; jumlahnya di quantity). severity block = juga akan menolak tutup buku tahunnya bila dibiarkan, warn = peringatan. Butir piutang, hutang, atau uang muka Customer dengan historyOnly=true: selisihnya hanya ada per akhir bulan itu, hari ini saldonya sudah cocok (riwayat lama yang tidak bisa disusun ulang, atau salah catat yang sudah dikoreksi di bulan sesudahnya); jangan dikoreksi, dan bila hanya itu temuannya, pemeriksaannya warn. Dua belas bulan yang clean berarti fy_close_checklist tidak punya butir pemblokir baru. Transaksi bulan sesudahnya tidak menambah selisih di bulan ini; status dokumen (sudah ditagih, sudah diposting, sudah direkonsiliasi) dan historyOnly dibaca menurut keadaan sekarang.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `journal` / `view`, capability `doc.cancel`)
- **Catatan akses:** GET di /api/fiscal-years terbuka bagi semua user login, tetapi endpoint ini memerlukan izin lihat Jurnal dan capability doc.cancel karena menyebut dokumen, saldo bank, dan klaim karyawan.
- **Handler:** `GET /api/fiscal-years/month-check` (src/routes/fiscalYears.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `month` | query | `string` | ya | Bulan yang dicek, format YYYY-MM (mis. 2026-11). |
| `check` | query | `string` | tidak | id satu pemeriksaan (mis. drafts-ledger): hanya pemeriksaan itu yang ditampilkan, dengan sampai 50 butir. Hitungan clean, blocking, dan warnings tetap untuk seluruh bulan. |

**Contoh pemanggilan**

```json
{
  "tool": "fy_month_check",
  "args": {
    "month": "<month>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ month, startDay, endDay, ended (false = bulan belum selesai, jatuh tempo yang belum tiba>"
}
```

**Isi hasil:** { month, startDay, endDay, ended (false = bulan belum selesai, jatuh tempo yang belum tiba ikut tampil), fiscalYear: { id, name, startDay, endDay, isClosed }, clean, blocking, warnings, checks: [{ id, severity: block|warn, status: ok|fail, count, baselinedCount, items: [{ key, kind, label, date?, amount?, quantity?, baselined?, historyOnly? }] (maks. 10 per cek; count = jumlah sebenarnya) }] }. Yang gagal ditaruh paling atas, block sebelum warn.

**Prasyarat**

- Izin lihat Jurnal dan capability doc.cancel.
- Bulan itu masuk satu tahun buku.

**Error umum**

- 400 MONTH_INVALID: bulan bukan YYYY-MM
- 400 FISCAL_YEAR_MISSING: belum ada tahun buku untuk bulan itu
- 400 MONTH_SPANS_YEARS: bulan itu masuk dua tahun buku; pakai fy_close_checklist tiap tahunnya
- 400 MONTH_CHECK_UNKNOWN: id pemeriksaan tidak dikenal
- 403: tanpa izin lihat Jurnal atau tanpa capability doc.cancel

**Tool terkait:** [`fy_close_checklist`](#fy_close_checklist), [`period_lock_get`](#period_lock_get), [`period_lock_set`](#period_lock_set)

### fy_reopen

**Ringkasan:** Membuka kembali tahun buku yang sudah ditutup, dengan alasan wajib: jurnal penutup CLOSE-<nama> yang aktif dibatalkan (status Cancelled, tetap tersimpan beserta alasannya; tidak dihapus) dan status ditutup dicabut sehingga periode bisa diposting lagi. Ditolak bila tahun buku sesudahnya masih ditutup atau kunci periode mencakup tanggal akhir tahun ini.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/fiscal-years/:id/reopen` (src/routes/fiscalYears.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | ya | Alasan membuka kembali (5-500 karakter); disimpan di jurnal penutup yang dibatalkan dan riwayat tahun buku. |

**Contoh pemanggilan**

```json
{
  "tool": "fy_reopen",
  "args": {
    "id": "<id>",
    "reason": "<reason>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "BUKA KEMBALI tahun buku <id> dengan alasan \"<reason>\"? Jurnal penutup akan dibatalkan."
}
```

**Isi hasil:** Tahun buku yang dibuka kembali.

**Efek pembukuan/stok:** Membatalkan jurnal penutup CLOSE-<nama> yang aktif (status Cancelled dengan alasan, baris ledger-nya ikut dibatalkan, saldo 3.2 dan 3.4 dikembalikan sebesar laba tahun itu; jurnal tidak dihapus), membuka periode (saldo tersimpan akun pendapatan & beban tidak berubah), dan mencatat satu baris riwayat buka kembali (fiscal_year_events). Penutupan berikutnya bernomor CLOSE-<nama>-R2, -R3, ...

**Teks konfirmasi:** BUKA KEMBALI tahun buku {id} dengan alasan "{reason}"? Jurnal penutup akan dibatalkan.

**Prasyarat**

- Capability doc.cancel.
- Tahun buku berstatus ditutup.
- Tidak ada tahun buku sesudahnya yang masih ditutup.
- Kunci periode sebelum tanggal akhir tahun buku ini.

**Error umum**

- 400 FY_LATER_CLOSED: tahun buku sesudahnya masih ditutup; buka kembali tahun itu dulu
- 400 PERIOD_LOCKED: kunci periode mencakup tanggal akhir tahun buku; mundurkan kunci periode dulu
- 400: alasan kosong, kurang dari 5 karakter, atau lebih dari 500 karakter
- 400: tahun buku belum ditutup
- 400: tahun buku tidak ditemukan
- 403: tanpa capability doc.cancel atau tanpa izin edit modul settings

**Tool terkait:** [`fy_close`](#fy_close)

### je_cancel

**Ringkasan:** Membatalkan jurnal yang dibuat manusia (sumber MANUAL, IMPORT, RECURRING, atau CASH_BOOK) dengan membalik saldo akun (DR/CR ditukar) dan menandai status Cancelled. Butuh capability doc.cancel. Ditolak: jurnal di tahun buku tertutup; jurnal bersumber lain (tutup buku, penyusutan, saldo awal, offset uang muka, dokumen sumber seperti pembayaran, faktur, STT, produksi, HPP, revisi harga PI); jurnal lama yang sumbernya tidak tercatat (koreksi lewat jurnal balik manual); refund uang muka customer/supplier (dibatalkan lewat cdep_refund_cancel/vdep_refund_cancel); dan jurnal yang terhubung ke stok, aplikasi uang muka, GA, pengajuan dana, atau uang jaminan: batalkan dari modul asalnya atau buat jurnal koreksi.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`, capability `doc.cancel`)
- **Handler:** `PATCH /api/journals/:id/cancel` (src/routes/journals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal. |

**Contoh pemanggilan**

```json
{
  "tool": "je_cancel",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan (reverse) jurnal <id>?"
}
```

**Isi hasil:** Konfirmasi pembatalan / jurnal berstatus Cancelled.

**Efek pembukuan/stok:** Membalik saldo akun & saldo pihak, ledger ditandai batal. Tidak ada efek stok dan tidak ada efek ke dokumen modul lain (jurnal modul ditolak).

**Teks konfirmasi:** Batalkan (reverse) jurnal {id}?

**Prasyarat**

- Jurnal bersumber MANUAL, IMPORT, RECURRING, atau CASH_BOOK yang belum dibatalkan, tidak terhubung ke dokumen modul lain.
- Tahun buku dokumen dan jurnalnya masih terbuka.
- User memiliki capability doc.cancel; bila jurnal memuat akun kontrol, PPN, atau akun register, juga journal.control (kecuali baris kasbon jurnal Buku Kas).

**Error umum**

- 404: tidak ditemukan
- 400: sudah dibatalkan
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 JOURNAL_USE_DEPOSIT_REFUND_CANCEL: jurnal refund uang muka; batalkan lewat cdep_refund_cancel/vdep_refund_cancel (tombol "Batalkan refund" di menu Uang Muka)
- 400 JOURNAL_NOT_MANUAL: jurnal bukan buatan manusia (sumber modul/sistem, atau jurnal lama yang sumbernya tidak tercatat), atau terhubung ke dokumen modul (pembayaran, stok, aplikasi/offset uang muka, tutup buku, penyusutan, revisi harga, GA, pengajuan dana, uang jaminan); batalkan dari dokumen sumbernya atau buat jurnal balik manual
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan dokumen ini lebih dulu; tidak ada yang dibalik dua kali. Muat ulang lalu periksa statusnya.
- 400 ACCOUNT_CONTROL: jurnal memuat akun kontrol (Piutang, Hutang, Uang Muka, Persediaan, Hutang Belum Tagih) atau akun PPN, atau akun register (aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, hutang reimburse karyawan), dan user tidak memegang journal.control; minta Admin membatalkannya. Jurnal kasbon dari Buku Kas (CASH_BOOK) ke Uang Muka Karyawan cukup doc.cancel
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 JOURNAL_LINKED_FIXED_ASSET: jurnalnya adalah jurnal perolehan aset tetap yang masih terdaftar (pesan menyebut nomor FA); batalkan pendaftaran asetnya dulu (fa_cancel_registration)
- 400 CASH_BOOK_ADVANCE_EXCEEDED: jurnal kasbon (uang_muka) Buku Kas yang sudah dikembalikan karyawannya; batalkan jurnal pengembaliannya dulu, atau pindahkan lewat kas_baris_tetapkan_karyawan
- 400 ADVANCE_OPENING_UNCOVERED: jurnal ini memuat saldo Uang Muka Karyawan yang sudah didaftarkan sebagai saldo awal kasbon seorang karyawan; saldo awal itu dibatalkan dulu oleh manusia pemegang journal.control
- 400 JOURNAL_REPAIR_USE_UNDO: jurnal koreksi dari skrip perbaikan data lama (sourceKey REPAIR:...); hanya operator yang bisa membaliknya lewat undo run perbaikannya, dengan persetujuan akuntan

**Tool terkait:** [`je_get`](#je_get), [`je_create`](#je_create)

### je_create

**Ringkasan:** Membuat jurnal manual langsung berstatus Submitted (tidak ada draft) pada tahun buku terbuka sesuai tanggal. Minimal 2 baris bernilai, total debit harus tepat sama dengan total kredit (tanpa toleransi), maksimal 2 angka desimal, dan satu baris tidak boleh berisi debit sekaligus kredit. Akun harus akun detail aktif; akun kontrol (piutang, hutang, persediaan, PPN, hutang belum ditagih) serta akun aset tetap dan akumulasi penyusutan butuh journal.control; akun uang muka Customer/Supplier, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan tidak pernah bisa dijurnal manual (lewat modulnya). Respons berisi warnings bila jurnal menyentuh akun register Aset Tetap: tautkan jurnal itu ke asetnya; sampaikan peringatan ini ke pengguna.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Catatan akses:** Baris ke akun kontrol (Piutang Usaha, Hutang Usaha, Persediaan, PPN Masukan/Keluaran, Hutang Belum Tagih) butuh capability journal.control (default hanya Admin). Akun Uang Muka Customer/Supplier dan Uang Muka Karyawan ditolak walau punya journal.control; koreksinya lewat modul Uang Muka, dan untuk karyawan lewat Pengajuan Dana atau baris kasbon Buku Kas.
- **Handler:** `POST /api/journals` (src/routes/journals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal jurnal (YYYY-MM-DD); harus jatuh di tahun buku terbuka. |
| `narration` | body | `string` | ya | Keterangan jurnal. |
| `items` | body | `array<object>` | ya | Minimal 2 baris: accountId*, debit, credit (tepat satu > 0, maksimal 2 desimal), partyId (wajib di akun Piutang Usaha = Customer atau Both dan Hutang Usaha = Supplier atau Both; dilarang di akun lain), description. |
| `items[].accountId` | body | `string` | ya |  |
| `items[].debit` | body | `number` | tidak |  |
| `items[].credit` | body | `number` | tidak |  |
| `items[].partyId` | body | `string` | tidak |  |
| `items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "je_create",
  "args": {
    "date": "2026-01-31",
    "narration": "<narration>",
    "items": [
      {
        "accountId": "<id>"
      }
    ]
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting jurnal manual tanggal 2026-01-31 (<narration>) dengan [...] baris?"
}
```

**Isi hasil:** Jurnal yang dibuat (id, entryNumber, items, warnings).

**Efek pembukuan/stok:** Jurnal JV-… (sumber MANUAL) langsung diposting ke buku besar tak-terhapus; saldo akun diperbarui, saldo piutang/hutang pihak pada baris berpihak dihitung ulang dari dokumen ditambah penyesuaian manual. Tidak ada efek stok.

**Teks konfirmasi:** Posting jurnal manual tanggal {date} ({narration}) dengan {items} baris?

**Prasyarat**

- Tahun buku untuk tanggal tersebut terbuka.
- Akun pada baris adalah akun detail aktif.
- Baris ke akun kontrol (piutang, hutang, persediaan, PPN, hutang belum ditagih) atau ke akun aset tetap dan akumulasi penyusutan hanya untuk pemegang journal.control (Admin).

**Error umum**

- 400 JOURNAL_UNBALANCED: total debit tidak tepat sama dengan total kredit (tanpa toleransi)
- 400 LINES_TOO_FEW: kurang dari 2 baris bernilai
- 400 LINE_BOTH_SIDES: debit dan kredit sekaligus dalam satu baris
- 400 LINE_EMPTY: baris tanpa debit maupun kredit
- 400 LINE_AMOUNT_INVALID / LINE_AMOUNT_NEGATIVE / LINE_AMOUNT_PRECISION / LINE_AMOUNT_TOO_LARGE: nilai bukan angka, negatif, lebih dari 2 desimal, atau melebihi 9999999999999.99
- 400 ACCOUNT_NOT_FOUND / ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun tidak ada, akun grup, atau tidak aktif
- 400 ACCOUNT_CONTROL: akun kontrol, aset tetap, atau akumulasi penyusutan tanpa journal.control, atau akun uang muka Customer/Supplier, uang jaminan proyek, uang muka karyawan, atau hutang reimburse karyawan (selalu ditolak); pesannya menyebut modul yang benar
- 400 PARTY_REQUIRED: baris akun Piutang/Hutang Usaha tanpa pihak
- 400 PARTY_NOT_ALLOWED: pihak diisi di baris akun selain Piutang/Hutang Usaha
- 400 PARTY_TYPE_MISMATCH: Piutang hanya Customer, Hutang hanya Supplier; mitra bertipe Both boleh di keduanya (sisinya ditentukan akun)
- 400 PARTY_NOT_FOUND: pihak tidak ditemukan
- 400 PARTY_ROLE_AMBIGUOUS: akun dipetakan ke dua peran pihak; perbaiki pemetaan Akun Sistem
- 400 PERIOD_CLOSED / FISCAL_YEAR_MISSING: tahun buku untuk tanggal itu ditutup atau tidak ada
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`coa_flat`](#coa_flat), [`je_cancel`](#je_cancel)

### je_get

**Ringkasan:** Detail satu jurnal beserta baris debit/kredit per akun, pihak, dan status.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/journals/:id` (src/routes/journals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "je_get",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Jurnal lengkap (entryNumber, date, narration, status, items[], reversedBy { id, entryNumbe>"
}
```

**Isi hasil:** Jurnal lengkap (entryNumber, date, narration, status, items[], reversedBy { id, entryNumber } atau null: jurnal pembalik; jurnal Submitted yang dibalik bernilai nol bersama pembaliknya; sourceDocument { type, id, number } atau null: dokumen asal jurnal).

**Tool terkait:** [`je_list`](#je_list), [`je_cancel`](#je_cancel)

### je_list

**Ringkasan:** Daftar jurnal umum/buku besar dengan paging. Filter: status (Submitted/Cancelled/…), hideCancelled=true, accountId, startDate/endDate, search (nomor/narasi), sort, page, limit (maks 200).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/journals` (src/routes/journals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status jurnal. |
| `hideCancelled` | query | `boolean` | tidak | true = tanpa jurnal Cancelled; tidak berlaku bila status diisi. |
| `accountId` | query | `string` | tidak | Hanya jurnal yang punya baris di akun ini (UUID). |
| `startDate` | query | `date` | tidak | Tanggal jurnal mulai (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal jurnal sampai (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor jurnal, narasi, keterangan baris, atau nama/nomor akun. |
| `sort` | query | `string` | tidak | Urutan: date atau entryNumber; awalan - = menurun (bawaan -date). |
| `page` | query | `number` | tidak | Halaman mulai 1. |
| `limit` | query | `number` | tidak | Baris per halaman (bawaan 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "je_list",
  "args": {
    "status": "Draft",
    "hideCancelled": true
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: jurnal[] (header + baris item per akun, reversedBy { id, entryNumber } bila jurnal>"
}
```

**Isi hasil:** { data: jurnal[] (header + baris item per akun, reversedBy { id, entryNumber } bila jurnal ini dibalik oleh jurnal lain, mis. pasangan JV-…-CXL), total, page, limit }.

**Tool terkait:** [`je_get`](#je_get), [`je_create`](#je_create)

### period_lock_get

**Ringkasan:** Tanggal kunci periode bulanan saat ini (lockDate, YYYY-MM-DD atau null = tanpa kunci), siapa yang terakhir mengubahnya, dan 50 perubahan terakhir beserta alasannya. Posting, edit, dan pembatalan bertanggal pada atau sebelum lockDate ditolak PERIOD_LOCKED.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/period-lock` (src/routes/periodLock.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "period_lock_get",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ lockDate, updatedAt, updatedBy: { id, fullName } | null, logs: [{ id, oldDate, newDate, >"
}
```

**Isi hasil:** { lockDate, updatedAt, updatedBy: { id, fullName } | null, logs: [{ id, oldDate, newDate, reason, createdAt, user }] }.

**Tool terkait:** [`period_lock_set`](#period_lock_set), [`fy_list`](#fy_list)

### period_lock_set

**Ringkasan:** Mengatur, memajukan, memundurkan, atau membuka (clear=true, tanpa lockDate) kunci periode bulanan. Setelah dikunci, semua posting, edit, dan pembatalan bertanggal pada atau sebelum lockDate ditolak PERIOD_LOCKED (kecuali quotation, SO, PO, proforma, inquiry, surat jalan sementara). Memundurkan atau membuka kunci wajib alasan dan tercatat di riwayat. Butuh capability period.lock (default hanya Admin).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `journal` / `edit`, capability `period.lock`)
- **Handler:** `PUT /api/period-lock` (src/routes/periodLock.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `lockDate` | body | `string` | tidak | Tanggal kunci baru YYYY-MM-DD (harus sebelum hari ini, hari bisnis WIB). Wajib kecuali clear=true. |
| `clear` | body | `boolean` | tidak | true untuk membuka kunci (tanpa lockDate); butuh alasan. |
| `reason` | body | `string` | tidak | Alasan perubahan (maks. 500 karakter); wajib minimal 5 karakter saat kunci dimundurkan atau dibuka. |

**Contoh pemanggilan**

```json
{
  "tool": "period_lock_set",
  "args": {
    "lockDate": "<lockDate>",
    "clear": true
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah kunci periode bulanan sesuai rincian (lockDate baru, atau clear=true untuk membuka kunci)? Dokumen bertanggal sampai tanggal kunci tidak bisa diposting, diubah, atau dibatalkan."
}
```

**Isi hasil:** { message, lockDate, previousLockDate, changed, logId } (changed=false bila tanggalnya sama; tidak ada riwayat baru).

**Efek pembukuan/stok:** Tidak membuat jurnal. Mengubah tanggal kunci periode global (period_lock) dan menulis satu baris riwayat (period_lock_logs: tanggal lama, tanggal baru, alasan, user). Menunggu posting yang sedang berjalan selesai.

**Teks konfirmasi:** Ubah kunci periode bulanan sesuai rincian (lockDate baru, atau clear=true untuk membuka kunci)? Dokumen bertanggal sampai tanggal kunci tidak bisa diposting, diubah, atau dibatalkan.

**Prasyarat**

- Capability period.lock.
- Alasan diisi bila tanggal dimundurkan atau kunci dibuka.

**Error umum**

- 400 PERIOD_LOCK_NOT_PAST: tanggal kunci hari ini atau sesudahnya; hanya hari yang sudah lewat yang bisa dikunci
- 400 PERIOD_LOCK_REASON_REQUIRED: memundurkan atau membuka kunci tanpa alasan minimal 5 karakter
- 400: lockDate dan clear sama-sama kosong atau diisi bersamaan, format tanggal bukan YYYY-MM-DD atau tanggal tidak ada, alasan lebih dari 500 karakter
- 403: tanpa capability period.lock atau tanpa izin edit modul journal

**Tool terkait:** [`period_lock_get`](#period_lock_get), [`fy_close`](#fy_close)

### sysacct_get

**Ringkasan:** Pemetaan akun sistem (role → akun COA) untuk auto-posting GL, mis. Piutang, Hutang, Persediaan, HPP, Uang Muka Karyawan, Laba Ditahan, serta daftar role yang tersedia dan mana yang wajib.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `settings` / `view`)
- **Catatan akses:** Terbuka untuk semua pengguna AIRA tanpa izin modul di atas, seperti rutenya untuk semua user login. formerResidues memuat saldo, jadi hanya bagi pemegang izin lihat Bagan Akun atau Pengaturan. Mengubahnya butuh izin edit Pengaturan.
- **Handler:** `GET /api/system-accounts` (src/routes/systemAccounts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "sysacct_get",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ mappings: per role → akun[], roles: definisi role akun sistem (+ usage: posting = dibaca>"
}
```

**Isi hasil:** { mappings: per role → akun[], roles: definisi role akun sistem (+ usage: posting = dibaca posting otomatis, default = pengisi awal pilihan akun, manual = hanya jurnal manual, belum = belum dipakai kode; balanceMoves: saldo ikut dipindah), formerResidues: akun lama role neraca yang masih bersaldo; tidak ada di jawaban bila pemanggil tidak berhak melihat saldo }.

**Tool terkait:** [`sysacct_update`](#sysacct_update), [`sysacct_sweep`](#sysacct_sweep)

### sysacct_sweep

**Ringkasan:** Memindahkan sisa saldo di akun lama sebuah role neraca (akun asal jurnal reklas pemetaan akun sistem sebelumnya, mis. setelah invoice lama dibatalkan) ke akun yang dipetakan sekarang, lewat jurnal reklas SYSTEM_DOC bertanggal hari ini (per pihak untuk Piutang/Hutang/Uang Muka). Hanya role Admin. Tanpa sisa saldo tidak memposting apa pun. Daftar sisa saldo ada di sysacct_get (formerResidues) dan cek kesehatan 'Former Role Accounts'.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `POST /api/system-accounts/:role/sweep` (src/routes/systemAccounts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `role` | path | `string` | ya | Kunci role neraca satu-akun, mis. AR, AP, INVENTORY, CUSTOMER_DEPOSIT. |
| `reason` | body | `string` | ya | Alasan reklas (min 5 karakter), masuk narasi jurnal. |

**Contoh pemanggilan**

```json
{
  "tool": "sysacct_sweep",
  "args": {
    "role": "<role>",
    "reason": "<reason>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Pindahkan sisa saldo akun lama role <role> ke akun yang dipetakan sekarang? Alasan: <reason>"
}
```

**Isi hasil:** { message, transfers: [{ role, fromAccount, toAccount, amount, partyCount, journalNumbers }] } (kosong bila tidak ada sisa).

**Efek pembukuan/stok:** Memposting jurnal reklas SYSTEM_DOC (akun lama ke akun yang dipetakan sekarang, hari ini) untuk setiap akun lama role ini yang masih bersaldo. Tidak bisa dibatalkan dari menu Jurnal.

**Teks konfirmasi:** Pindahkan sisa saldo akun lama role {role} ke akun yang dipetakan sekarang? Alasan: {reason}

**Prasyarat**

- Role dipetakan ke tepat satu akun detail aktif.
- Tahun buku hari ini terbuka dan tidak terkunci.

**Error umum**

- 403: hanya Admin
- 400: role tidak valid / reason kurang dari 5 karakter
- 400 SWEEP_ROLE_INVALID: role bukan role neraca satu-akun (role laba rugi tidak direklas)
- 400 ACCOUNT_MAPPING_MISSING: role belum dipetakan
- 400 ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun yang dipetakan sekarang bukan akun detail aktif
- 400 PERIOD_CLOSED / PERIOD_LOCKED / FISCAL_YEAR_MISSING: tanggal hari ini tidak bisa diposting
- 400 REMAP_BALANCE_CHANGED: ada posting ke akun lama selama reklas; ulangi

**Tool terkait:** [`sysacct_get`](#sysacct_get), [`sysacct_update`](#sysacct_update)

### sysacct_update

**Ringkasan:** Mengubah pemetaan akun sistem (mappings: role+accountId+sortOrder; clearRoles: melepas role non-wajib). Hanya role Admin (dicek eksplisit). Mempengaruhi SEMUA posting otomatis berikutnya. Memindah role neraca satu-akun (mis. Piutang, Hutang, Persediaan, Uang Muka) dari akun yang masih bersaldo ditolak kecuali transferBalance=true dengan reason: saldo seluruh riwayat akun lama direklas ke akun baru (per pihak untuk Piutang/Hutang/Uang Muka) dalam satu jurnal SYSTEM_DOC bertanggal hari ini. Role laba rugi (mis. HPP, Retur Penjualan) dipindah tanpa reklas; riwayat tetap di akun lama.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `PUT /api/system-accounts` (src/routes/systemAccounts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `mappings` | body | `array<object>` | tidak |  |
| `mappings[].role` | body | `string` | ya |  |
| `mappings[].accountId` | body | `uuid` | ya |  |
| `mappings[].sortOrder` | body | `number` | tidak |  |
| `clearRoles` | body | `array<string>` | tidak | Roles yang ingin dilepas total (set ke kosong). Tidak boleh role wajib. |
| `transferBalance` | body | `boolean` | tidak | Pindahkan saldo akun lama role neraca ke akun baru lewat jurnal reklas hari ini. Wajib dengan reason. |
| `reason` | body | `string` | tidak | Alasan reklas (min 5 karakter), masuk narasi jurnal. Wajib bila transferBalance. |

**Contoh pemanggilan**

```json
{
  "tool": "sysacct_update",
  "args": {
    "mappings": [
      {
        "role": "<role>",
        "accountId": "00000000-0000-0000-0000-000000000000"
      }
    ],
    "clearRoles": []
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah pemetaan akun sistem ([...] pemetaan, lepas [...], pindahkan saldo: {transferBalance})? Berdampak pada semua posting otomatis."
}
```

**Isi hasil:** Pemetaan terbaru + transfers (reklas per role: akun lama/baru, jumlah, jumlah pihak, nomor jurnal).

**Efek pembukuan/stok:** Dengan transferBalance memposting jurnal reklas SYSTEM_DOC (akun lama ke akun baru, hari ini) untuk role neraca yang dipindah; tanpa itu tidak memposting. Menentukan akun DR/CR semua jurnal otomatis berikutnya (penjualan, pembelian, HPP, uang muka, penutupan buku). Salah petakan = pembukuan salah.

**Teks konfirmasi:** Ubah pemetaan akun sistem ({mappings} pemetaan, lepas {clearRoles}, pindahkan saldo: {transferBalance})? Berdampak pada semua posting otomatis.

**Prasyarat**

- Akun tujuan aktif, bukan akun grup, dan bertipe akar sesuai role (hanya pasangan role-akun yang berubah diperiksa).
- Role wajib tidak boleh dikosongkan.
- Role neraca yang dipindah dari akun bersaldo butuh transferBalance=true dan reason; tahun buku hari ini harus terbuka dan tidak terkunci.

**Error umum**

- 403: hanya Admin
- 400: role tidak valid / role wajib dilepas
- 400 ACCOUNT_GROUP / ACCOUNT_INACTIVE / ACCOUNT_ROOT_TYPE: akun baru untuk sebuah role adalah akun grup, nonaktif, atau bertipe akar berbeda dari yang diharapkan role
- 400 ACCOUNT_ROLE_CONFLICT: dua role berbeda arti (mis. Piutang dan Persediaan) dipetakan ke satu akun
- 400 ACCOUNT_HAS_BALANCE: akun lama role neraca masih bersaldo; respons memuat balances (role, akun lama/baru, jumlah, jumlah pihak). Ulangi dengan transferBalance=true dan reason, atau jangan pindahkan role itu
- 400: transferBalance tanpa reason (min 5 karakter)
- 400 PERIOD_CLOSED / PERIOD_LOCKED / FISCAL_YEAR_MISSING: tanggal hari ini tidak bisa diposting; pemetaan tidak berubah
- 400 REMAP_BALANCE_CHANGED: ada posting ke akun lama selama reklas; tidak ada yang disimpan, ulangi
- 400 ACCOUNT_SHARED_WITH_ROLE: akun lama juga dipakai role lain (saldo tidak bisa dipisah per role; simpan tanpa transferBalance), atau dua role bersaldo meninggalkan satu akun sekaligus (pindahkan satu per satu)
- 400 REMAP_CHAIN: role neraca pindah ke akun yang ditinggalkan role neraca lain dalam simpanan yang sama (mis. tukar akun); pindahkan satu role per simpan
- 400 ROLE_CLEAR_HAS_BALANCE: role neraca dilepas padahal akunnya masih bersaldo; pindahkan ke akun lain beserta saldonya
- 400 INVENTORY_ACCOUNT_ITEMS: Persediaan dipindah sementara barang bersaldo stok memakai akun lama sebagai akun persediaannya sendiri; kosongkan akun barang itu dulu

**Tool terkait:** [`sysacct_get`](#sysacct_get), [`coa_flat`](#coa_flat), [`sysacct_sweep`](#sysacct_sweep)

### tax_create_config

**Ringkasan:** Menambah konfigurasi pajak baru (nama, tarif persen, tipe sales/purchase/withholding, akun GL opsional).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `POST /api/tax/config` (src/routes/tax.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama. |
| `rate` | body | `number` | ya | Tarif dalam persen (mis. 11). |
| `type` | body | enum: `sales`, `purchase`, `withholding` | ya | sales = PPN keluaran, purchase = PPN masukan, withholding = PPh dipotong. |
| `accountId` | body | `string` | tidak | ID akun COA. |

**Contoh pemanggilan**

```json
{
  "tool": "tax_create_config",
  "args": {
    "name": "<name>",
    "rate": 1,
    "type": "sales"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tambah konfigurasi pajak <name> 1% (sales)?"
}
```

**Isi hasil:** Konfigurasi yang dibuat.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya master konfigurasi pajak.

**Teks konfirmasi:** Tambah konfigurasi pajak {name} {rate}% ({type})?

**Tool terkait:** [`tax_get_config`](#tax_get_config)

### tax_delete_config

**Ringkasan:** Menghapus konfigurasi tarif pajak (PPN/PPh) dari master. Dokumen yang sudah diposting tidak berubah.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/tax/config/:id` (src/routes/tax.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "tax_delete_config",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "HAPUS konfigurasi pajak <id>?"
}
```

**Isi hasil:** Konfirmasi penghapusan.

**Efek pembukuan/stok:** Tidak ada jurnal; menghapus master konfigurasi pajak (permanen).

**Teks konfirmasi:** HAPUS konfigurasi pajak {id}?

**Tool terkait:** [`tax_get_config`](#tax_get_config)

### tax_get_config

**Ringkasan:** Daftar konfigurasi tarif pajak (PPN penjualan/pembelian, PPh potong) beserta akun GL terkait.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `settings` / `view`)
- **Catatan akses:** Terbuka untuk semua pengguna AIRA tanpa izin modul di atas, seperti rutenya untuk semua user login. Mengubahnya butuh izin edit Pengaturan.
- **Handler:** `GET /api/tax/config` (src/routes/tax.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "tax_get_config",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array konfigurasi pajak (name, rate, type, accountId, isActive).>"
}
```

**Isi hasil:** Array konfigurasi pajak (name, rate, type, accountId, isActive).

**Tool terkait:** [`tax_report`](#tax_report)

### tax_report

**Ringkasan:** Laporan pajak bulanan untuk rentang startDate-endDate (wajib): PPN keluaran dari faktur penjualan dan PPN masukan dari faktur pembelian berstatus Submitted/Paid/PartiallyPaid/Overdue, dikelompokkan per bulan. PPN dihitung dari jumlah sebelum pajak. PPh belum dihitung di laporan ini (pph selalu null, bukan nol): lihat taxSummary.pph per invoice (si_get, pi_get).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `reports` / `view`)
- **Catatan akses:** Butuh izin lihat modul Laporan (requirePerm reports), sama dengan laporan lain. Konfigurasi pajak (tax_get_config) tetap terbuka bagi semua user login.
- **Handler:** `GET /api/tax/report` (src/routes/tax.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | ya | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | ya | Tanggal akhir (YYYY-MM-DD). |

**Contoh pemanggilan**

```json
{
  "tool": "tax_report",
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
  "data": "<{ months[] { month, ppnKeluaran, ppnMasukan, pph, net }, totals, glCheck { output, input }>"
}
```

**Isi hasil:** { months[] { month, ppnKeluaran, ppnMasukan, pph, net }, totals, glCheck { output, input } }. pph null = belum dihitung, jangan disebut Rp 0. glCheck = PPN laporan dibanding mutasi akun PPN di Buku Besar pada rentang yang sama ({ accounts[], report, gl, difference = report - gl }; null bila rentang tidak dapat dibandingkan). Selisih input wajar: PPN pembelian saat ini dibukukan ke biaya atau persediaan, bukan ke akun PPN Masukan; selisih output biasanya retur penjualan atau jurnal manual.

**Error umum**

- 400: startDate dan endDate wajib diisi
- 403: tanpa izin lihat Laporan

**Tool terkait:** [`tax_get_config`](#tax_get_config)

### tax_update_config

**Ringkasan:** Mengubah konfigurasi pajak (nama, tarif, tipe, akun, aktif/nonaktif). Tidak mengubah faktur yang sudah diposting.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `PUT /api/tax/config/:id` (src/routes/tax.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `name` | body | `string` | tidak | Nama. |
| `rate` | body | `number` | tidak | Harga satuan. |
| `type` | body | enum: `sales`, `purchase`, `withholding` | tidak | Tipe/jenis (nilai valid mengikuti skema). |
| `accountId` | body | `string` | tidak | ID akun COA. |
| `isActive` | body | `boolean` | tidak | Status aktif. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["accountId"]`): `accountId`

**Contoh pemanggilan**

```json
{
  "tool": "tax_update_config",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah konfigurasi pajak <id>?"
}
```

**Isi hasil:** Konfigurasi setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; tarif baru dipakai untuk dokumen berikutnya.

**Teks konfirmasi:** Ubah konfigurasi pajak {id}?

**Tool terkait:** [`tax_get_config`](#tax_get_config)

