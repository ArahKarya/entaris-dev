Toolset Akuntansi memungkinkan AIRA membaca dan (dengan persetujuan) memelihara inti pembukuan Entaris: bagan akun (COA), jurnal umum/buku besar, tahun buku (periode dan tutup buku), pemetaan akun sistem untuk auto-posting, konfigurasi dan laporan pajak, aset tetap beserta penyusutannya, dan antrian backfill HPP. Hampir semua tool tulis di sini bersifat critical karena langsung memengaruhi saldo buku besar; tool baca aman dipanggil otomatis. Pengajuan pembayaran dan persetujuan dokumen punya toolset sendiri (lihat Pengajuan Pembayaran dan Persetujuan).

### Alur bisnis

Entaris memakai pembukuan double-entry otomatis: setiap transaksi (faktur, pembayaran, stok, penyusutan) menghasilkan jurnal seimbang yang masuk ke buku besar tak-terhapus (`AccountingLedgerEntry`). Toolset ini adalah jalur manual/administratif di sekitar itu.

1. **Bagan akun (COA)**: pohon akun bernomor bertitik (`1.1.1`, `2.1.1`, ...). Digit pertama menentukan golongan: 1 Aset, 2 Kewajiban, 3 Ekuitas, 4 dan 7 Pendapatan, 5, 6, dan 8 Beban. Tipe akun selalu diturunkan dari digit pertama; nilai `rootType`/`accountType` yang berbeda ditolak. Akun grup (`isGroup`) hanya pengelompok dan tidak boleh dijurnal; transaksi selalu ke akun detail aktif. Cari `accountId` lewat `coa_flat` sebelum membuat jurnal atau pengajuan.
2. **Jurnal manual**: `je_create` memposting jurnal `JV-…` langsung berstatus Submitted (tidak ada draf). Dipakai untuk koreksi, transfer antar bank, dan penyesuaian. Aturannya sama dengan seluruh posting buku besar: minimal 2 baris bernilai, total debit tepat sama dengan total kredit (tanpa toleransi sen, `JOURNAL_UNBALANCED`), maksimal 2 desimal, akun detail yang aktif. Baris ke akun kontrol (Piutang Usaha, Hutang Usaha, Persediaan, PPN Masukan/Keluaran, Hutang Belum Tagih) butuh capability `journal.control` (default hanya Admin, `ACCOUNT_CONTROL`); akun Uang Muka Customer/Supplier selalu ditolak, koreksinya lewat modul Uang Muka. **Akun register** harus sama dengan catatan modulnya: akumulasi penyusutan (1.7.x) butuh `journal.control` dan jurnalnya dibalas dengan `warnings` untuk menautkannya ke aset (sampaikan ke pengguna); uang jaminan proyek (1.8) dan hutang reimburse karyawan selalu ditolak `ACCOUNT_CONTROL`, lewat modul Uang Jaminan Proyek (`pg_create`, `pg_settle`) atau Pengajuan Dana. Pihak (`partyId`) wajib di baris Piutang Usaha (Customer) dan Hutang Usaha (Supplier) dan dilarang di baris lain (`PARTY_REQUIRED`, `PARTY_NOT_ALLOWED`, `PARTY_TYPE_MISMATCH`); untuk beban, tulis nama Supplier di keterangan. Saldo piutang/hutang pihak dihitung ulang dari dokumen ditambah penyesuaian manual, juga saat jurnal dibatalkan. `je_cancel` hanya membatalkan jurnal buatan manusia: sumber MANUAL (`je_create`), IMPORT, RECURRING, atau CASH_BOOK (Draft Buku Kas), dan butuh capability `doc.cancel` (ditambah `journal.control` bila memuat akun kontrol, PPN, atau akun register). Jurnal dari modul lain (pembayaran, faktur, STT, HPP, uang muka, tutup buku, penyusutan, saldo awal) dan jurnal lama yang sumbernya tidak tercatat ditolak dengan `JOURNAL_NOT_MANUAL`; batalkan dari dokumen asalnya, atau buat jurnal balik manual dengan `je_create`.
3. **Saldo awal**: `coa_set_balance` menetapkan saldo akun neraca (aset, kewajiban, ekuitas) **per tanggal cut-over** (awal tahun buku terbuka paling awal, tersimpan saat saldo awal pertama diposting; `asOfDate` lain ditolak `OPENING_DATE_MISMATCH`). Selisih terhadap buku besar sebelum tanggal itu diposting sebagai satu jurnal `JV-…` bersumber OPENING bertanggal cut-over melawan Ekuitas Saldo Awal (3.1); input ulang mengganti jurnal saldo awal berkunci akun itu, nilai yang sama tidak menulis apa pun. Pendapatan/beban, akun kontrol (piutang, hutang, uang muka, hutang belum ditagih), persediaan, 3.1 dan 3.4 ditolak. Akun yang masih punya jurnal saldo awal lama tanpa kunci ditolak `OPENING_LEGACY_REVIEW` sampai akuntan menjalankan audit saldo awal. Bulan cut-over yang terkunci hanya bisa ditembus pemegang `period.lock` dari layar COA, tidak lewat AIRA.
4. **Tahun buku**: setiap posting wajib jatuh pada tahun buku yang terbuka (`getOpenFiscalYear`). `fy_create` membuat periode; `fy_close` menutup buku (jurnal `CLOSE-<nama>`); `fy_reopen` membukanya lagi. Periode yang ditutup menolak posting baru dengan kode `PERIOD_CLOSED`; tanggal yang tidak tercakup tahun buku mana pun ditolak dengan `FISCAL_YEAR_MISSING`. Di dalam tahun buku yang terbuka berlaku **kunci periode bulanan**: `period_lock_get` menampilkan tanggal kuncinya, dan posting, edit, atau pembatalan bertanggal pada atau sebelum tanggal itu ditolak dengan `PERIOD_LOCKED` (quotation, SO, PO, proforma, inquiry, dan surat jalan sementara dikecualikan karena tanpa efek GL/stok). `period_lock_set` memajukan, memundurkan, atau membuka kunci; butuh capability `period.lock` (default hanya Admin), dan memundurkan atau membuka kunci wajib alasan. Koreksi untuk bulan yang terkunci dibuat di periode terbuka, atau minta pemegang `period.lock` memundurkan kunci. Selama tutup atau buka buku tahun itu masih berjalan, posting ke tahun tersebut menunggu paling lama 3 detik lalu ditolak dengan `PERIOD_BUSY`; tidak ada yang tersimpan, jadi ulangi setelah proses itu selesai.
5. **Akun sistem**: `sysacct_get`/`sysacct_update` memetakan peran akun (Piutang, Hutang, Persediaan, HPP, Uang Muka Karyawan, Laba Ditahan, dst.) ke akun COA konkret. Semua auto-posting membaca pemetaan ini. Peran `ASSET_DISPOSAL_GAIN_LOSS` (Laba/Rugi Pelepasan Aset, bawaan 8.6) dan `EMPLOYEE_REIMBURSE_PAYABLE` (Hutang Reimburse Karyawan, tanpa bawaan, wajib akun khusus) bersifat opsional: tidak menahan posting lain bila kosong.
6. **Pajak**: `tax_get_config` dan tiga tool tulisnya mengelola tarif (PPN penjualan/pembelian, PPh potong). `tax_report` meringkas PPN keluaran, PPN masukan, dan PPh per bulan dari faktur berstatus Submitted/Paid/PartiallyPaid/Overdue.
7. **Aset tetap**: aset dicatat (`fa_create`, nomor `FA-NNNN`) beserta jadwal penyusutan garis lurus bulanan. Penyusutan diposting per baris (`fa_depreciate`) atau massal per bulan (`fa_depreciate_bulk`, selalu coba `dryRun=true` dulu). Pelepasan (`fa_dispose`) hanya mengubah status.
8. **Backfill HPP (antrean lama)**: antrean HPP susulan dari mekanisme lama (`cogs_backfill_list`/`cogs_backfill_summary`) hanya dibaca; baris yang masih terbuka dituntaskan hanya oleh output produksi, tidak lagi oleh stok masuk manual, STT, atau retur. Stok minus yang baru diselesaikan saat barang masuk: bagian yang menutup minus dinilai ulang pada harga masuk, dengan baris Revaluation "Penyelesaian Stok Minus" dan jurnal HPP lawan Persediaan. Item yang masih punya antrean lama terbuka dilewati penyelesaian ini sampai antreannya tuntas.

### Aturan posting

| Aksi | Debit | Kredit | Catatan |
|------|-------|--------|---------|
| `je_create` | sesuai baris | sesuai baris | Total debit tepat = total kredit; satu baris tidak boleh debit sekaligus kredit; akun kontrol dan akumulasi penyusutan butuh `journal.control`; akun uang muka, uang jaminan, dan hutang reimburse ditolak |
| `je_cancel` | (membalik) | (membalik) | Saldo akun dibalik, status Cancelled |
| `coa_set_balance` aset naik (per cut-over) | akun | Ekuitas Saldo Awal 3.1 | Turun: kebalikannya |
| `coa_set_balance` kewajiban/ekuitas naik (per cut-over) | Ekuitas Saldo Awal 3.1 | akun | Turun: kebalikannya |
| `fy_close` (laba) | Laba Tahun Berjalan 3.4 | Laba Ditahan 3.2 | Rugi: kebalikannya; saldo tersimpan akun pendapatan & beban tidak berubah |
| `fy_reopen` | (tanpa jurnal baru) | (tanpa jurnal baru) | Jurnal penutup `CLOSE-<nama>` yang aktif dibatalkan, bukan dibalik dan bukan dihapus (status Cancelled beserta alasannya); efeknya pada 3.2 dan 3.4 hilang; saldo tersimpan akun pendapatan/beban tidak berubah. Penutupan berikutnya bernomor `CLOSE-<nama>-R2`, `-R3`, ... |
| `fa_depreciate` / bulk | Beban Penyusutan (akun aset) | Akumulasi Penyusutan | Jurnal `DEP-…`; nilai buku aset berkurang |

Akun sistem utama (jangan dihapus/diubah; didefinisikan di `constants/accountNumbers.ts`): 1.1.x Kas/Bank (akun kas/bank = yang dipetakan peran CASH di Akun Sistem, per id, bukan awalan nomor), 1.2.1 Piutang Usaha, 1.3 Uang Muka Pembelian, 1.4.0 Persediaan, 1.5.6 Uang Muka Karyawan, 2.1.1 Hutang Usaha, 2.1.5 Hutang Belum Tagih, 3.1 Ekuitas Saldo Awal, 3.2 Laba Ditahan, 3.4 Laba Tahun Berjalan, 4.1 Penjualan, 4.2 Pendapatan Jasa, 5 HPP, 5.11 Selisih Harga Pembelian.

Yang TIDAK menghasilkan jurnal (sering disangka sebaliknya): `fa_create`, `fa_import`, dan `fa_dispose`. Pembelian aset harus dijurnal terpisah dan laba/rugi pelepasan dijurnal manual.

### Persetujuan

Toolset ini tidak memakai antrian `ApprovalRequest`. Pengamanannya berlapis:
- Izin modul: `coa`, `journal`, `fixed_assets`, `settings` (edit). Default hanya Admin untuk `coa` dan `settings`; Accountant bisa `journal` dan `fixed_assets`.
- Capability `doc.cancel` (default Admin dan Akuntan) untuk `coa_delete`, `fy_close_checklist`, `fy_close`, `fy_reopen`, `tax_delete_config`.
- Capability `period.lock` (default hanya Admin) untuk `period_lock_set`.
- `sysacct_update` memeriksa role Admin secara eksplisit.
- `sysacct_update` mengganti seluruh pemetaan setiap peran yang dikirim (peran Kas & Bank juga): ambil daftar CASH terbaru dari `sysacct_get` tepat sebelumnya dan kirim lengkap. Untuk akun bank baru, pakai `coa_create` dengan `mapAsCash: true` (Admin): pemetaan ditambahkan tanpa melepas akun kas lain.
Pada AIRA, semua tool tulis di toolset ini tier critical: wajib persetujuan manusia (antrian approval) bila dipanggil agen.

### Jebakan umum

- **Tahun buku tidak terbuka**: posting jurnal/saldo awal ditolak ("tahun buku tidak ditemukan/ditutup"). Periksa `fy_list` lebih dulu.
- **Jurnal tidak seimbang**: toleransi hanya 0,01. Jangan memecah satu baris menjadi debit dan kredit sekaligus.
- **`je_cancel` pada jurnal otomatis** selalu ditolak (`JOURNAL_NOT_MANUAL`); gunakan pembatalan dokumen asal (faktur, pembayaran, aplikasi/offset uang muka) atau jurnal balik manual untuk jurnal lama tanpa sumber.
- **`coa_update`** hanya menyimpan nomor, nama, status grup, dan aktif; tipe akun dan induk tidak dapat diubah, dan mengganti nama tidak mengubah tipe. Nomor akun yang dipetakan sebagai akun sistem tidak boleh diganti; akun grup yang masih punya anak tidak bisa dijadikan akun detail. Akun yang sudah punya transaksi tidak boleh berganti digit pertama nomor atau status grup (`ACCOUNT_STRUCTURE_LOCKED`; nomor yang masih dalam golongan yang sama boleh diganti). Menonaktifkan akun ditolak (`ACCOUNT_DEACTIVATE_BLOCKED`) bila saldo tersimpan akun neraca tidak tepat nol, akun dipetakan sebagai akun sistem, masih punya sub-akun aktif, atau masih bersaldo di buku besar. Untuk akun pendapatan/beban saldo tersimpan (jumlah sepanjang masa, termasuk tahun tertutup) tidak dipakai; yang menahan hanya saldo buku besarnya di tahun buku terbuka, jadi akun yang hanya bertransaksi di tahun tertutup boleh dinonaktifkan.
- **`coa_delete`** menolak bila ada sub-akun, pemetaan akun sistem, tautan ke item persediaan/jasa, mutasi buku besar, atau saldo bukan nol.
- **Tutup buku** mengunci tahun itu dan memindahkan labanya ke Laba Ditahan; saldo tersimpan akun pendapatan/beban (jumlah ledger sepanjang masa) tidak berubah, kolom Saldo COA untuk akun itu menampilkan tahun buku berjalan. Jangan dipanggil sebelum jurnal penyesuaian selesai. Panggil `fy_close_checklist` dulu: `fy_close` ditolak dengan `CLOSE_CHECKLIST_FAILED` selama ada butir yang memblokir (tahun sebelumnya masih terbuka, jurnal/invoice/pembayaran Draft di tahun itu, penyusutan bulan-bulan tahun itu belum diposting, ledger tidak seimbang atau tidak sinkron dengan jurnal, akun sistem penutup belum dipetakan). Peringatan (draft lain, surat jalan belum ditagih) tidak memblokir. Selisih ledger lama yang tercatat di baseline saat rilis tidak memblokir selama nominalnya sama; laporkan butir yang memblokir ke pengguna, jangan mencoba menutup ulang. `fy_reopen` membatalkan jurnal penutupnya (tidak memposting jurnal balik) dan wajib alasan 5-500 karakter. Ditolak dengan `FY_LATER_CLOSED` bila tahun buku sesudahnya masih ditutup (buka kembali tahun itu dulu), dan dengan `PERIOD_LOCKED` bila kunci periode mencakup tanggal akhir tahun buku (mundurkan kunci dulu).
- **Penyusutan bulk**: baris yang sudah diposting dilewati; hanya aset berstatus Active. Posting penyusutan tidak memeriksa tahun buku tertutup di kode saat ini, jadi pastikan periode yang dimaksud memang masih terbuka.
- **`fa_dispose` tidak dapat dibatalkan lewat API** dan tidak menjurnal; sertakan jurnal manual untuk laba/rugi pelepasan dan penghapusan akumulasi penyusutan.
- **`sysacct_update`** mengubah akun DR/CR semua posting otomatis berikutnya; salah petakan berarti pembukuan salah di seluruh modul.
- **Hak akses GET**: beberapa GET (COA, tahun buku, konfigurasi pajak, akun sistem) terbuka bagi semua user login karena data referensi; tool tulisnya tetap dibatasi. Laporan pajak (`tax_report`) butuh izin lihat Laporan.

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
| Aset tetap | `FixedAsset`, `FA-NNNN`, `status` Active/Disposed |
| Penyusutan | `DepreciationEntry`, jurnal `DEP-…`, `isPosted` |
| Akumulasi penyusutan, nilai buku | `accumulatedDepreciation`, `bookValue` |
| Backfill HPP | `CogsBackfillQueue` (Pending / PartiallySettled / Settled) |
| WAC / HPP | Harga rata-rata tertimbang / Harga Pokok Penjualan (akun 5) |
