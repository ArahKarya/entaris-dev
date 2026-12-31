# Toolset: Kas & Bank (`kas-bank`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

47 tool (read 19, write 16, critical 12)

## Tujuan

Toolset **kas-bank** memungkinkan AIRA membaca dan mengoperasikan arus kas Entaris: transaksi pembayaran (terima/bayar/uang muka/refund), buku Transaksi Kas & Bank, uang jaminan proyek, rekonsiliasi bank, dan template transaksi berulang. Buku kas dari foto/nota ditangani lewat **Draft Buku Kas** (`kas_*`): engine mengusulkan baris, manusia meninjau dan memposting. Tool baca aman otomatis; tool yang memposting jurnal (`pay_record`, `pg_create`, `pg_settle`, `rec_execute`) dan semua pembatalan bertingkat kritis: menunggu persetujuan di level Standar, langsung di level Langsung.

## ALUR BISNIS

### Alur bisnis

**Pembayaran (`Payment`)**
- Satu endpoint `pay_record` menangani enam jenis `paymentType`:
  - `Receive` - terima pembayaran dari Customer (melunasi Sales Invoice).
  - `Pay` - bayar ke Supplier (melunasi Purchase Invoice).
  - `VendorDeposit` - uang muka ke Supplier.
  - `CustomerDeposit` - uang muka dari Customer (boleh ditautkan ke Sales Order lewat `salesOrderId`).
  - `VendorRefund` - Supplier mengembalikan uang ke kita.
  - `CustomerRefund` - kita mengembalikan uang ke Customer.
- `Receive`/`Pay` dialokasikan otomatis ke invoice **terlama** yang masih terbuka, kecuali `allocations` diisi manual. Pembayaran boleh multi-akun lewat `splits` (mis. 270 jt ke BCA + 7,5 jt ke Kas Kecil + 2,5 jt beban komisi); total split harus sama dengan `amount`.
- Sisa yang tidak teralokasi mengurangi saldo awal pihak di sisi pembayaran. Sisa sesudah itu (> Rp 0,01) ditolak `PAYMENT_OVERPAYMENT`, kecuali pengguna memilih menjadikannya uang muka (`overpayment: "deposit"`): sisa itu menjadi Uang Muka Customer (Receive) atau Uang Muka Supplier (Pay) bernomor PAY kedua, tercatat di jurnal pembayaran yang sama, bisa dipakai di Invoice (`cdep_apply`/`vdep_apply`) atau di-refund. Uang muka itu tidak bisa dibatalkan dari menu Uang Muka (`DEPOSIT_FROM_PAYMENT`); `pay_cancel` atas pembayaran asalnya melepasnya, dan ditolak selama uang muka itu sudah dipakai atau di-refund. Jangan mengirim `deposit` tanpa pilihan pengguna.
- **Sisa pembayaran lama tanpa tujuan** (`pay_rests`): tiap sisa butuh satu keputusan pengguna lewat `pay_rest_decide`: `deposit` (jadi uang muka), `refund` (dikembalikan), `move` (dipindah ke Invoice lain pihak yang sama), `correct` (nominal salah ketik), atau `leave` (dibiarkan, dengan alasan). Tidak ada pilihan bawaan: bacakan sisa dan sebabnya, lalu tanyakan keputusannya beserta tanggal dan referensi mutasi bank atau alasannya. Jangan memutus banyak sisa sekaligus dengan satu jawaban umum. Salah putus: `pay_rest_decision_cancel`, dengan alasan.
- Untuk melihat Invoice yang bisa dilunasi, pakai `party_open_invoices` (`side=sales` untuk Customer, `side=purchase` untuk Supplier): semua Invoice terbuka tanpa batas halaman, urut tertua dulu. `si_list`/`pi_list` memuat paling banyak satu halaman, jadi Customer dengan banyak Invoice bisa terpotong.
- Potongan pembayaran (split ke akun bukan kas, mis. beban komisi) dibagi ke tiap Invoice menurut porsi pembayaran yang melunasi Invoice itu: pembayaran 100 jt dengan komisi 1 jt yang melunasi 60 jt dan 40 jt mencatat potongan 600 rb dan 400 rb. Akun kas = akun berperan Kas & Bank (`CASH`) di Akun Sistem.
- Pembayaran selalu langsung `Submitted` (tidak ada draft). Nomor `PAY-...`.
- Daftar: `pay_list` (semua, paging sederhana), `pay_ledger` (Transaksi Kas & Bank gabungan: pembayaran + baris jurnal pada akun kas/bank (dipetakan CASH, per id) yang bukan hasil pembayaran, dengan filter tipe/arah/akun/tanggal), `pay_ledger_summary` (KPI uang masuk/keluar/netto), `pay_cash_journals` (100 baris jurnal kas terbaru yang bukan pembayaran).
- Jenis `VendorDepositRefund` (Supplier mengembalikan uang muka) dan `CustomerDepositRefund` (uang muka Customer dikembalikan) hanya muncul di `pay_ledger`/`pay_list` (baca saja): dibuat dan dibatalkan dari modul Uang Muka Supplier/Customer, **tidak** bisa dicatat lewat `pay_record` dan `pay_cancel` menolaknya (`DEPOSIT_REFUND_USE_DEPOSIT_MODULE`).
- Arah uang: `Receive`, `CustomerDeposit`, `VendorRefund`, `VendorDepositRefund` = masuk; lainnya (termasuk `CustomerDepositRefund`) keluar. Pembayaran yang akunnya bukan akun kas/bank (uang muka dari retur atau dari kelebihan bayar, di akun Uang Muka) tidak muncul di `pay_ledger` dan tidak dihitung di `pay_ledger_summary`: penerimaan 10 jt dengan sisa 2 jt dijadikan uang muka tetap uang masuk 10 jt. Baris jurnal: debit di akun kas = masuk, kredit = keluar; jenis `Transfer` (pindah buku) bila entri sama punya baris kas di sisi lawan.

**Uang Jaminan Proyek**
- Setoran jaminan (jenis `Penawaran`, `Pelaksanaan`, `Pemeliharaan`, `Lainnya`) ke pemberi proyek. Status: `Disetor` -> `Selesai` (sisa habis) atau `Dibatalkan`.
- Penyelesaian (`pg_settle`) boleh **parsial dan berulang**: bagian dikembalikan (kas masuk) dan/atau hangus (beban/penalti). Tanggalnya tidak boleh sebelum tanggal setor atau penyelesaian aktif terakhir. Jaminan `Selesai` hanya bila sisa tepat 0; sisa paling banyak Rp 1 bisa dibulatkan dengan `roundRemainder: true` (masuk akun Pembulatan, tersimpan di `forfeitAmount` penyelesaian), juga menyusul dengan kedua jumlah 0. Selalu isi `returnAmount`, `forfeitAmount` (0 bila tidak ada) dan `roundRemainder` (true/false) supaya kalimat persetujuan lengkap. Tawarkan pembulatan, jangan mengirim `true` tanpa persetujuan. Pembatalan setoran hanya bila belum ada penyelesaian aktif; pembatalan penyelesaian membuka kembali jaminan `Selesai` menjadi `Disetor` bila sisa > 0.
- **Jaminan lama** (disetor sebelum tanggal saldo awal, sudah termasuk saldo awal akun 1.8): `pg_create` dengan `registerOnly: true` dan `accountId: ""`, butuh hak `journal.control`. Tidak ada jurnal dan tidak ada kas keluar; ditolak bila tidak ada satu akun jaminan yang saldo belum terdaftarnya cukup, atau bila akun itu juga dipakai peran Akun Sistem lain. Jurnal manual yang ditulis di akun bekas peran sesudah perannya pindah juga tidak dihitung; pesan penolakannya menyebut jurnal pemindahan yang diperlukan. Jaminan ini dihitung sejak `openingAsOf` dan bisa di-settle seperti biasa mulai tanggal itu. Untuk setoran baru selalu kirim `registerOnly: false`.
- Posisi per tanggal: `pg_list` / `pg_summary` dengan `asOf`. `pg_summary` memuat sisa per akun pemegang saldo; `comparedToGl: false` berarti jaminan lama itu belum dihitung di buku besar pada hari itu. Bila peran akun Uang Jaminan dipindah di Akun Sistem, saldo ikut akun barunya dan penyelesaian mengkredit akun yang memegang saldo.
- `pg_list` punya mode tanpa `page` (semua + ringkasan) dan dengan `page` (paging, filter `due=overdue|dueSoon`, `dueState` per baris). Nomor `UJ-...`.

**Rekonsiliasi Bank**
- Sesi `Draft` untuk satu akun kas/bank pada tanggal rekening koran: `recon_create` -> `recon_add_items` (mutasi rekening koran) -> `recon_suggest` (calon pasangan per item) -> `recon_match` / `recon_unmatch` (cocokkan item dengan ledger entry akun yang sama) -> `recon_complete` (kunci, `Completed`).
- Sesi Draft boleh dihapus (`recon_delete`). **Tidak ada** endpoint membuka kembali sesi `Completed`. Rekonsiliasi tidak memposting buku besar: hanya penanda pencocokan.
- `recon_suggest` tidak mengubah apa pun. Calon berkeyakinan `tinggi` boleh langsung dicocokkan sesudah tanggal dan uraiannya masuk akal (`daysApart`, `similarity`); yang `rendah` diperiksa atau ditanyakan dulu, jangan asal ambil calon pertama. Item `tidak_ada_pasangan` belum tentu belum dibukukan: entrinya bisa bertanggal sesudah tanggal koran, atau sudah cocok di sesi lain. Sebelum membukukan apa pun, cari nominalnya di mutasi akun itu sampai hari ini (`rpt_ledger_detail`); bila entrinya sudah ada, jangan dibukukan lagi. Bila tidak ada: cek salah ketik nominal, setoran gabungan (satu item untuk beberapa entri, biarkan terbuka), atau biaya/bunga bank yang belum dibukukan. Item `entri_dibatalkan` masih tercocok ke entri yang sudah dibatalkan: `recon_unmatch` dulu, lalu panggil `recon_suggest` lagi untuk entri penggantinya. Sesudah mencocokkan, saran item lain bisa berubah; panggil lagi.
- Item salah ketik: `recon_item_update`, atau `recon_item_delete` bila terketik dua kali. Hanya di sesi Draft dan selama belum dicocokkan (`RECON_ITEM_MATCHED`, 409: `recon_unmatch` dulu, juga untuk item yang entrinya sudah dibatalkan). Jangan menghapus sesi hanya karena satu item salah.
- Semua angka per **tanggal rekening koran** (akhir hari WIB): saldo buku = buku besar akun s.d. tanggal itu (Draft dihitung ulang tiap dibuka; `Completed` tetap angka saat diselesaikan). Nominal item koran: + masuk, − keluar, sama dengan debit − kredit entri.
- `recon_match` wajib nominal **sama persis** (`RECON_AMOUNT_MISMATCH`), entri bertanggal s.d. tanggal koran (`RECON_ENTRY_AFTER_STATEMENT`), dan satu entri hanya cocok di satu rekonsiliasi (`RECON_ENTRY_ALREADY_MATCHED`, 409).
- `recon_get`: entri buku belum cocok (s.d. tanggal koran, belum cocok di rekonsiliasi akun itu bertanggal koran s.d. tanggal ini; yang baru cocok di bulan sesudahnya tetap beredar di sini) berhalaman (`limit` bawaan 200, `cursor` = `unmatchedNextCursor`); `difference` = saldo koran − (saldo buku + item koran belum cocok + `carriedStatement` − entri buku belum cocok). `carriedStatement` = item koran belum cocok dari sesi sebelumnya (setoran gabungan, biaya/bunga yang dibukukan belakangan, saldo awal), terbawa sampai sisi buku menutupnya. Item yang entrinya sudah dibatalkan dihitung belum cocok (`matchedEntryCancelled`); lepas lalu cocokkan ke entri penggantinya. `recon_complete` hanya bila `difference` = 0,00 (`RECON_NOT_BALANCED`).
- Rekonsiliasi pertama akun yang sudah punya riwayat: tambahkan satu item **saldo awal** = saldo bank pada awal periode pertama, tanpa dicocokkan; item itu terbawa ke bulan berikutnya, tidak perlu diketik ulang.

**Transaksi Berulang**
- Template (`rec_create`) dengan frekuensi `daily/weekly/monthly/quarterly/yearly`. Hanya tipe **`journal`** yang bisa dieksekusi; tipe `sales_invoice`/`purchase_invoice` tersimpan tetapi eksekusi mengembalikan `success=false`.
- Jatuh tempo = tanggal WIB `nextRunDate`; jurnal **bertanggal jatuh tempo**, bukan tanggal dijalankan, dan jadwal maju satu periode dari jatuh tempo itu. Bulanan/triwulan/tahunan memegang tanggal jangkar (`dayOfMonth`): 31 Jan, 28 Feb, 31 Mar.
- Periode jatuh tempo dikunci atau tahun bukunya ditutup: jurnal bertanggal hari pertama periode terbuka, narasinya menyebut periode asal, dan Admin/Akuntan diberi tahu. `endDate` = tanggal akhir; sesudah jatuh tempo terakhirnya template nonaktif otomatis; `rec_update` dengan `kosongkan: ["endDate"]` menghapusnya.
- Eksekusi otomatis dilakukan scheduler harian 02:00. Jatuh tempo yang terlewat disusulkan dari yang paling lama, paling banyak 7 (harian), 4 (mingguan), atau 3 (bulanan ke atas); lebih dari itu tidak ada yang diposting (`RECURRING_BACKLOG` di `lastError`) sampai Keuangan mengonfirmasi lewat tombol **Susulkan** di halaman Transaksi Berulang (bukan tool). Kegagalan menghentikan template itu di jatuh tempo yang gagal. `rec_execute` memposting jatuh tempo berjalan **satu** template sekarang: sebelum jatuh tempo ditolak (`RECURRING_NOT_DUE`), dan jatuh tempo yang sudah punya jurnal aktif tidak diposting lagi (`RECURRING_ALREADY_RAN`). `occurrenceDate` memposting satu jatuh tempo lampau yang jurnalnya dibatalkan (daftarnya `cancelledDueDays` di `rec_list`) atau dulu terlompat; bila ada jurnal lain kurang dari satu periode darinya (termasuk jurnal lama tanpa kunci sumber yang narasi atau akunnya sama), ditolak (`RECURRING_OCCURRENCE_DOUBTFUL`) sampai pengguna memeriksa jurnal yang disebut dan menegaskannya (`confirmDoubtful`). Endpoint massal `POST /api/recurring/run-due` sengaja **tidak** menjadi tool (lihat DENYLIST).
- `rec_create`, `rec_update` dan `rec_delete` tidak draft-capable: masuk antrean persetujuan di level Standar, langsung di level Langsung.
- `rec_delete` hanyalah soft delete (`isActive=false`); aktifkan lagi lewat `rec_update`, dengan `nextRunDate` baru bila jatuh temponya sudah lewat.

### Buku kas dari nota (Draft Buku Kas)

Alur untuk engine AIRA bila pengguna mengirim **foto/scan nota atau halaman buku kas** dan meminta pencatatan. Engine hanya *mengusulkan*; Entaris menyimpan draft, memvalidasi, menentukan arah DR/CR, meminta tinjauan manusia, lalu memposting. **Engine tidak pernah memposting sendiri** (`kas_draft_posting` selalu masuk antrian persetujuan untuk aktor level Standar).

1. **`kas_daftar_akun`** - panggil dulu. Hasilnya: katalog akun lawan (`id`, `code`, `name`, `type`, `isCash`, `role`), akun kas/bank untuk dipilih (`cashAccounts`), tabel aturan jenis transaksi, batas baris dan **pola terpelajari** (keterangan -> akun hasil koreksi manusia sebelumnya; pakai sebagai petunjuk).
2. **Baca foto, ekstrak baris, klasifikasikan.** Satu baris = `{date?, description, masuk | keluar}` (atau `amount` + `direction`). `masuk` = kas masuk (kolom debit buku kas), `keluar` = kas keluar (kolom kredit). Salin keterangan apa adanya, jangan merangkum. Untuk tiap baris usulkan `txnType` (`pengeluaran`, `pemasukan`, `uang_muka`, `terima_kasbon`, `lainnya`), `accountCode` **hanya dari daftar `kas_daftar_akun`**, `confidence` 0..1 yang **jujur** (di bawah 0,7 baris otomatis ditandai "perlu ditinjau") dan `reason` singkat. Bila ragu pakai `lainnya` atau kosongkan `accountCode`; jangan mengarang kode akun. Catat juga saldo awal/akhir di halaman bila tertulis (`openingBalance`, `closingBalance`) agar server dapat memeriksa selisihnya.
   **Baris kasbon (`uang_muka` / `terima_kasbon`) wajib punya karyawan:** panggil **`kas_daftar_karyawan`** (`search` = nama di keterangan, `asOf` = tanggal baris) dan isi `employeeId`. Satu nama yang jelas cocok: pakai. Beberapa nama mirip atau tidak ada: tanyakan pengguna, jangan menebak; barisnya boleh dikirim tanpa karyawan, tersimpan dengan alasan `karyawan belum dipilih` dan `suggestedEmployee` sebagai usulan, tetapi tidak bisa diposting. Karyawan tanpa akun dibuatkan pengguna nonaktif oleh Admin.
3. **`kas_buat_draft_dari_baris`** - satu panggilan untuk seluruh halaman (maksimal **300 baris**; pecah bila lebih). Tanggal halaman `entryDate` dipakai bila baris tak bertanggal. `cashAccountId` = salah satu `cashAccounts`. Sertakan `sourceNote` (mis. "halaman 3, tulisan tangan"). Server mencatat `createdVia=mcp`, aktor, dan `sourceRef` (diambil dari `ref` pada actor assertion bila tidak diisi). Hasil: nomor `DKB-YYYYMM-NNNN`, total masuk/keluar, jumlah baris perlu ditinjau, cek saldo, dan `reviewPath`. **Belum ada jurnal.**
   **Lampirkan foto notanya** ke barisnya: `att_upload` (atau `att_upload_link` untuk foto di atas ±180 KB) dengan `referenceType` `cash_book_draft_row` dan `referenceId` = `rows[].id` dari jawaban ini. Peninjau melihatnya di barisnya, dan berkasnya pindah ke jurnal saat diposting. Satu foto untuk beberapa baris: lampirkan ke baris yang paling mewakili atau ke tiap baris (maksimal 5 berkas per baris). Lampirkan sebelum posting; sesudah itu lampirkan ke jurnalnya.
4. **Beritahu pengguna** untuk meninjau dan memposting di Entaris: **Kas & Bank -> Draft Buku Kas** (`/cash-book-drafts/<id>`). Sebutkan nomor draft, jumlah baris yang ragu, serta peringatan saldo/duplikat bila ada. Koreksi lewat chat boleh dengan `kas_draft_ubah_header` (judul, tanggal, akun kas, saldo) / `kas_draft_ubah_baris` / `kas_draft_tambah_baris` / `kas_draft_buang`; posting oleh pengguna di layar peninjauan, atau lewat `kas_draft_posting` (menunggu persetujuan manusia di Persetujuan).

Yang dilakukan server (deterministik, bukan LLM):

- **Arah ditentukan kolom masuk/keluar**, bukan `txnType`. Jenis yang bertentangan (mis. `pemasukan` pada kas keluar) dikoreksi ke jenis polos arah itu, keyakinan dibatasi 0,5, akun usulan engine dibuang (diganti pola terpelajari atau akun bawaan) dan baris ditandai perlu ditinjau dengan alasannya.
- `uang_muka` / `terima_kasbon` selalu memakai akun sistem Uang Muka Karyawan (peran `EMPLOYEE_ADVANCE`); `accountCode` dari engine diabaikan. Akunnya diambil dari Akun Sistem **saat posting**: draft yang dibuat sebelum peran dipindah masuk ke akun yang baru; bila peran belum dipetakan, baris gagal `ACCOUNT_MAPPING_MISSING`.
- **Karyawan kasbon** (E8-R11): `uang_muka` / `terima_kasbon` tanpa `employeeId` gagal saat posting dengan `CASH_BOOK_EMPLOYEE_REQUIRED` (dengan `partial=true` baris lain tetap diposting). `terima_kasbon` ditolak `CASH_BOOK_ADVANCE_EXCEEDED` bila melebihi sisa kasbon **Buku Kas** karyawan itu pada tanggal baris (`cashBookRemaining`, termasuk saldo awal kasbon dari sebelum go-live), dan `CASH_BOOK_USE_SETTLEMENT` bila `paymentRequestId`-nya menunjuk pengajuan yang belum dipertanggungjawabkan: sisa uang muka dari Pengajuan Pembayaran selalu kembali lewat pertanggungjawaban pengajuannya. Pengajuan yang dibayar tanpa pertanggungjawaban (`settlementStatus` null) ditolak dengan kode yang sama: batalkan dulu jurnal manual yang pernah menutupnya (bila ada, kalau tidak 1.5.6 dikredit dua kali), lalu batalkan dan ulangi pembayarannya supaya pertanggungjawabannya terbuka. Karyawan yang punya pengajuan terbuka tetap boleh mengembalikan kasbon Buku Kas-nya.
- **Kasbon yang dibelanjakan** dicatat dua baris: `terima_kasbon` sebesar kasbonnya dan `pengeluaran` sebesar notanya. Kasbon 500 rb, belanja 300 rb: `terima_kasbon` masuk 500 rb + `pengeluaran` keluar 300 rb; kas bersihnya 200 rb, yaitu uang yang dikembalikan.
- **Baris kasbon lama** yang sudah diposting tanpa karyawan tidak dihitung di sisa siapa pun. Tetapkan karyawannya dengan `kas_baris_tetapkan_karyawan` (kritis, butuh `doc.cancel`) sebelum mencatat pengembaliannya.
- Baris tanpa akun / akun tak dikenal / akun grup / nonaktif / sama dengan akun kas: **tidak membatalkan draft**; baris ditandai, akunnya dikosongkan atau diganti usulan bawaan (Beban Diluar Usaha Lainnya `OTHER_EXPENSE` untuk kas keluar, Pendapatan Diluar Usaha Lainnya `OTHER_INCOME` untuk kas masuk).
- Akun usulan engine (atau pola terpelajari) yang merupakan akun kontrol atau akun di kelompok Persediaan dibuang: baris ditandai perlu ditinjau dengan alasan "akun kontrol, pakai modul Pembayaran". Akun aset tetap (1.6.x), akumulasi penyusutan (1.7.x), uang jaminan proyek (1.8), uang muka karyawan (1.5.6, di luar baris kasbon), dan hutang reimburse karyawan juga dibuang; alasannya menyebut modul yang benar.
- **Pola terpelajari** dipakai bila engine tak memberi akun atau keyakinannya rendah; akun berkeyakinan tinggi dari engine tidak pernah ditimpa diam-diam (hanya dicatat di `reason`). Satu koreksi manusia = keyakinan 0,65 (tetap perlu ditinjau); dua kali 0,75; tiga kali atau lebih 0,85.
- **Duplikat**: tanggal + nominal + arah + keterangan sama dengan baris di draft/posting lain pada akun kas yang sama (atau baris sebelumnya di draft yang sama) -> `kemungkinan duplikat` + perlu ditinjau.
- **Sudah di buku besar** (E7-R8): baris yang cocok dengan entri buku besar aktif di akun kas yang sama, pada hari bisnis yang sama, dengan nominal dan arah sama persis (kas masuk = debit kas, kas keluar = kredit kas) mendapat `duplicateRef` = nomor JV (mis. `JV-PAY-...`) atau nomor Payment, alasan `mungkin sudah tercatat di buku besar (...)`, dan perlu ditinjau. Jurnal dari Buku Kas sendiri hanya dihitung bila keterangannya juga sama dan berasal dari draft lain; `duplicateRef`-nya `JV-.../DKB-...` (jurnal dan draft asalnya), kirim utuh saat mengonfirmasi. Posting menolak baris itu `CASH_BOOK_LEDGER_DUPLICATE` sampai pengguna menegaskan bahwa itu transaksi lain (`kas_draft_konfirmasi_duplikat` dengan `duplicateRef` yang ditunjukkan ke pengguna; bila kecocokan sudah berubah ditolak `CASH_BOOK_LEDGER_REF_CHANGED` dengan nomor terkini, tanyakan lagi ke pengguna); bila transaksinya memang sudah tercatat, lewati barisnya (`skip=true`). Kecocokan dihitung ulang saat posting, dan konfirmasi hilang bila tanggal, nominal, arah, keterangan, atau akun kas berubah.
- **Mirip baris yang sudah diposting**: baris draft lain yang sudah diposting pada akun kas yang sama, dengan tanggal, arah, dan nominal sama tetapi keterangan berbeda, disebut di `similarPosted` (`JV-.../DKB-...`). Ini hanya petunjuk: posting tidak menolaknya, karena belanja lain bernominal sama di hari yang sama memang biasa. Bila hampir semua baris halaman punya `similarPosted` atau `duplicateRef`, kemungkinan besar halaman itu sudah pernah diposting; tanyakan pengguna sebelum memposting.
- Baris tak valid (nominal <= 0, masuk dan keluar sekaligus, tanggal salah, keterangan kosong, lebih dari 300 baris) membuat **seluruh panggilan ditolak** dengan `rowErrors` berindeks baris; perbaiki dan kirim ulang.

### Aturan posting

| Transaksi | Jurnal |
|---|---|
| `Receive` | DR Kas/Bank (akun yang dipetakan Kas & Bank (CASH) di Akun Sistem, per id; per split) / CR Piutang Usaha (1.2.1); outstanding Sales Invoice turun. Dengan `overpayment: "deposit"`: CR Piutang hanya sebesar yang teralokasi + saldo awal, sisanya CR Uang Muka Customer (2.1.2) ber-partyId |
| `Pay` | DR Hutang Usaha (2.1.1) / CR Kas/Bank (per split); outstanding Purchase Invoice turun. Dengan `overpayment: "deposit"`: sisanya DR Uang Muka Supplier (1.3) ber-partyId |
| `VendorDeposit` | DR Uang Muka Supplier (1.3) / CR Kas-Bank (atau CR Ekuitas Saldo Awal 3.1 bila `isOpeningBalance`) |
| `CustomerDeposit` | DR Kas-Bank / CR Uang Muka Customer (2.1.2) (atau saldo awal) |
| `VendorRefund` | DR Bank / CR Hutang Usaha; **wajib** menunjuk pembayaran asal `Pay` (`refundSourcePaymentId`, tanpa itu `REFUND_SOURCE_REQUIRED`): sisa tak teralokasi pembayaran asal dikembalikan dulu tanpa membuka Invoice, lalu Invoice-nya dibuka kembali lewat baris alokasi negatif milik refund, lalu saldo awal yang diambilnya; alokasi asal tetap utuh. Lebih dari batas: `REFUND_EXCEEDS_SOURCE` |
| `CustomerRefund` | DR Piutang Usaha / CR Bank; wajib menunjuk pembayaran asal `Receive`, selebihnya sama seperti `VendorRefund` |
| Daftarkan jaminan lama (`registerOnly`) | Tidak ada jurnal; nilainya sudah ada di saldo awal akun 1.8 |
| Setor uang jaminan | DR Uang Jaminan Proyek (1.8) / CR Kas-Bank. Baris jurnal **tanpa** partyId (agar piutang pihak tidak terdistorsi) |
| Penyelesaian jaminan | DR Kas-Bank (dikembalikan) + DR Akun Beban (hangus; bawaan Beban Lain-lain, harus EXPENSE non-grup) + DR Pembulatan (8.8; sisa paling banyak Rp 1, hanya dengan `roundRemainder`) / CR akun Uang Jaminan yang memegang saldonya (1.8, atau akun baru sesudah peran dipindah) |
| Eksekusi template `journal` | Jurnal Umum `Submitted` sesuai baris template; saldo akun diperbarui |
| Rekonsiliasi | Tidak ada jurnal |
| Draft Buku Kas diposting (`kas_draft_posting`) | **Satu jurnal seimbang per baris** pada tanggal baris, atas nama pemosting. `pengeluaran` / `lainnya` keluar = DR akun lawan / CR kas; `pemasukan` / `lainnya` masuk = DR kas / CR akun lawan; `uang_muka` = DR Uang Muka Karyawan (1.5.6) / CR kas; `terima_kasbon` = DR kas / CR Uang Muka Karyawan. Semua baris dalam satu transaksi (atau `partial=true`: baris valid saja, sisanya `PartiallyPosted` dengan error per baris) |

Pembatalan memakai pola **soft-cancel**: jurnal berstatus `Cancelled`, ledger `isCancelled`, saldo akun dibalik (tidak membuat jurnal balikan `[BATAL]` baru, agar sinkronisasi ledger-vs-jurnal tetap sehat). Total debit selalu sama dengan total kredit.

Akun kas/bank yang valid = akun detail (non-grup) aktif yang dipetakan sebagai Kas & Bank di Akun Sistem (Kas Kecil, BRI, Mandiri, BCA, ...). Akun dicocokkan per ID, bukan awalan nomor: 1.1.10 bukan akun kas walaupun 1.1.1 akun kas. Pilih `accountId` lewat `coa_flat` atau `coa_reference` dengan `rule=payment_account`. Tool menolak akun lain dengan `PAYMENT_ACCOUNT_NOT_CASH` ("Akun yang dipilih bukan akun kas/bank").

### Persetujuan

- Modul kas-bank **tidak** melewati antrian `needsApproval`: `pay_record`, `pg_create`, `pg_settle`, dan `rec_execute` langsung memposting bagi pemanggil yang punya izin ubah modulnya. Yang membatasinya adalah izin peran dan level AIRA: di level Standar tool kritis menunggu persetujuan, di level Langsung tidak.
- Draft Buku Kas memakai izin modul `journal` (lihat = view, ubah/posting = edit, sama dengan jurnal manual); posting tidak lewat `needsApproval` tetapi aktor AIRA level Standar selalu lewat antrian persetujuan.
- Akun lawan Draft Buku Kas memakai aturan Buku Kas (bukan aturan jurnal manual): akun kontrol (Piutang Usaha, Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier) dan setiap akun di kelompok akun Persediaan (mis. 1.4.1, juga tanpa item) **selalu ditolak** `ACCOUNT_CONTROL`, juga bagi pemegang `journal.control`; begitu juga aset tetap dan akumulasi penyusutan (modul Aset Tetap), uang jaminan proyek (modul Uang Jaminan Proyek), uang muka karyawan (hanya lewat baris `uang_muka`/`terima_kasbon`), dan hutang reimburse karyawan (Pengajuan Pembayaran). Hanya akun PPN Masukan/Keluaran yang butuh capability `journal.control` (bawaan hanya Admin). Akun kontrol yang diusulkan engine dibuang saat draft dibuat (baris `needsReview` dengan alasan "akun kontrol, pakai modul Pembayaran"); mengubah baris ke akun kontrol ditolak; saat posting baris itu gagal `ACCOUNT_CONTROL` (dengan `partial=true` baris lain tetap diposting). Untuk membayar Supplier, menerima pelunasan Customer, uang muka, atau pembelian barang, selalu arahkan ke modul Pembayaran (`pay_record`), Uang Muka, atau Pembelian.
- Pembatalan butuh capability `doc.cancel` (bawaan Admin dan Accountant): `pay_cancel`, `pay_rest_decision_cancel`, `pg_cancel`, `pg_settlement_cancel`.
- Izin modul: `payment`, `reconciliation`, `recurring`, `project_guarantee` (Accountant edit; Viewer hanya `payment` dan `project_guarantee` lihat; StaffProduksi tidak punya akses bawaan kecuali yang dikonfigurasi).

### Jebakan umum

- **Salah jenis pembayaran = jurnal terbalik.** Pastikan `Receive` (Customer membayar kita) vs `Pay` (kita membayar Supplier). Uang muka dan refund punya jenis sendiri.
- `pay_cancel` untuk `Receive`/`Pay` dan refund (`VendorRefund`/`CustomerRefund`). Pembayaran yang dibuat Pengajuan Pembayaran ditolak `PAYMENT_OF_REQUEST`: batalkan lewat `payreq_cancel_payment`. Pembayaran yang sisanya sudah diputus ditolak `PAYMENT_HAS_REST_DECISION`: batalkan keputusannya dulu (`pay_rest_decision_cancel`). `Receive`/`Pay` yang punya refund aktif ditolak `PAYMENT_HAS_ACTIVE_REFUND`: batalkan refund-nya dulu. `Receive`/`Pay` lama yang kelebihan bayarnya sudah dijadikan uang muka oleh skrip perbaikan data (atau sudah ikut dalam uang muka dari pembayaran lain pihak itu) ditolak `PAYMENT_HAS_REPAIR_CREDIT`: run perbaikannya harus di-undo operator dulu, tidak ada tool-nya. Batal refund ditolak `REFUND_INVOICE_RESETTLED` bila Invoice yang dibukanya sudah dilunasi lagi, atau `REFUND_OPENING_CONSUMED` bila saldo awal yang dikembalikannya sudah dipakai pembayaran lain. Refund lama tanpa pembayaran asal ditolak `REFUND_UNSOURCED_MANUAL`: buat jurnal koreksi manual (toolset akuntansi). Uang muka dibatalkan lewat tool uang muka (`vdep_cancel` di toolset pembelian atau pembatalan uang muka Customer di penjualan).
- Pembayaran yang dibatalkan harus dilakukan **sebelum** membatalkan invoice yang dibayarnya (invoice dengan alokasi pembayaran tidak bisa dibatalkan).
- Jumlah `splits` harus sama dengan `amount`, sampai sennya. Akun split dipilih lewat `coa_flat` `rule=payment_split` (Receive: `payment_split_receive`) dan boleh akun beban (mis. komisi); `accountId` tetap harus akun Kas & Bank dan, bila memakai splits, harus salah satu split (`PAYMENT_ACCOUNT_NOT_SPLIT`).
- `pay_list` hanya paging dasar; untuk laporan arus kas pakai `pay_ledger` + `pay_ledger_summary`. Perhatikan `pay_cash_journals` dibatasi 100 baris.
- Uang jaminan: bagian hangus **harus** akun beban (EXPENSE); bagian dikembalikan **harus** akun kas/bank. Total return + hangus tidak boleh melebihi sisa jaminan, tanpa toleransi (`GUARANTEE_OVER_SETTLED`); jumlah paling banyak 2 angka desimal; tanggal penyelesaian mundur ditolak `GUARANTEE_DATE_BEFORE_DEPOSIT` / `GUARANTEE_DATE_BEFORE_LAST`.
- `rec_create` / `rec_update` template jurnal: divalidasi saat disimpan (seimbang persis, minimal 2 baris, maksimal 2 desimal, tanpa pihak, tanpa akun kontrol/pajak, tanpa aset tetap, akumulasi penyusutan, uang jaminan, uang muka karyawan, atau hutang reimburse karyawan (penyusutan bulanan lewat modul Aset Tetap, bukan template), `nextRunDate` tidak boleh sudah lewat atau sebelum eksekusi terakhir) dan lagi saat dieksekusi (manual maupun scheduler). Perubahan template lewat AIRA (`rec_create`, `rec_update`, `rec_delete`) menunggu persetujuan manusia, juga untuk aktor level Standar (aktor level direct dan alat yang dipin otomatis tetap dieksekusi langsung).
- Rekonsiliasi `Completed` terkunci permanen; selesaikan hanya setelah semua item dicocokkan sesuai rekening koran.
- **Draft Buku Kas**: jangan menebak kode akun, jangan mengisi `masuk` dan `keluar` sekaligus, jangan menganggap draft = sudah tercatat (belum ada jurnal sampai diposting), dan di level Standar `kas_draft_posting` menunggu persetujuan. Jurnal dari draft yang salah dibatalkan lewat `je_cancel` (toolset akuntansi) pada nomor jurnal baris terkait. Kasbon yang pengembaliannya sudah diposting ditolak `CASH_BOOK_ADVANCE_EXCEEDED`: batalkan jurnal pengembaliannya dulu.
- Format tanggal `YYYY-MM-DD`; jumlah dalam Rupiah (angka, tanpa pemisah ribuan).

### Peta istilah

| Istilah bisnis | Padanan di sistem |
|---|---|
| Penerimaan / Terima Pembayaran | `paymentType=Receive` |
| Pembayaran / Bayar Hutang | `paymentType=Pay` |
| Uang muka Supplier / Customer | `VendorDeposit` (akun 1.3) / `CustomerDeposit` (akun 2.1.2) |
| Refund | `VendorRefund` / `CustomerRefund` |
| Alokasi | `PaymentAllocation` (pembayaran -> invoice) |
| Split | `PaymentSplit` (pembayaran multi-akun) |
| Kas & Bank | akun yang dipetakan peran CASH di Akun Sistem, dicocokkan per id (seed: 1.1.1-1.1.5 Petty Cash, BRI, Mandiri, BRI2, BCA). Akun bank baru (mis. 1.1.10) baru dianggap kas sesudah dipetakan; sebelumnya Pembayaran, Pengajuan Pembayaran, Buku Kas, rekonsiliasi, uang jaminan, dan refund uang muka menolaknya dengan `CASH_ACCOUNT_NOT_MAPPED` (Pembayaran: `PAYMENT_ACCOUNT_NOT_CASH`) |
| Pinbuk / Pindah Buku | jenis `Transfer` pada `pay_ledger` |
| Saldo Awal | `isOpeningBalance`, akun Ekuitas Saldo Awal 3.1 |
| Uang Jaminan Proyek | `ProjectGuarantee`, akun 1.8, nomor `UJ-...` |
| Hangus | bagian jaminan yang dipotong/tidak kembali, dibebankan ke akun beban |
| Buku Kas / Kas Harian / Petty Cash dari nota | `CashBookDraft` (`DKB-YYYYMM-NNNN`), baris `CashBookDraftRow`, pola `CashBookLearnedMap` |
| Kasbon / Uang Muka Karyawan | `txnType` `uang_muka` / `terima_kasbon`, akun 1.5.6 (peran `EMPLOYEE_ADVANCE`); karyawannya = pengguna (`employeeId` dari `kas_daftar_karyawan`) |
| Rekonsiliasi Bank | `BankReconciliation`, status `Draft/Completed` |
| Rekening Koran / Rekening koran | baris rekening koran (`statementAmount`) |
| Transaksi Berulang | `RecurringTemplate` (hanya `journal` yang dieksekusi) |
| Batal (cancel) | soft-cancel: jurnal `Cancelled`, saldo dibalik |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`kas_baris_tetapkan_karyawan`](#kas_baris_tetapkan_karyawan) | critical | tidak | `PATCH /api/cash-book-drafts/rows/:id/employee` |
| [`kas_buat_draft_dari_baris`](#kas_buat_draft_dari_baris) | write | ya | `POST /api/cash-book-drafts` |
| [`kas_daftar_akun`](#kas_daftar_akun) | read | - | `GET /api/cash-book-drafts/accounts` |
| [`kas_daftar_karyawan`](#kas_daftar_karyawan) | read | - | `GET /api/cash-book-drafts/employees` |
| [`kas_draft_buang`](#kas_draft_buang) | write | ya | `POST /api/cash-book-drafts/:id/discard` |
| [`kas_draft_get`](#kas_draft_get) | read | - | `GET /api/cash-book-drafts/:id` |
| [`kas_draft_konfirmasi_duplikat`](#kas_draft_konfirmasi_duplikat) | write | tidak | `POST /api/cash-book-drafts/:id/rows/:rowId/ack-duplicate` |
| [`kas_draft_list`](#kas_draft_list) | read | - | `GET /api/cash-book-drafts` |
| [`kas_draft_posting`](#kas_draft_posting) | critical | tidak | `POST /api/cash-book-drafts/:id/post` |
| [`kas_draft_tambah_baris`](#kas_draft_tambah_baris) | write | ya | `POST /api/cash-book-drafts/:id/rows` |
| [`kas_draft_ubah_baris`](#kas_draft_ubah_baris) | write | ya | `PUT /api/cash-book-drafts/:id/rows` |
| [`kas_draft_ubah_header`](#kas_draft_ubah_header) | write | ya | `PUT /api/cash-book-drafts/:id` |
| [`kas_pola_terpelajari`](#kas_pola_terpelajari) | read | - | `GET /api/cash-book-drafts/learned-maps` |
| [`party_open_invoices`](#party_open_invoices) | read | - | `GET /api/parties/:id/open-invoices` |
| [`pay_cancel`](#pay_cancel) | critical | tidak | `POST /api/payments/:id/cancel` |
| [`pay_cash_journals`](#pay_cash_journals) | read | - | `GET /api/payments/cash-journals` |
| [`pay_get`](#pay_get) | read | - | `GET /api/payments/:id` |
| [`pay_ledger`](#pay_ledger) | read | - | `GET /api/payments/ledger` |
| [`pay_ledger_summary`](#pay_ledger_summary) | read | - | `GET /api/payments/ledger/summary` |
| [`pay_list`](#pay_list) | read | - | `GET /api/payments` |
| [`pay_record`](#pay_record) | critical | tidak | `POST /api/payments` |
| [`pay_rest_decide`](#pay_rest_decide) | critical | tidak | `POST /api/payments/:id/rest-decisions` |
| [`pay_rest_decision_cancel`](#pay_rest_decision_cancel) | critical | tidak | `POST /api/payments/rest-decisions/:id/cancel` |
| [`pay_rests`](#pay_rests) | read | - | `GET /api/payments/rests` |
| [`pg_cancel`](#pg_cancel) | critical | tidak | `PATCH /api/project-guarantees/:id/cancel` |
| [`pg_create`](#pg_create) | critical | tidak | `POST /api/project-guarantees` |
| [`pg_get`](#pg_get) | read | - | `GET /api/project-guarantees/:id` |
| [`pg_list`](#pg_list) | read | - | `GET /api/project-guarantees` |
| [`pg_settle`](#pg_settle) | critical | tidak | `POST /api/project-guarantees/:id/settle` |
| [`pg_settlement_cancel`](#pg_settlement_cancel) | critical | tidak | `POST /api/project-guarantees/settlements/:id/cancel` |
| [`pg_summary`](#pg_summary) | read | - | `GET /api/project-guarantees/summary` |
| [`rec_create`](#rec_create) | write | tidak | `POST /api/recurring` |
| [`rec_delete`](#rec_delete) | write | tidak | `DELETE /api/recurring/:id` |
| [`rec_execute`](#rec_execute) | critical | tidak | `POST /api/recurring/:id/execute` |
| [`rec_list`](#rec_list) | read | - | `GET /api/recurring` |
| [`rec_update`](#rec_update) | write | tidak | `PUT /api/recurring/:id` |
| [`recon_add_items`](#recon_add_items) | write | ya | `POST /api/reconciliation/:id/items` |
| [`recon_complete`](#recon_complete) | critical | tidak | `POST /api/reconciliation/:id/complete` |
| [`recon_create`](#recon_create) | write | ya | `POST /api/reconciliation` |
| [`recon_delete`](#recon_delete) | write | ya | `DELETE /api/reconciliation/:id` |
| [`recon_get`](#recon_get) | read | - | `GET /api/reconciliation/:id` |
| [`recon_item_delete`](#recon_item_delete) | write | ya | `DELETE /api/reconciliation/:id/items/:itemId` |
| [`recon_item_update`](#recon_item_update) | write | ya | `PATCH /api/reconciliation/:id/items/:itemId` |
| [`recon_list`](#recon_list) | read | - | `GET /api/reconciliation` |
| [`recon_match`](#recon_match) | write | ya | `PATCH /api/reconciliation/:id/match` |
| [`recon_suggest`](#recon_suggest) | read | - | `GET /api/reconciliation/:id/suggestions` |
| [`recon_unmatch`](#recon_unmatch) | write | ya | `PATCH /api/reconciliation/:id/unmatch` |

## Rincian tool

### kas_baris_tetapkan_karyawan

**Ringkasan:** Menetapkan atau membetulkan karyawan pada satu baris kasbon Buku Kas (uang_muka/terima_kasbon) yang SUDAH diposting, mis. kasbon lama dari sebelum karyawan wajib. Tidak mengubah jurnal maupun saldo akun, hanya siapa yang menanggung kasbon itu; tercatat di jejak audit. Baris yang belum diposting diubah lewat kas_draft_ubah_baris.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Pemegang izin ubah modul Jurnal dengan capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `PATCH /api/cash-book-drafts/rows/:id/employee` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID baris (rows[].id dari kas_draft_get). |
| `employeeId` | body | `string` | ya | ID karyawan (dari kas_daftar_karyawan). |

**Contoh pemanggilan**

```json
{
  "tool": "kas_baris_tetapkan_karyawan",
  "args": {
    "id": "<id>",
    "employeeId": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tetapkan karyawan <id> pada baris kasbon yang sudah diposting"
}
```

**Isi hasil:** { id, draftId, idx, employeeId, employeeName, previousEmployeeId, changed }. changed=false bila karyawannya sudah sama.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo akun; sisa kasbon per karyawan berubah.

**Teks konfirmasi:** Tetapkan karyawan[ {employeeId}] pada baris kasbon yang sudah diposting

**Prasyarat**

- Baris berjenis uang_muka atau terima_kasbon, sudah diposting, dan jurnalnya tidak dibatalkan.
- Tetapkan kasbonnya (uang_muka) dulu, baru pengembaliannya (terima_kasbon).

**Error umum**

- 400: baris atau karyawan tidak ditemukan
- 400: baris bukan kasbon, belum diposting, atau jurnalnya sudah dibatalkan
- 400 CASH_BOOK_ADVANCE_EXCEEDED: pengembalian melebihi sisa kasbon Buku Kas karyawan baru, atau kasbon yang dipindah sudah dikembalikan karyawan lama
- 403: tanpa capability doc.cancel

**Tool terkait:** [`kas_draft_get`](#kas_draft_get), [`kas_daftar_karyawan`](#kas_daftar_karyawan), [`payreq_advances_ledger`](pengajuan-pembayaran.md#payreq_advances_ledger)

### kas_buat_draft_dari_baris

**Ringkasan:** Membuat DRAFT Buku Kas dari baris yang dibaca engine dari foto/scan nota atau halaman buku kas (maks. 300 baris per draft, dalam satu panggilan). Server memvalidasi, menentukan arah DR/CR secara deterministik dari kolom masuk/keluar, mengoreksi jenis yang bertentangan, menerapkan pola terpelajari, dan menandai baris ragu/duplikat sebagai perlu ditinjau. Akun lawan usulan yang merupakan akun kontrol (Piutang, Hutang, Uang Muka Customer/Supplier, Hutang Belum Tagih, Persediaan termasuk seluruh kelompok akun Persediaan seperti 1.4.1) dibuang: baris perlu ditinjau dengan alasan "akun kontrol, pakai modul Pembayaran"; akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan juga dibuang, dengan alasan yang menyebut modulnya; pola terpelajari ke akun seperti itu diabaikan. TIDAK membuat jurnal: manusia meninjau dan memposting di Entaris (Kas & Bank > Draft Buku Kas). Dicatat createdVia=mcp, sumber AIRA, dan sourceRef dari actor assertion.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Catatan akses:** Pemegang izin ubah modul Jurnal (sama dengan jurnal manual). Admin diberi notifikasi bila draft berasal dari AIRA.
- **Handler:** `POST /api/cash-book-drafts` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `title` | body | `string` | tidak | Judul draft (bawaan: "Buku kas <entryDate>"). |
| `entryDate` | body | `date` | ya | Tanggal halaman buku kas (YYYY-MM-DD); dipakai bila baris tak punya tanggal. |
| `cashAccountId` | body | `string` | ya | ID akun kas/bank draft (dari kas_daftar_akun.cashAccounts). |
| `openingBalance` | body | `number` | tidak | Saldo awal tertulis di halaman (untuk cek saldo). |
| `closingBalance` | body | `number` | tidak | Saldo akhir tertulis di halaman (untuk cek saldo). |
| `sourceRef` | body | `string` | tidak | Referensi opak chat/sesi (mis. id pesan foto). Bawaan: ref dari actor assertion. |
| `sourceNote` | body | `string` | tidak | Catatan sumber (mis. "halaman 3 buku kas Oktober, tulisan tangan"). |
| `rows` | body | `array<object>` | ya | Baris hasil baca: [{date?, description, masuk\|keluar (atau amount+direction), txnType?, accountCode?, confidence?, reason?, employeeId?, paymentRequestId?}], 1 sampai 300 baris. |
| `rows[].date` | body | `date` | tidak | Tanggal baris (YYYY-MM-DD). Kosong = tanggal halaman (entryDate). |
| `rows[].description` | body | `string` | ya | Keterangan persis seperti tertulis di nota/buku kas (maks. 500 karakter). |
| `rows[].masuk` | body | `number` | tidak | Kas masuk (kolom debit buku kas). Isi salah satu: masuk ATAU keluar. |
| `rows[].keluar` | body | `number` | tidak | Kas keluar (kolom kredit buku kas). Isi salah satu: masuk ATAU keluar. |
| `rows[].amount` | body | `number` | tidak | Alternatif: nominal (>0) bersama direction. |
| `rows[].direction` | body | enum: `masuk`, `keluar` | tidak | Alternatif: arah bersama amount. |
| `rows[].txnType` | body | enum: `pengeluaran`, `pemasukan`, `uang_muka`, `terima_kasbon`, `lainnya` | tidak | Klasifikasi usulan engine. Arah DR/CR ditentukan server dari kolom masuk/keluar, bukan dari jenis ini. |
| `rows[].accountCode` | body | `string` | tidak | Kode akun lawan (mis. 6.1.2) HANYA dari daftar kas_daftar_akun. Untuk uang_muka/terima_kasbon diabaikan (server memakai Uang Muka Karyawan). |
| `rows[].confidence` | body | `number` | tidak | Keyakinan jujur 0..1 atas klasifikasi akun. < 0.7 otomatis ditandai perlu ditinjau. |
| `rows[].reason` | body | `string` | tidak | Alasan singkat klasifikasi (tampil ke peninjau). |
| `rows[].employeeId` | body | `string` | tidak | Karyawan baris uang_muka/terima_kasbon: id dari kas_daftar_karyawan. Tanpa karyawan baris tersimpan tetapi perlu ditinjau dan tidak bisa diposting. Jangan menebak dari nama yang mirip; tanyakan pengguna bila ragu. |
| `rows[].paymentRequestId` | body | `string` | tidak | Opsional, hanya baris uang_muka/terima_kasbon: id pengajuan uang muka milik karyawan itu. terima_kasbon yang menunjuk pengajuan yang belum dipertanggungjawabkan ditolak saat posting (CASH_BOOK_USE_SETTLEMENT). |

**Contoh pemanggilan**

```json
{
  "tool": "kas_buat_draft_dari_baris",
  "args": {
    "entryDate": "2026-01-31",
    "cashAccountId": "<id>",
    "rows": [
      {
        "description": "<description>"
      }
    ]
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Draft baru (id, draftNumber DKB-YYYYMM-NNNN, status Draft) + rows + totals + needsReviewCo>"
}
```

**Isi hasil:** Draft baru (id, draftNumber DKB-YYYYMM-NNNN, status Draft) + rows + totals + needsReviewCount + reviewPath. Baris tak valid membuat seluruh panggilan ditolak dengan rowErrors (perbaiki lalu kirim ulang).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo. Hanya menyimpan draft (cash_book_drafts + baris). Jurnal baru dibuat saat kas_draft_posting disetujui: satu jurnal seimbang per baris (pengeluaran/lainnya keluar = DR akun lawan / CR kas; pemasukan/lainnya masuk = DR kas / CR akun lawan; uang_muka = DR Uang Muka Karyawan / CR kas; terima_kasbon = DR kas / CR Uang Muka Karyawan).

**Teks konfirmasi:** Buat Draft Buku Kas[ tanggal {entryDate}], {rows} baris. Belum ada jurnal

**Prasyarat**

- Panggil kas_daftar_akun dulu; pakai hanya kode akun dari daftarnya.
- Untuk baris uang_muka/terima_kasbon panggil kas_daftar_karyawan dan isi employeeId.
- Akun kas draft adalah akun yang dipetakan Kas & Bank (CASH) di Akun Sistem, per id.

**Error umum**

- 400: baris tidak valid (rowErrors: nominal <= 0, masuk dan keluar sekaligus, tanggal salah, keterangan kosong)
- 400: lebih dari 300 baris
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem
- 403: tidak punya izin Jurnal (edit)

**Tool terkait:** [`kas_daftar_akun`](#kas_daftar_akun), [`kas_daftar_karyawan`](#kas_daftar_karyawan), [`kas_draft_get`](#kas_draft_get), [`kas_draft_posting`](#kas_draft_posting)

### kas_daftar_akun

**Ringkasan:** Katalog untuk klasifikasi buku kas: akun lawan yang boleh dipakai (id, kode, nama, tipe, penanda kas, peran sistem), akun kas/bank yang bisa dipilih sebagai kas draft (hanya akun yang dipetakan Kas & Bank / CASH, per id; penanda kas akun mengikuti aturan yang sama), aturan jenis transaksi -> jurnal DR/CR, batas baris, dan pola terpelajari (keterangan -> akun hasil koreksi manusia sebelumnya) sebagai petunjuk. WAJIB dipanggil sebelum kas_buat_draft_dari_baris; klasifikasikan HANYA dengan kode dari daftar ini.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cash-book-drafts/accounts` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "kas_daftar_akun",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ accounts[], cashAccounts[], rules{advanceAccountId, defaultExpenseAccountId, defaultInco>"
}
```

**Isi hasil:** { accounts[], cashAccounts[], rules{advanceAccountId, defaultExpenseAccountId, defaultIncomeAccountId}, txnTypes[], limits{maxRows, reviewThreshold}, learnedMaps[] }.

**Error umum**

- 403: tidak punya izin melihat modul Jurnal

**Tool terkait:** [`kas_buat_draft_dari_baris`](#kas_buat_draft_dari_baris), [`kas_pola_terpelajari`](#kas_pola_terpelajari)

### kas_daftar_karyawan

**Ringkasan:** Daftar karyawan untuk baris kasbon Buku Kas (uang_muka/terima_kasbon): semua pengguna termasuk yang nonaktif, dengan sisa kasbon Buku Kas yang masih bisa dikembalikan dan pengajuan uang muka yang belum dipertanggungjawabkan. WAJIB dipakai untuk mengisi employeeId; bila ada beberapa nama yang mirip, tanyakan pengguna. Karyawan yang tidak ada di daftar dibuatkan pengguna (boleh nonaktif) oleh Admin.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cash-book-drafts/employees` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `search` | query | `string` | tidak | Cari sebagian nama. |
| `asOf` | query | `date` | tidak | Tanggal baris (YYYY-MM-DD) untuk menghitung sisa kasbon. Bawaan hari ini. |
| `page` | query | `number` | tidak | Halaman (mulai 1). |
| `limit` | query | `number` | tidak | Jumlah per halaman (bawaan 50, maksimal 200). |

**Contoh pemanggilan**

```json
{
  "tool": "kas_daftar_karyawan",
  "args": {
    "search": "<search>",
    "asOf": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data[{id, fullName, isActive, cashBookRemaining, openRequests[{id, number, settlementSta>"
}
```

**Isi hasil:** { data[{id, fullName, isActive, cashBookRemaining, openRequests[{id, number, settlementStatus}]}], total, page, limit, asOf }. cashBookRemaining = pengembalian terbesar yang masih diterima terima_kasbon pada tanggal asOf, termasuk saldo awal kasbon; uang muka di openRequests tidak termasuk dan diselesaikan lewat pertanggungjawaban. settlementStatus null = dibayar tanpa pertanggungjawaban (data lama): batalkan lalu ulangi pembayarannya supaya pertanggungjawabannya terbuka.

**Error umum**

- 400: format asOf bukan YYYY-MM-DD
- 403: tidak punya izin melihat modul Jurnal

**Tool terkait:** [`kas_buat_draft_dari_baris`](#kas_buat_draft_dari_baris), [`kas_draft_ubah_baris`](#kas_draft_ubah_baris), [`kas_baris_tetapkan_karyawan`](#kas_baris_tetapkan_karyawan)

### kas_draft_buang

**Ringkasan:** Membuang Draft Buku Kas (status Discarded). Hanya draft berstatus Draft; tidak ada jurnal yang terdampak. Lampiran barisnya tetap tersimpan di draft itu.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Handler:** `POST /api/cash-book-drafts/:id/discard` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_buang",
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
  "data": "<{ message }.>"
}
```

**Isi hasil:** { message }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo; draft ditandai Discarded dan tidak muncul di daftar.

**Teks konfirmasi:** Buang Draft Buku Kas {id}

**Error umum**

- 4
- 0
- 0
- :
-  
- h
- a
- n
- y
- a
-  
- d
- r
- a
- f
- t
-  
- b
- e
- r
- s
- t
- a
- t
- u
- s
-  
- D
- r
- a
- f
- t
-  
- y
- a
- n
- g
-  
- b
- i
- s
- a
-  
- d
- i
- b
- u
- a
- n
- g

**Tool terkait:** [`kas_draft_list`](#kas_draft_list)

### kas_draft_get

**Ringkasan:** Satu Draft Buku Kas lengkap: header, semua baris (jenis, akun, keyakinan, penanda perlu ditinjau + alasan, duplikat, cocok dengan buku besar (duplicateRef + konfirmasinya), skip, nomor jurnal bila sudah diposting), total masuk/keluar, jumlah perlu ditinjau dan cek saldo (saldo awal + masuk - keluar vs saldo akhir), dan lampiran tiap baris.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cash-book-drafts/:id` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_get",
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
  "data": "<Draft + rows[] (termasuk duplicateOf = nomor draft lain yang memuat baris yang sama, dupli>"
}
```

**Isi hasil:** Draft + rows[] (termasuk duplicateOf = nomor draft lain yang memuat baris yang sama, duplicateRef, similarPosted = JV-…/DKB-… baris draft lain yang sudah diposting dengan tanggal, arah, dan nominal sama tetapi keterangan berbeda, duplicateAckAt, duplicateAckByName, employeeId, employeeName, suggestedEmployee{id, fullName} = usulan dari nama di keterangan untuk kasbon tanpa karyawan, paymentRequestId, paymentRequestNumber) + totals + needsReviewCount + duplicateCount + ledgerDuplicateCount (baris cocok buku besar yang belum dikonfirmasi) + balance{checked, ok, difference, warning} + attachments[]{id, rowId, fileName, mimeType, fileSize} (baris yang sudah diposting: lampiran jurnalnya).

**Error umum**

- 404: draft tidak ditemukan

**Tool terkait:** [`kas_draft_list`](#kas_draft_list), [`kas_draft_ubah_baris`](#kas_draft_ubah_baris), [`kas_draft_posting`](#kas_draft_posting), [`kas_daftar_karyawan`](#kas_daftar_karyawan)

### kas_draft_konfirmasi_duplikat

**Ringkasan:** Menegaskan bahwa satu baris Draft Buku Kas yang cocok dengan entri buku besar (duplicateRef: jurnal JV atau Payment di akun kas yang sama, tanggal, nominal, dan arah sama; atau JV-…/DKB-… = baris Buku Kas dengan keterangan sama yang sudah diposting dari draft lain) adalah transaksi lain, sehingga baris itu boleh diposting. Kecocokan dihitung ulang dulu dan harus sama dengan duplicateRef yang dikirim (nomor yang dilihat pengguna); konfirmasi hanya berlaku untuk nomor itu dan hilang bila tanggal, nominal, arah, keterangan, atau akun kas berubah. Tanyakan pengguna dulu: bila transaksi itu memang sudah tercatat (mis. pembayaran yang sama), lewati barisnya (kas_draft_ubah_baris skip=true), jangan dikonfirmasi.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Catatan akses:** Pemegang izin ubah modul Jurnal. Aktor AIRA level Standar lewat antrian persetujuan, karena konfirmasi ini membuka posting baris yang mungkin ganda.
- **Handler:** `POST /api/cash-book-drafts/:id/rows/:rowId/ack-duplicate` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |
| `rowId` | path | `string` | ya | UUID baris draft (rows[].id dari kas_draft_get). |
| `duplicateRef` | body | `string` | ya | Nomor JV/Payment (atau JV-…/DKB-…) yang ditunjukkan ke pengguna, persis seperti rows[].duplicateRef dari kas_draft_get. Bila kecocokan saat ini berbeda, konfirmasi ditolak 409 CASH_BOOK_LEDGER_REF_CHANGED. |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_konfirmasi_duplikat",
  "args": {
    "id": "<id>",
    "rowId": "<id>",
    "duplicateRef": "<duplicateRef>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Pastikan satu baris di Draft Buku Kas <id> berbeda dari transaksi yang sudah tercatat"
}
```

**Isi hasil:** { idx, duplicateRef, draft } (draft terbaru).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo; mencatat siapa dan kapan baris dikonfirmasi. Baris itu lalu bisa diposting oleh kas_draft_posting.

**Teks konfirmasi:** Pastikan satu baris di Draft Buku Kas {id} berbeda dari transaksi yang sudah tercatat

**Error umum**

- 400: draft sudah Posted/Discarded
- 400: baris tidak ditemukan atau sudah diposting
- 400 CASH_BOOK_NO_LEDGER_MATCH: baris tidak cocok dengan entri buku besar mana pun; tidak ada yang perlu dikonfirmasi
- 409 CASH_BOOK_LEDGER_REF_CHANGED: kecocokan buku besar baris berbeda dari duplicateRef yang dikirim (mis. Payment baru dicatat sesudah draft dilihat); body { error, code, duplicateRef } berisi nomor terkini. Tunjukkan nomor baru ke pengguna dan tanyakan lagi, jangan langsung dikonfirmasi ulang
- 400: duplicateRef kosong
- 403: tidak punya izin Jurnal (edit)

**Tool terkait:** [`kas_draft_get`](#kas_draft_get), [`kas_draft_posting`](#kas_draft_posting), [`kas_draft_ubah_baris`](#kas_draft_ubah_baris)

### kas_draft_list

**Ringkasan:** Daftar Draft Buku Kas ber-paging dengan jumlah per status, total masuk/keluar, jumlah baris dan baris yang perlu ditinjau. Draft berstatus Discarded hanya muncul bila status=Discarded.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cash-book-drafts` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 25, maksimum 200). |
| `status` | query | enum: `Draft`, `PartiallyPosted`, `Posted`, `Discarded` | tidak | Filter status draft. |
| `search` | query | `string` | tidak | Cari nomor draft, judul, atau catatan sumber. |
| `startDate` | query | `date` | tidak | Tanggal halaman mulai (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal halaman sampai (YYYY-MM-DD). |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_list",
  "args": {
    "page": 1,
    "limit": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: draft ringkas, total, page, limit, counts per status }.>"
}
```

**Isi hasil:** { data: draft ringkas, total, page, limit, counts per status }.

**Error umum**

- 400: status/format tanggal tidak dikenal

**Tool terkait:** [`kas_draft_get`](#kas_draft_get)

### kas_draft_posting

**Ringkasan:** Memposting Draft Buku Kas: satu jurnal seimbang per baris non-skip pada tanggal barisnya (tahun buku harus terbuka), atas nama pengguna yang memposting. Bawaan semua-atau-tidak-sama-sekali; partial=true memposting baris yang valid dan mencatat kesalahan per baris (status Sebagian Diposting). Pilihan akun manusia dipelajari. Tidak bisa dobel-posting.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Catatan akses:** Pemegang izin ubah modul Jurnal (sama dengan membuat jurnal manual). Akun lawan tidak pernah boleh akun kontrol (Piutang Usaha, Hutang Usaha, Uang Muka Customer/Supplier, Hutang Belum Tagih, Persediaan) atau akun di kelompok Persediaan (mis. 1.4.1), walau punya journal.control; gunakan modul Pembayaran, Uang Muka, atau Pembelian. Akun PPN Masukan/Keluaran butuh capability journal.control (bawaan hanya Admin). Akun beban boleh; Uang Muka Karyawan hanya lewat baris uang_muka/terima_kasbon. Untuk pengajuan yang disetujui, hak yang dipakai adalah hak pengaju. Aktor AIRA level Standar selalu lewat antrian persetujuan.
- **Handler:** `POST /api/cash-book-drafts/:id/post` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |
| `partial` | body | `boolean` | tidak | true = posting baris yang valid saja; baris bermasalah dicatat per baris. |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_posting",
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
  "confirm": "Posting Draft Buku Kas <id>. Satu jurnal per baris, dan saldo kas langsung berubah"
}
```

**Isi hasil:** { status, postedCount, totalAmount, journals[{rowIdx, journalEntryId, entryNumber}], failed[{idx, error, code?, duplicateRef?}], learned }. code diisi untuk masalah akun (mis. ACCOUNT_CONTROL), CASH_BOOK_LEDGER_DUPLICATE, dan masalah karyawan (CASH_BOOK_EMPLOYEE_REQUIRED, CASH_BOOK_USE_SETTLEMENT, CASH_BOOK_ADVANCE_EXCEEDED).

**Efek pembukuan/stok:** Jurnal JV-… (Submitted) per baris ke buku besar tak-terhapus; saldo akun kas dan akun lawan berubah. pengeluaran/lainnya keluar = DR akun lawan / CR kas; pemasukan/lainnya masuk = DR kas / CR akun lawan; uang_muka = DR Uang Muka Karyawan (1.5.6) / CR kas; terima_kasbon = DR kas / CR Uang Muka Karyawan. Tidak ada efek stok.

**Teks konfirmasi:** Posting Draft Buku Kas {id}. Satu jurnal per baris, dan saldo kas langsung berubah

**Prasyarat**

- Draft berstatus Draft atau Sebagian Diposting.
- Setiap baris non-skip punya akun lawan valid (detail, aktif, bukan akun kas).
- Setiap baris uang_muka/terima_kasbon punya karyawan (employeeId), dan terima_kasbon tidak melebihi sisa kasbon Buku Kas karyawan itu pada tanggal barisnya.
- Tidak ada baris ke akun kontrol (piutang, hutang, uang muka Customer/Supplier, hutang belum ditagih, persediaan) atau ke kelompok akun Persediaan; baris ke akun PPN hanya untuk pemegang journal.control (Admin).
- Baris yang cocok dengan entri buku besar (duplicateRef: jurnal atau Payment di akun kas yang sama, tanggal, nominal, dan arah sama; atau baris Buku Kas yang sama persis yang sudah diposting dari draft lain) sudah dikonfirmasi lewat kas_draft_konfirmasi_duplikat.
- Bila ada baris dengan similarPosted (kas_draft_get), sebutkan nomornya ke pengguna dan tanyakan dulu apakah halaman kas itu sudah pernah diposting; posting tidak menolaknya.
- Tahun buku terbuka untuk tanggal tiap baris.

**Error umum**

- 400: baris bermasalah - tidak ada yang diposting; body { error, rowErrors[], failed[{idx, error, code?}], code? }. code hanya diisi bila semua baris gagal dengan kode yang sama (mis. ACCOUNT_CONTROL)
- 400 ACCOUNT_CONTROL (per baris): akun lawan adalah akun kontrol, akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan, atau berada di kelompok akun Persediaan (selalu ditolak), atau akun PPN dan pemosting tidak punya journal.control. Tanpa partial: tidak ada yang diposting, kode ada di failed[].code (dan di code bila semua baris gagal karena ini). Mode partial: baris itu gagal dengan failed[].code = ACCOUNT_CONTROL di respons 200, baris lain tetap diposting
- 400 ACCOUNT_MAPPING_MISSING (per baris): baris uang_muka/terima_kasbon sementara peran Uang Muka Karyawan belum dipetakan di Akun Sistem; akunnya selalu akun peran itu saat posting, bukan yang tersimpan di draft
- 400 ACCOUNT_NOT_FOUND / ACCOUNT_GROUP / ACCOUNT_INACTIVE (per baris): akun lawan tidak ada, akun grup, atau tidak aktif; kode di failed[].code seperti ACCOUNT_CONTROL
- 400 CASH_BOOK_LEDGER_DUPLICATE (per baris): baris mungkin sudah tercatat di buku besar (failed[].duplicateRef = nomor JV/Payment, atau JV-…/DKB-… bila baris yang sama sudah diposting dari Draft Buku Kas lain) dan belum dikonfirmasi untuk kecocokan itu; dicek ulang saat posting, jadi Payment yang dicatat sesudah draft dibuat juga tertangkap. Mode partial: baris itu gagal di respons 200, baris lain tetap diposting
- 400: draft sudah diposting
- 400: tahun buku ditutup untuk tanggal baris
- 400 PERIOD_LOCKED: tanggal baris pada atau sebelum tanggal kunci periode bulanan (mode partial: baris itu gagal, baris lain tetap diposting)
- 403: tidak punya izin Jurnal (edit)
- 400 CASH_BOOK_EMPLOYEE_REQUIRED (per baris): baris uang_muka/terima_kasbon belum punya karyawan; isi lewat kas_draft_ubah_baris dengan id dari kas_daftar_karyawan
- 400 CASH_BOOK_USE_SETTLEMENT (per baris): terima_kasbon menunjuk pengajuan yang belum dipertanggungjawabkan; sisa uangnya dicatat lewat pertanggungjawaban pengajuan itu, bukan Buku Kas
- 400 CASH_BOOK_ADVANCE_EXCEEDED (per baris): terima_kasbon melebihi sisa kasbon Buku Kas karyawan pada tanggal baris (uang muka dari Pengajuan Pembayaran tidak dihitung; pesannya menyebut pengajuan yang masih terbuka). Kasbon lama tanpa karyawan ditetapkan dulu lewat kas_baris_tetapkan_karyawan

**Tool terkait:** [`kas_draft_get`](#kas_draft_get), [`kas_draft_ubah_baris`](#kas_draft_ubah_baris), [`je_cancel`](akuntansi.md#je_cancel), [`kas_draft_konfirmasi_duplikat`](#kas_draft_konfirmasi_duplikat), [`kas_daftar_karyawan`](#kas_daftar_karyawan)

### kas_draft_tambah_baris

**Ringkasan:** Menambah baris ke Draft Buku Kas yang belum diposting penuh (total maksimal 300 baris). Baris diklasifikasikan dengan aturan yang sama seperti saat pembuatan draft.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Handler:** `POST /api/cash-book-drafts/:id/rows` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |
| `rows` | body | `array<object>` | ya | Baris baru, format sama dengan kas_buat_draft_dari_baris. |
| `rows[].date` | body | `date` | tidak | Tanggal baris (YYYY-MM-DD). Kosong = tanggal halaman (entryDate). |
| `rows[].description` | body | `string` | ya | Keterangan persis seperti tertulis di nota/buku kas (maks. 500 karakter). |
| `rows[].masuk` | body | `number` | tidak | Kas masuk (kolom debit buku kas). Isi salah satu: masuk ATAU keluar. |
| `rows[].keluar` | body | `number` | tidak | Kas keluar (kolom kredit buku kas). Isi salah satu: masuk ATAU keluar. |
| `rows[].amount` | body | `number` | tidak | Alternatif: nominal (>0) bersama direction. |
| `rows[].direction` | body | enum: `masuk`, `keluar` | tidak | Alternatif: arah bersama amount. |
| `rows[].txnType` | body | enum: `pengeluaran`, `pemasukan`, `uang_muka`, `terima_kasbon`, `lainnya` | tidak | Klasifikasi usulan engine. Arah DR/CR ditentukan server dari kolom masuk/keluar, bukan dari jenis ini. |
| `rows[].accountCode` | body | `string` | tidak | Kode akun lawan (mis. 6.1.2) HANYA dari daftar kas_daftar_akun. Untuk uang_muka/terima_kasbon diabaikan (server memakai Uang Muka Karyawan). |
| `rows[].confidence` | body | `number` | tidak | Keyakinan jujur 0..1 atas klasifikasi akun. < 0.7 otomatis ditandai perlu ditinjau. |
| `rows[].reason` | body | `string` | tidak | Alasan singkat klasifikasi (tampil ke peninjau). |
| `rows[].employeeId` | body | `string` | tidak | Karyawan baris uang_muka/terima_kasbon: id dari kas_daftar_karyawan. Tanpa karyawan baris tersimpan tetapi perlu ditinjau dan tidak bisa diposting. Jangan menebak dari nama yang mirip; tanyakan pengguna bila ragu. |
| `rows[].paymentRequestId` | body | `string` | tidak | Opsional, hanya baris uang_muka/terima_kasbon: id pengajuan uang muka milik karyawan itu. terima_kasbon yang menunjuk pengajuan yang belum dipertanggungjawabkan ditolak saat posting (CASH_BOOK_USE_SETTLEMENT). |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_tambah_baris",
  "args": {
    "id": "<id>",
    "rows": [
      {
        "description": "<description>"
      }
    ]
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ added, needsReviewCount, draft } HTTP 201.>"
}
```

**Isi hasil:** { added, needsReviewCount, draft } HTTP 201.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo; hanya menambah baris draft.

**Teks konfirmasi:** Tambah {rows} baris ke Draft Buku Kas {id}

**Error umum**

- 400: total baris melebihi 300
- 400: draft sudah Posted/Discarded
- 400: baris tidak valid (rowErrors)

**Tool terkait:** [`kas_buat_draft_dari_baris`](#kas_buat_draft_dari_baris), [`kas_draft_get`](#kas_draft_get)

### kas_draft_ubah_baris

**Ringkasan:** Mengubah banyak baris Draft Buku Kas sekaligus: akun lawan, jenis transaksi, keterangan, nominal, tanggal, arah, skip (lewati), reviewed (tegaskan sudah ditinjau). Mengubah akun/jenis menandai baris sebagai pilihan manusia sehingga dipelajari saat posting. Jenis uang_muka/terima_kasbon otomatis memakai akun Uang Muka Karyawan dan wajib punya karyawan (employeeId dari kas_daftar_karyawan) sebelum diposting; mengganti jenisnya mengosongkan karyawan. Baris yang sudah punya jurnal tidak dapat diubah.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Handler:** `PUT /api/cash-book-drafts/:id/rows` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |
| `rows` | body | `array<object>` | ya | Perubahan per baris: [{id, accountId?, txnType?, description?, amount?, date?, direction?, skip?, reviewed?, employeeId?, paymentRequestId?}]. |
| `rows[].id` | body | `string` | ya | ID baris (dari kas_draft_get). |
| `rows[].description` | body | `string` | tidak | Keterangan baru. |
| `rows[].amount` | body | `number` | tidak | Nominal baru (>0). |
| `rows[].date` | body | `date` | tidak | Tanggal baru (YYYY-MM-DD). |
| `rows[].direction` | body | enum: `masuk`, `keluar` | tidak | Arah baru (jenis disesuaikan otomatis). |
| `rows[].txnType` | body | enum: `pengeluaran`, `pemasukan`, `uang_muka`, `terima_kasbon`, `lainnya` | tidak | Jenis baru; harus cocok dengan arah baris. |
| `rows[].accountId` | body | `string` | tidak | ID akun lawan (dari kas_daftar_akun). null = kosongkan. |
| `rows[].skip` | body | `boolean` | tidak | true = lewati baris (tidak diposting). |
| `rows[].reviewed` | body | `boolean` | tidak | true = baris ditegaskan sudah ditinjau (menghapus penanda perlu-ditinjau). |
| `rows[].employeeId` | body | `string` | tidak | Karyawan baris uang_muka/terima_kasbon: id dari kas_daftar_karyawan. null = kosongkan. Ditolak pada jenis lain. |
| `rows[].paymentRequestId` | body | `string` | tidak | Opsional, hanya baris uang_muka/terima_kasbon: id pengajuan uang muka milik karyawan itu. terima_kasbon yang menunjuk pengajuan yang belum dipertanggungjawabkan ditolak saat posting (CASH_BOOK_USE_SETTLEMENT). null = lepaskan. Bila diisi tanpa employeeId, karyawannya = pengaju. |

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_ubah_baris",
  "args": {
    "id": "<id>",
    "rows": [
      {
        "id": "<id>"
      }
    ]
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ updated, draft } (draft terbaru). Kesalahan memuat rowErrors dan tidak menyimpan apa pun>"
}
```

**Isi hasil:** { updated, draft } (draft terbaru). Kesalahan memuat rowErrors dan tidak menyimpan apa pun.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo; hanya mengubah baris draft.

**Teks konfirmasi:** Ubah {rows} baris di Draft Buku Kas {id}

**Error umum**

- 400: draft sudah Posted/Discarded
- 400: baris sudah diposting
- 400: akun lawan grup/nonaktif/sama dengan akun kas
- 400 ACCOUNT_CONTROL: akun lawan adalah akun kontrol (Piutang, Hutang, Uang Muka Customer/Supplier, Hutang Belum Tagih, Persediaan) atau berada di kelompok akun Persediaan (mis. 1.4.1), apa pun hak pengguna; code diisi bila semua kesalahan karena ini. Sama untuk akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan. Akun pajak baru dicek saat posting
- 400: jenis tidak cocok dengan arah kas
- 400: karyawan atau pengajuan tidak ditemukan, pengajuan bukan uang muka atau milik karyawan lain, atau diisi pada baris yang bukan kasbon
- 400 CASH_BOOK_EMPLOYEE_REQUIRED: reviewed=true pada baris kasbon yang belum punya karyawan

**Tool terkait:** [`kas_draft_get`](#kas_draft_get), [`kas_daftar_akun`](#kas_daftar_akun), [`kas_daftar_karyawan`](#kas_daftar_karyawan)

### kas_draft_ubah_header

**Ringkasan:** Mengubah header Draft Buku Kas (judul, tanggal halaman, akun kas, saldo awal/akhir, catatan). Hanya selagi draft berstatus Draft atau Sebagian Diposting; akun kas tidak bisa diganti setelah sebagian baris diposting.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `journal` / `edit`)
- **Handler:** `PUT /api/cash-book-drafts/:id` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft buku kas. |
| `title` | body | `string` | tidak | Judul draft. |
| `entryDate` | body | `date` | tidak | Tanggal halaman (YYYY-MM-DD). |
| `cashAccountId` | body | `string` | tidak | ID akun kas/bank baru. |
| `openingBalance` | body | `number` | tidak | Saldo awal. |
| `closingBalance` | body | `number` | tidak | Saldo akhir. |
| `sourceNote` | body | `string` | tidak | Catatan sumber. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["openingBalance"]`): `openingBalance`, `closingBalance`, `sourceNote`

**Contoh pemanggilan**

```json
{
  "tool": "kas_draft_ubah_header",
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
  "data": "<Draft terbaru (seperti kas_draft_get).>"
}
```

**Isi hasil:** Draft terbaru (seperti kas_draft_get).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/saldo; hanya mengubah draft.

**Teks konfirmasi:** Ubah judul dan tanggal Draft Buku Kas {id}

**Error umum**

- 400: draft sudah Posted/Discarded
- 400: akun kas tidak valid atau sama dengan akun lawan suatu baris
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem

**Tool terkait:** [`kas_draft_get`](#kas_draft_get)

### kas_pola_terpelajari

**Ringkasan:** Daftar lengkap pola terpelajari (keterangan ternormalisasi + jenis -> akun, jumlah koreksi/hits) hingga 500 entri. Server memakainya otomatis saat membuat draft; engine boleh membacanya sebagai petunjuk tambahan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `journal` / `view`)
- **Handler:** `GET /api/cash-book-drafts/learned-maps` (src/routes/cashBookDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "kas_pola_terpelajari",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{ pattern, txnType, accountId, accountCode, accountName, hits, updatedAt }] }.>"
}
```

**Isi hasil:** { data: [{ pattern, txnType, accountId, accountCode, accountName, hits, updatedAt }] }.

**Tool terkait:** [`kas_daftar_akun`](#kas_daftar_akun)

### party_open_invoices

**Ringkasan:** Semua Invoice terbuka satu mitra di satu sisi (side=sales: Invoice Penjualan Customer; side=purchase: Invoice Pembelian Supplier), tanpa batas halaman, urut tertua dulu (tanggal, jatuh tempo, nomor). Terbuka = status Submitted/PartiallyPaid/Overdue dengan outstanding > Rp 0,01, sama dengan yang dibaca alokasi pembayaran. Pakai sebelum pay_record untuk memilih Invoice yang dilunasi dan menghitung sisa saldo tanpa Invoice. Izin: lihat Invoice di sisi itu atau lihat Pembayaran.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Catatan akses:** Butuh izin lihat Invoice Penjualan (side=sales) atau Invoice Pembelian (side=purchase), atau izin lihat Pembayaran. Lewat AIRA butuh izin lihat modul payment: izin Invoice saja belum cukup, karena jawabannya sisa tagihan untuk mencatat pembayaran.
- **Handler:** `GET /api/parties/:id/open-invoices` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID mitra (UUID) |
| `side` | query | enum: `sales`, `purchase` | ya | Sisi: sales (piutang Customer) atau purchase (hutang Supplier) |

**Contoh pemanggilan**

```json
{
  "tool": "party_open_invoices",
  "args": {
    "id": "<id>",
    "side": "sales"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data[] {id, invoiceNumber, date, dueDate, grandTotal, outstanding, status}, total } urut>"
}
```

**Isi hasil:** { data[] {id, invoiceNumber, date, dueDate, grandTotal, outstanding, status}, total } urut tertua dulu.

**Error umum**

- 400 OPEN_INVOICES_SIDE: side bukan sales atau purchase
- 403: tanpa izin lihat Invoice di sisi itu maupun Pembayaran
- 404: pihak tidak ditemukan

**Tool terkait:** [`pay_record`](#pay_record), [`si_list`](penjualan.md#si_list), [`pi_list`](pembelian.md#pi_list), [`party_get`](master-data.md#party_get)

### pay_cancel

**Ringkasan:** Membatalkan pembayaran Receive/Pay: alokasi dibalik (sisa tagihan Invoice dipulihkan, saldo awal pihak yang diambil sisa pembayaran dikembalikan ke sisinya) dan baris alokasinya ditandai batal (riwayat tetap tersimpan, tidak dihapus), jurnal pembayaran dibatalkan (void) dan saldo akun dibalik persis per baris jurnalnya; uang muka dari kelebihan bayarnya ikut dilepas (ditolak bila sudah dipakai di Invoice atau di-refund). Ditolak selama pembayaran itu punya refund aktif (batalkan refund-nya dulu). Refund (VendorRefund/CustomerRefund) juga dibatalkan di sini: jurnalnya dibatalkan, Invoice yang dibukanya dilunasi lagi, dan saldo awal yang dikembalikannya diambil lagi. Uang muka dan refund uang muka tidak bisa dibatalkan di sini (lewat menu Uang Muka).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/payments/:id/cancel` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pembayaran (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di pembayaran dan jurnalnya. |

**Contoh pemanggilan**

```json
{
  "tool": "pay_cancel",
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
  "confirm": "Batalkan pembayaran <id>. Alokasi dan jurnalnya dibalik"
}
```

**Isi hasil:** Pembayaran dengan status Cancelled.

**Efek pembukuan/stok:** Jurnal pembayaran dibatalkan (void, tanpa jurnal balik): ledger-nya ditandai batal dan saldo akun dibalik per baris jurnal, jadi akun Piutang/Hutang yang dipulihkan adalah akun saat posting walaupun pemetaan Akun Sistem sudah berubah. Pembayaran lama tanpa jurnal dibalik dari nominal dan pemetaan Piutang/Hutang saat ini. sisa tagihan Invoice terkait naik kembali sebesar alokasi bersih (alokasi pembayaran dikurangi refund-nya), status invoice diturunkan ulang dari sisanya (Invoice pembelian yang sisanya kembali sama dengan grand total menjadi Submitted, bukan PartiallyPaid), dan baris alokasi pembayaran beserta baris negatif refund-nya ditandai batal; alokasi saldo awal (OpeningReceivable/OpeningPayable/OpeningUnassigned) dikembalikan ke saldo awal pihak, sehingga piutang/hutang pihak kembali sama dengan Buku Besar. Uang muka dari sisa kelebihan bayar (overpayment = deposit) dilepas: Payment uang mukanya Cancelled dan saldo uang muka pihak turun; baris Uang Muka di jurnal pembayaran ikut ter-void. Batal refund (VendorRefund/CustomerRefund): jurnal refund dibatalkan (saldo akun dibalik per baris), sisa tagihan Invoice yang dibukanya turun lagi sebesar baris negatifnya (status diturunkan ulang), baris negatif refund ditandai batal, dan saldo awal yang dikembalikannya diambil lagi dari bucket yang sama; bagian tak teralokasi refund kembali menjadi sisa pembayaran asal. Bila Invoice yang dibuka kembali punya kredit Supplier dari revisi harga turun dan sisa hutangnya akan melebihi grand total, kelebihan itu (sisa hutang + yang dibuka - grand total) saja yang diambil dari kredit yang belum dipakai, terkecil dulu, sebagian bila kreditnya lebih besar (nilai Payment kredit turun), dalam transaksi yang sama: jurnal JV-<noPI>-REV-<n>-REL (lalu -REL-2 dst.) DR Hutang Usaha / CR Uang Muka Pembelian (ber-Supplier, bertanggal hari ini), baris alokasi negatifnya dibatalkan (sebagian: baris positif sebesar yang dilepas), saldo uang muka Supplier turun, dan sisa hutang Invoice naik sebesar yang dibuka dikurangi yang dilepas. Pembatalan yang tidak membuka Invoice melebihi grand total tidak menyentuh kredit.

**Teks konfirmasi:** Batalkan pembayaran {id}. Alokasi dan jurnalnya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: Pembayaran sudah dibatalkan
- 400: Gunakan endpoint Uang Muka untuk membatalkan uang muka
- 400 DEPOSIT_REFUND_USE_DEPOSIT_MODULE: pembayaran ini refund uang muka (VendorDepositRefund/CustomerDepositRefund); batalkan dari menu Uang Muka Supplier/Customer
- 400 PAYMENT_OF_REQUEST: pembayaran ini dibuat dari Pengajuan Pembayaran (pesan menyebut nomornya); batalkan lewat payreq_cancel_payment supaya status pengajuannya ikut kembali
- 400 PAYMENT_HAS_ACTIVE_REFUND: Receive/Pay ini punya refund aktif (pesan menyebut nomornya); batalkan refund itu dulu lewat pay_cancel
- 400 REFUND_INVOICE_RESETTLED: batal refund ditolak karena Invoice yang dibukanya sudah dilunasi lagi atau dibatalkan; batalkan pelunasan lain itu dulu
- 400 REFUND_OPENING_CONSUMED: batal refund ditolak karena saldo awal yang dikembalikannya sudah dipakai pembayaran lain; batalkan pembayaran itu dulu
- 400 REFUND_UNSOURCED_MANUAL: refund lama tanpa pembayaran asal tidak bisa dibatalkan otomatis; arahkan pengguna membuat jurnal koreksi manual (toolset akuntansi)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan dokumen ini lebih dulu; tidak ada yang dibalik dua kali. Muat ulang lalu periksa statusnya.
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan atau sisa hutang Invoice pembelian akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)
- 400 CUSTOMER_CREDIT_APPLIED / VENDOR_CREDIT_APPLIED: uang muka dari kelebihan bayar pembayaran ini sudah dipakai di Invoice; batalkan penggunaannya dulu (cdep_apply_cancel / vdep_apply_cancel)
- 400 CUSTOMER_CREDIT_REFUNDED / VENDOR_CREDIT_REFUNDED: uang muka dari kelebihan bayar pembayaran ini sudah di-refund; batalkan refund-nya dulu
- 400 PAYMENT_HAS_REPAIR_CREDIT: kelebihan bayar pembayaran ini sudah dijadikan uang muka oleh skrip perbaikan data lama, atau sudah ikut dalam uang muka dari pembayaran lain pihak yang sama; tidak ada tool untuk membatalkannya, minta operator meng-undo run perbaikannya dulu dengan persetujuan akuntan
- 400: alasan pembatalan maksimal 500 karakter
- 400 PI_REVISION_CREDIT_ACTIVE: Pay ini melunasi Invoice yang revisi harga turunnya membuat kredit Supplier, pembatalannya akan membuka Invoice melebihi grand total, dan kredit yang belum dipakai tidak cukup menutup kelebihan itu karena sisanya sudah dipakai di Invoice lain atau di-refund; batalkan penggunaan/refund kredit itu dulu
- 409 PI_REVISION_CREDIT_RACE: Invoice yang dilunasi Pay ini baru saja direvisi dan menghasilkan kredit Supplier saat pembatalan berjalan; ulangi pembatalan
- 400 PAYMENT_HAS_REST_DECISION: sisa pembayaran ini, atau pembayaran lain yang memakai sisanya, sudah punya keputusan; batalkan keputusannya dulu lewat pay_rest_decision_cancel

**Tool terkait:** [`pay_get`](#pay_get), [`vdep_cancel`](pembelian.md#vdep_cancel), [`pi_cancel`](pembelian.md#pi_cancel), [`pay_rests`](#pay_rests)

### pay_cash_journals

**Ringkasan:** 100 baris jurnal terakhir yang menyentuh akun kas/bank (akun yang dipetakan Kas & Bank / CASH, per id) yang bukan hasil pembayaran (nomor bukan JV-PAY): pindah buku, biaya, penerimaan lewat jurnal manual.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Handler:** `GET /api/payments/cash-journals` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "pay_cash_journals",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{ id, journalEntryId, date, entryNumber, narration, partyName, amount, isCredit, >"
}
```

**Isi hasil:** { data: [{ id, journalEntryId, date, entryNumber, narration, partyName, amount, isCredit, status }] }.

**Tool terkait:** [`pay_ledger`](#pay_ledger)

### pay_get

**Ringkasan:** Detail satu pembayaran: pihak, akun kas/bank, split, alokasi ke invoice, dan jurnal (baris debit/kredit per akun).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Handler:** `GET /api/payments/:id` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pembayaran (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "pay_get",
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
  "data": "<Payment lengkap + party, account, splits, allocations (invoiceType SalesInvoice/PurchaseIn>"
}
```

**Isi hasil:** Payment lengkap + party, account, splits, allocations (invoiceType SalesInvoice/PurchaseInvoice dengan invoiceNumber, atau OpeningReceivable/OpeningPayable/OpeningUnassigned = bagian yang mengurangi saldo awal pihak, invoiceId = id pihak, invoiceNumber null; hanya alokasi aktif: pembayaran yang dibatalkan tidak punya alokasi aktif; refund punya alokasi bernilai negatif ke Invoice yang dibukanya kembali; alokasi Receive/Pay ditampilkan bersih setelah dikurangi refund-nya, target yang direfund penuh tidak tampil), journalEntry.items, refundable (Receive/Pay Submitted saja, selain itu null) = batas refund dari pembayaran ini { unallocated: sisa tak teralokasi, invoices: [{ invoiceType, invoiceId, invoiceNumber, amount }], openings: [{ invoiceType, amount }], total } (string desimal; pay_record refund di atas total ditolak REFUND_EXCEEDS_SOURCE).

**Error umum**

- 404: Pembayaran tidak ditemukan

**Tool terkait:** [`pay_cancel`](#pay_cancel), [`pay_ledger`](#pay_ledger)

### pay_ledger

**Ringkasan:** Daftar Transaksi Kas & Bank gabungan: pembayaran dan baris jurnal pada akun kas/bank dalam satu daftar ber-paging. Filter tipe, arah masuk/keluar, status, pihak, rekening, tanggal, dan pencarian. Akun kas/bank = akun yang dipetakan Kas & Bank (CASH) di Akun Sistem, per id; transfer antar dua akun CASH tampil sebagai Transfer di kedua sisi. Hanya pembayaran pada akun kas/bank yang ikut: uang muka dari retur atau kelebihan bayar (tercatat di akun Uang Muka) tidak dihitung sebagai uang masuk/keluar.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Handler:** `GET /api/payments/ledger` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 25, maksimum 500). |
| `search` | query | `string` | tidak | Cari nomor/pihak/keterangan. |
| `type` | query | enum: `Receive`, `Pay`, `VendorDeposit`, `CustomerDeposit`, `VendorRefund`, `CustomerRefund`, `VendorDepositRefund`, `CustomerDepositRefund`, `Transfer`, `Expense`, `JournalIn` | tidak | Jenis transaksi (Transfer = pindah buku, Expense/JournalIn = dari jurnal). |
| `direction` | query | enum: `in`, `out` | tidak | in = uang masuk; out = uang keluar. |
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status dokumen. |
| `partyId` | query | `string` | tidak | ID pihak. |
| `accountId` | query | `string` | tidak | ID akun kas/bank. |
| `startDate` | query | `date` | tidak | Tanggal dari (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal sampai (YYYY-MM-DD). |
| `sort` | query | `string` | tidak | date, number, party, amount; awalan - = menurun (bawaan -date). |

**Contoh pemanggilan**

```json
{
  "tool": "pay_ledger",
  "args": {
    "page": 1,
    "limit": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: baris kas/bank (sumber payment atau journal, arah, jumlah, pihak, rekening), total>"
}
```

**Isi hasil:** { data: baris kas/bank (sumber payment atau journal, arah, jumlah, pihak, rekening), total, page, limit }.

**Error umum**

- 400: tipe/arah/status/format tanggal tidak dikenal

**Tool terkait:** [`pay_ledger_summary`](#pay_ledger_summary), [`pay_get`](#pay_get)

### pay_ledger_summary

**Ringkasan:** Ringkasan Transaksi Kas & Bank (jumlah transaksi, uang masuk, uang keluar, netto) untuk filter yang sama dengan pay_ledger. Akun kas/bank = akun yang dipetakan Kas & Bank (CASH) di Akun Sistem, per id; transfer antar dua akun CASH tampil sebagai Transfer di kedua sisi. Hanya pembayaran pada akun kas/bank yang ikut: uang muka dari retur atau kelebihan bayar (tercatat di akun Uang Muka) tidak dihitung sebagai uang masuk/keluar.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Handler:** `GET /api/payments/ledger/summary` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `search` | query | `string` | tidak | Cari nomor/pihak/keterangan. |
| `type` | query | `string` | tidak | Jenis transaksi (lihat pay_ledger). |
| `direction` | query | enum: `in`, `out` | tidak | Arah uang. |
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status dokumen. |
| `partyId` | query | `string` | tidak | ID pihak. |
| `accountId` | query | `string` | tidak | ID akun kas/bank. |
| `startDate` | query | `date` | tidak | Tanggal dari. |
| `endDate` | query | `date` | tidak | Tanggal sampai. |

**Contoh pemanggilan**

```json
{
  "tool": "pay_ledger_summary",
  "args": {
    "search": "<search>",
    "type": "<type>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ count, moneyIn, moneyOut, net }.>"
}
```

**Isi hasil:** { count, moneyIn, moneyOut, net }.

**Tool terkait:** [`pay_ledger`](#pay_ledger)

### pay_list

**Ringkasan:** Daftar transaksi pembayaran (Payment: terima, bayar, uang muka, refund), urut tanggal terbaru dan dipaging. Bisa disaring per Customer/Supplier, tipe, status, dan nomor. Untuk filter arah, rekening, dan tanggal gunakan pay_ledger.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Handler:** `GET /api/payments` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 50, maksimum 200). |
| `partyId` | query | `uuid` | tidak | ID Customer / Supplier. |
| `paymentType` | query | enum: `Receive`, `Pay`, `VendorDeposit`, `CustomerDeposit`, `VendorRefund`, `CustomerRefund`, `VendorDepositRefund`, `CustomerDepositRefund` | tidak | Tipe pembayaran. |
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status pembayaran. |
| `search` | query | `string` | tidak | Cari nomor pembayaran / nomor referensi. |

**Contoh pemanggilan**

```json
{
  "tool": "pay_list",
  "args": {
    "page": 1,
    "limit": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: Payment[] (+ party, splits), total, page, limit }.>"
}
```

**Isi hasil:** { data: Payment[] (+ party, splits), total, page, limit }.

**Error umum**

- 400: tipe atau status tidak dikenal.

**Tool terkait:** [`pay_ledger`](#pay_ledger), [`pay_get`](#pay_get)

### pay_record

**Ringkasan:** Mencatat transaksi kas/bank dan langsung memposting jurnal. Enam jenis (paymentType): Receive (terima dari Customer), Pay (bayar ke Supplier), VendorDeposit, CustomerDeposit, VendorRefund, CustomerRefund. Receive/Pay dialokasikan persis sesuai allocations bila dikirim (tanpa FIFO, termasuk daftar kosong); tanpa allocations otomatis ke Invoice terbuka terlama yang bertanggal sama atau sebelum tanggal pembayaran. Boleh multi-akun lewat splits. Sisa pembayaran lama yang belum punya tujuan diselesaikan lewat pay_rests dan pay_rest_decide.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment` / `edit`)
- **Handler:** `POST /api/payments` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal transaksi (YYYY-MM-DD). |
| `partyId` | body | `uuid` | ya | ID Customer/Supplier. |
| `amount` | body | `number` | ya | Jumlah Rp > 0. |
| `paymentType` | body | enum: `Receive`, `Pay`, `VendorDeposit`, `CustomerDeposit`, `VendorRefund`, `CustomerRefund` | ya | Receive \| Pay \| VendorDeposit \| CustomerDeposit \| VendorRefund \| CustomerRefund. |
| `accountId` | body | `uuid` | ya | Akun kas/bank: harus akun yang dipetakan sebagai Kas & Bank di Akun Sistem (dicocokkan per akun, bukan awalan nomor; 1.1.10 bukan akun kas walaupun 1.1.1 akun kas), detail dan aktif; pilih lewat coa_flat rule=payment_account. Wajib juga saat memakai splits, dan harus salah satu split akun Kas & Bank. |
| `allocations` | body | `array<object>` | tidak | Receive/Pay saja: alokasi pilihan { invoiceType (SalesInvoice untuk Receive, PurchaseInvoice untuk Pay), invoiceId, amount > 0 }. Invoice milik pihak yang sama, terbuka (Submitted/PartiallyPaid/Overdue) dengan sisa > 0,01, bertanggal sama atau sebelum date, amount <= sisanya, tiap Invoice sekali, total <= amount. Dikirim (termasuk []) = hanya Invoice ini, tanpa FIFO; sisanya ke saldo awal pihak. Tidak dikirim = FIFO ke Invoice terlama (tanggal, jatuh tempo, nomor) yang bertanggal sama atau sebelum date. Sisa sesudah Invoice dan saldo awal (> Rp 0,01) ditolak, kecuali overpayment = deposit. |
| `allocations[].invoiceType` | body | enum: `SalesInvoice`, `PurchaseInvoice` | ya |  |
| `allocations[].invoiceId` | body | `uuid` | ya |  |
| `allocations[].amount` | body | `number` | ya |  |
| `overpayment` | body | enum: `reject`, `deposit` | tidak | Receive/Pay: perlakuan sisa yang tidak terserap Invoice maupun saldo awal. Kosong atau reject = ditolak 400 PAYMENT_OVERPAYMENT. deposit = sisa itu dijadikan Uang Muka pihak (Uang Muka Customer untuk Receive, Uang Muka Supplier untuk Pay) dengan nomor PAY kedua; pakai hanya bila pengguna memilih menjadikan sisa uang muka. |
| `splits` | body | `array<object>` | tidak | Pecahan multi-akun { accountId, amount, notes } untuk Receive/Pay; total harus sama dengan amount. Akun split: akun Kas & Bank (dipetakan di Akun Sistem) atau akun beban/pendapatan detail aktif; minimal satu split akun Kas & Bank. Ditolak: akun kontrol (Piutang, Hutang, Uang Muka, Hutang Belum Ditagih, Persediaan), akun pajak, akun grup, akun nonaktif. Receive saja: boleh akun PPh 23 dipotong Customer (1.5.4). Pilih akun lewat coa_flat rule=payment_split (Pay) atau rule=payment_split_receive (Receive). |
| `splits[].accountId` | body | `uuid` | ya |  |
| `splits[].amount` | body | `number` | ya |  |
| `splits[].notes` | body | `string` | tidak |  |
| `referenceNo` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `isOpeningBalance` | body | `boolean` | tidak | VendorDeposit/CustomerDeposit saja: true = saldo awal uang muka pihak per tanggal saldo awal (lawan Ekuitas Saldo Awal 3.1, accountId diabaikan). date wajib sama dengan tanggal saldo awal (cutoverDate di coa_get_opening). Nilai ini MENGGANTI saldo awal uang muka pihak itu yang sudah ada, bukan menambah; nilai yang sama tidak menulis apa pun. |
| `refundSourcePaymentId` | body | `uuid` | tidak | VendorRefund/CustomerRefund: WAJIB, ID pembayaran asal yang dikembalikan (Receive untuk CustomerRefund, Pay untuk VendorRefund, pihak yang sama, belum dibatalkan). Tanggal refund (date) sama dengan tanggal pembayaran asal atau sesudahnya. |
| `salesOrderId` | body | `uuid` | tidak | CustomerDeposit: tautkan uang muka ke Sales Order. |
| `proformaInvoiceId` | body | `uuid` | tidak | CustomerDeposit saja: ID Proforma Invoice yang ditagih, supaya uang muka ini terhitung di proforma itu (proforma_get). Customer-nya harus sama. |

**Contoh pemanggilan**

```json
{
  "tool": "pay_record",
  "args": {
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
    "amount": 1,
    "paymentType": "Receive",
    "accountId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Catat penerimaan dari Customer Rp 1 untuk 00000000-0000-0000-0000-000000000000 tanggal 31 Jan 2026 lewat 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** Payment yang dibuat + party + openingTakenAmount (bagian Receive/Pay yang mengurangi saldo awal pihak) + unallocatedAmount (sisa yang tidak teralokasi, paling banyak Rp 0,01 karena sisa lebih besar ditolak) + depositCredit ({ id, paymentNumber, amount } uang muka dari sisa bila overpayment = deposit, selain itu null). HTTP 201.

**Efek pembukuan/stok:** Receive: DR Kas/Bank (per split) / CR Piutang Usaha (1.2.1), outstanding SI turun. Pay: DR Hutang Usaha (2.1.1) / CR Kas/Bank (per split), outstanding PI turun. VendorDeposit: DR Uang Muka Supplier (1.3) / CR Kas-Bank. CustomerDeposit: DR Kas-Bank / CR Uang Muka Customer (2.1.2). isOpeningBalance (uang muka saldo awal): satu jurnal JV- bersumber OPENING berkunci per pihak (OPENING:PARTY:<id>:VDEP|CDEP) bertanggal saldo awal, VendorDeposit DR Uang Muka Supplier / CR Ekuitas Saldo Awal 3.1, CustomerDeposit DR 3.1 / CR Uang Muka Customer, dengan Payment uang muka baru; uang muka saldo awal pihak itu yang lama (berkunci, atau dari layar uang muka/impor lama) dibatalkan dulu (Payment Cancelled + jurnal void, bukan dihapus). VendorRefund: DR Bank / CR Hutang Usaha. CustomerRefund: DR Piutang Usaha / CR Bank. Keduanya wajib refundSourcePaymentId (disimpan sebagai pembayaran asal refund). Urutan pengembalian: dulu sisa pembayaran asal yang tidak teralokasi (amount dikurangi alokasi aktif termasuk saldo awal, uang muka dari kelebihan bayarnya, dan bagian tak teralokasi refund sebelumnya; kelebihan bayar lama sebelum aturan PAYMENT_OVERPAYMENT) tanpa membuka Invoice, lalu Invoice pembayaran asal dibuka kembali lewat baris alokasi bernilai negatif milik refund bertanggal refund, lalu saldo awal yang diambilnya dipulihkan (baris Opening* negatif); alokasi pembayaran asal tidak diubah. Batas refund = sisa tak teralokasi + alokasi aktif pembayaran asal dikurangi refund sebelumnya. Refund bisa dibatalkan lewat pay_cancel. Sisa Receive/Pay yang tidak teralokasi ke Invoice mengurangi saldo awal pihak di sisi pembayaran saja (Receive: saldo awal piutang, Pay: saldo awal hutang; mitra Both tidak pernah memotong sisi lain), dicatat sebagai alokasi OpeningReceivable/OpeningPayable/OpeningUnassigned (invoiceId = id pihak); sisa yang masih ada sesudah itu (> Rp 0,01) ditolak PAYMENT_OVERPAYMENT dan tidak ada yang diposting, kecuali overpayment = deposit: sisa itu masuk jurnal yang sama sebagai CR Uang Muka Customer (Receive: DR Kas / CR Piutang sebesar yang teralokasi + saldo awal / CR Uang Muka Customer sisa) atau DR Uang Muka Supplier (Pay: DR Hutang teralokasi + saldo awal + DR Uang Muka Supplier sisa / CR Kas), ber-partyId, dan dicatat sebagai Payment CustomerDeposit/VendorDeposit bernomor PAY kedua tanpa jurnal sendiri (pembayaran asal disimpan sebagai sumbernya), saldo uang muka pihak naik. Uang muka itu bisa dipakai di Invoice atau di-refund lewat menu Uang Muka, dan dilepas saat pembayaran asal dibatalkan.

**Teks konfirmasi:** Catat {paymentType}[ Rp {amount}][ untuk {partyId}][ tanggal {date}][ lewat {accountId}]

**Prasyarat**

- Periode fiskal terbuka
- Pihak aktif dan tipe sesuai (uang muka Supplier hanya Supplier, uang muka Customer hanya Customer)
- Akun kas/bank valid

**Error umum**

- 400: Total split tidak sama dengan jumlah pembayaran
- 400 PAYMENT_ACCOUNT_NOT_CASH: Akun yang dipilih bukan akun kas/bank (accountId tidak dipetakan sebagai Kas & Bank di Akun Sistem)
- 400 ACCOUNT_ROOT_TYPE / ACCOUNT_CONTROL / ACCOUNT_GROUP / ACCOUNT_INACTIVE / ACCOUNT_NOT_FOUND: akun split tidak boleh dipakai (bukan Kas & Bank atau beban/pendapatan detail aktif; akun kontrol, pajak, grup, nonaktif; 1.5.4 hanya di Receive)
- 400 PAYMENT_SPLIT_NO_CASH: tidak ada split yang akun Kas & Bank
- 400 PAYMENT_ACCOUNT_NOT_SPLIT: dengan splits, accountId bukan salah satu split akun Kas & Bank
- 400 ACCOUNT_INACTIVE / ACCOUNT_GROUP: accountId akun Kas & Bank yang nonaktif atau akun grup
- 400: Uang muka hanya dapat dibuat untuk Supplier
- 400 REFUND_SOURCE_REQUIRED: VendorRefund/CustomerRefund tanpa refundSourcePaymentId; cari pembayaran asalnya dulu (pay_list / pay_ledger)
- 400 REFUND_EXCEEDS_SOURCE: nilai refund melebihi yang masih bisa direfund dari pembayaran asal (sisa tak teralokasi + Invoice + saldo awal yang masih diselesaikannya); pesan menyebut batasnya, jangan diulang dengan nilai yang sama
- 400: pembayaran asal tidak ditemukan, beda pihak, bukan Receive/Pay yang sesuai, atau sudah dibatalkan
- 400 REFUND_BEFORE_SOURCE: tanggal refund sebelum tanggal pembayaran asal; pakai tanggal pembayaran asal atau sesudahnya, jangan diulang dengan tanggal yang sama
- 400 PI_REVISION_CREDIT_ACTIVE: VendorRefund atas Pay yang melunasi Invoice dengan kredit Supplier dari revisi harga turun melebihi grand total − sisa hutang Invoice itu; refund dari Pay paling banyak selisih itu, sisanya refund lewat kredit Supplier (refund uang muka Supplier), atau batalkan Pay-nya
- 400 PAYMENT_ALLOCATION_NOT_ALLOWED: allocations dikirim untuk jenis selain Receive/Pay
- 400 PAYMENT_ALLOCATION_INVALID: invoiceType tidak sesuai sisi pembayaran (Receive = SalesInvoice, Pay = PurchaseInvoice) atau amount alokasi <= 0
- 400 PAYMENT_ALLOCATION_DUPLICATE: Invoice yang sama muncul lebih dari sekali di allocations
- 400 PAYMENT_ALLOCATION_EXCEEDS_AMOUNT: total allocations melebihi amount
- 400 PAYMENT_ALLOCATION_INVOICE_NOT_FOUND: invoiceId di allocations tidak ada
- 400 PAYMENT_ALLOCATION_PARTY_MISMATCH: Invoice di allocations milik Customer/Supplier lain
- 400 PAYMENT_ALLOCATION_INVOICE_NOT_OPEN: Invoice di allocations berstatus Draft/Paid/Cancelled atau sisanya 0; ambil daftar Invoice terbuka dulu
- 400 PAYMENT_ALLOCATION_AFTER_PAYMENT: Invoice di allocations bertanggal sesudah date
- 400 PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING: amount alokasi melebihi sisa Invoice itu
- 400 PAYMENT_OVERPAYMENT: Receive/Pay menyisakan jumlah yang tidak terserap Invoice (dipilih atau FIFO, hanya yang bertanggal sama atau sebelum date) maupun saldo awal pihak, dan overpayment bukan deposit; pesan menyebut sisanya. Kurangi amount, pilih Invoice lain, atau kirim overpayment = deposit bila pengguna memilih menjadikan sisanya uang muka; jangan diulang dengan nilai yang sama
- 400 OPENING_DATE_MISMATCH: isOpeningBalance dengan date selain tanggal saldo awal
- 400 OPENING_IN_USE: uang muka saldo awal yang lama sudah dipakai di Invoice, di-refund, atau berasal dari retur; tidak bisa diganti
- 400 OPENING_LEGACY_REVIEW: pihak masih punya jurnal saldo awal uang muka lama tanpa kunci yang bukan milik Payment; akuntan menjalankan audit saldo awal dulu
- 400 PERIOD_CLOSED: uang muka saldo awal yang lama ada di tahun buku tertutup
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan atau sisa hutang Invoice pembelian akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)
- 400 PARTY_TYPE_MISMATCH: mitra tidak punya sisi pembayaran ini (Receive, CustomerDeposit, CustomerRefund = sisi Piutang: Customer/Both; Pay, VendorDeposit, VendorRefund = sisi Hutang: Supplier/Both)

**Tool terkait:** [`pi_list`](pembelian.md#pi_list), [`vdep_apply`](pembelian.md#vdep_apply), [`pay_cancel`](#pay_cancel), [`pay_ledger`](#pay_ledger), [`party_open_invoices`](#party_open_invoices), [`pay_rests`](#pay_rests)

### pay_rest_decide

**Ringkasan:** Memutuskan sisa kelebihan bayar sebuah Receive/Pay: deposit = jadi uang muka, refund = uang dikembalikan, move = dipindah ke Invoice lain pihak yang sama, correct = nominal salah ketik dan diperbaiki, leave = dibiarkan dengan alasan. Tidak ada pilihan bawaan: tanyakan keputusannya ke pengguna, juga tanggal dan referensi mutasi bank, akun, atau alasannya; jangan dikarang. Baca pay_rests dulu.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment` / `edit`)
- **Handler:** `POST /api/payments/:id/rest-decisions` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pembayaran asal (payment.id di pay_rests). |
| `decision` | body | enum: `deposit`, `refund`, `move`, `correct`, `leave` | ya | Keputusan pengguna: deposit, refund, move, correct, atau leave. |
| `amount` | body | `number` | ya | Jumlah yang diputus, paling banyak available di pay_rests (maks 2 desimal). correct selalu seluruh sisanya. |
| `targetInvoiceId` | body | `string` | tidak | move: ID Invoice terbuka pihak yang sama. Jenis lain: jangan diisi. |
| `accountId` | body | `string` | tidak | refund: akun kas/bank tempat uang keluar atau masuk. Jenis lain: jangan diisi. |
| `bankMutationDate` | body | `date` | tidak | refund, move, correct: tanggal mutasi bank yang sudah dicocokkan pengguna (YYYY-MM-DD). |
| `bankReference` | body | `string` | tidak | refund, move, correct: referensi mutasi bank (maks 100 karakter). |
| `reason` | body | `string` | tidak | correct dan leave: alasan dari pengguna (maks 500 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "pay_rest_decide",
  "args": {
    "id": "<id>",
    "decision": "deposit",
    "amount": 1
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Putuskan sisa pembayaran <id>: jadi uang muka Rp 1"
}
```

**Isi hasil:** 201 { id (ID keputusan), decision, amount, resultPayment { id, paymentNumber } atau null }.

**Efek pembukuan/stok:** deposit: jurnal JV-<nomor PAY> hari ini, Piutang/Hutang Usaha lawan Uang Muka pihak. refund: pembayaran refund bertanggal mutasi bank, Kas/Bank lawan Piutang/Hutang Usaha. move: alokasi ke Invoice tujuan, tanpa jurnal; sisa tagihannya turun. correct: periode terbuka = pembayaran dibatalkan dan dicatat ulang tanpa sisanya; periode tertutup atau terkunci = refund hari ini di akun bank yang sama. leave: tanpa jurnal, hanya alasan. Tidak ada efek stok.

**Teks konfirmasi:** Putuskan sisa pembayaran {id}: {decision} Rp {amount}[, akun {accountId}][, tanggal mutasi bank {bankMutationDate}][, alasan: {reason}]

**Error umum**

- 400 PAYMENT_REST_NONE / PAYMENT_REST_EXCEEDS: tidak ada sisa, atau amount melebihi yang tersedia; baca ulang pay_rests
- 400 PAYMENT_REST_OTHER_PARTY: Invoice tujuan milik pihak lain
- 400 PAYMENT_REST_BANK_DATE: tanggal mutasi bank sesudah hari ini
- 400 PAYMENT_REST_CANCEL_RIGHT: correct di periode terbuka butuh capability doc.cancel
- 400 PAYMENT_REST_CORRECT_WHOLE / PAYMENT_REST_CORRECT_SPLIT / PAYMENT_REST_CORRECT_DECIDED: correct hanya untuk seluruh sisa, bukan pembayaran multi-akun atau yang sebagian sisanya sudah diputus; tanyakan keputusan lain
- 400 PAYMENT_REST_UNCLEAR: asal sisanya belum jelas; hanya leave yang bisa, selebihnya diperiksa akuntan
- 400: tanggal, referensi, akun, Invoice tujuan, atau alasan yang dibutuhkan keputusan itu kosong

**Tool terkait:** [`pay_rests`](#pay_rests), [`pay_rest_decision_cancel`](#pay_rest_decision_cancel), [`party_open_invoices`](#party_open_invoices)

### pay_rest_decision_cancel

**Ringkasan:** Membatalkan satu keputusan atas sisa kelebihan bayar, dengan alasan: efeknya dibalik dan sisanya kembali terbuka. id dari pay_rests status=decided. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/payments/rest-decisions/:id/cancel` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID keputusan (pay_rests status=decided), bukan ID pembayaran. |
| `reason` | body | `string` | ya | Alasan pembatalan dari pengguna (maks 500 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "pay_rest_decision_cancel",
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
  "confirm": "Batalkan keputusan sisa pembayaran <id>, alasan: <reason>. Efeknya dibalik"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Jurnal, pembayaran, atau alokasi yang dibuat keputusan itu dibatalkan dan saldonya dibalik; leave tanpa jurnal. Tidak ada efek stok.

**Teks konfirmasi:** Batalkan keputusan sisa pembayaran {id}[, alasan: {reason}]. Efeknya dibalik

**Error umum**

- 400 PAYMENT_REST_DECISION_CANCELLED: keputusan sudah dibatalkan
- 400 PAYMENT_REST_OF_REPAIR: keputusan dari perbaikan data; hanya operator yang bisa membaliknya
- 400 PAYMENT_REST_REENTERED: pembayarannya sudah dicatat ulang (correct); batalkan pembayaran barunya
- 400 CUSTOMER_CREDIT_APPLIED / VENDOR_CREDIT_APPLIED: uang mukanya sudah dipakai di Invoice; batalkan pemakaiannya dulu
- 400 PERIOD_CLOSED / PERIOD_LOCKED: periode dokumennya sudah tertutup atau terkunci
- 403: tanpa capability doc.cancel
- 400 PAYMENT_REST_MOVE_REFUNDED: nilai yang dipindahkan sudah dikembalikan dengan refund; batalkan refund itu dulu

**Tool terkait:** [`pay_rests`](#pay_rests), [`pay_rest_decide`](#pay_rest_decide)

### pay_rests

**Ringkasan:** Sisa kelebihan bayar: pembayaran Receive/Pay yang sebagian uangnya belum punya tujuan (status=open), atau keputusan yang sudah diambil atasnya (status=decided). Dipakai sebelum pay_rest_decide dan untuk mencari id keputusan yang akan dibatalkan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `payment` / `view`)
- **Handler:** `GET /api/payments/rests` (src/routes/payments.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `open`, `decided` | tidak | open = belum diputus (bawaan), decided = sudah diputus. |
| `side` | query | enum: `sales`, `purchase` | tidak | sales = dari Customer, purchase = ke Supplier. Kosong = keduanya. |
| `search` | query | `string` | tidak | Cari nomor pembayaran atau nama pihak. |
| `page` | query | `number` | tidak | Halaman mulai 1. |
| `limit` | query | `number` | tidak | Baris per halaman (bawaan 25, maks 100). |

**Contoh pemanggilan**

```json
{
  "tool": "pay_rests",
  "args": {
    "status": "open",
    "side": "sales"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data, total, page, limit, totalAmount }. open: { payment { id, paymentNumber, date, amou>"
}
```

**Isi hasil:** { data, total, page, limit, totalAmount }. open: { payment { id, paymentNumber, date, amount, side, party, account, period open|closed|locked|missing }, rest, available (yang bisa diputus; 0 = sebabnya belum jelas, hanya leave), cause, correctBlocked split|decided|null }. decided: { id, decision, amount, payment, target, resultPayment, bankMutationDate, bankReference, reason, decidedBy, decidedAt, fromRepair }.

**Tool terkait:** [`pay_rest_decide`](#pay_rest_decide), [`pay_rest_decision_cancel`](#pay_rest_decision_cancel), [`pay_get`](#pay_get)

### pg_cancel

**Ringkasan:** Membatalkan setoran uang jaminan (hanya bila belum ada penyelesaian aktif): jurnal setoran dibatalkan dan saldo akun dibalik.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `project_guarantee` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `PATCH /api/project-guarantees/:id/cancel` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID uang jaminan (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di uang jaminan dan jurnalnya. |

**Contoh pemanggilan**

```json
{
  "tool": "pg_cancel",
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
  "confirm": "Batalkan uang jaminan <id>. Jurnal setorannya dibalik"
}
```

**Isi hasil:** Uang jaminan berstatus Dibatalkan.

**Efek pembukuan/stok:** Soft-cancel jurnal setoran (DR Uang Jaminan 1.8 / CR Kas-Bank): jurnal Cancelled, ledger isCancelled, saldo akun dibalik. Tidak membuat jurnal balikan baru. Jaminan lama tanpa jurnal (isOpening): hanya statusnya yang berubah.

**Teks konfirmasi:** Batalkan uang jaminan {id}. Jurnal setorannya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: Uang jaminan sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400: Sudah ada penyelesaian aktif - batalkan penyelesaian dulu
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400: alasan pembatalan maksimal 500 karakter

**Tool terkait:** [`pg_settlement_cancel`](#pg_settlement_cancel), [`pg_create`](#pg_create)

### pg_create

**Ringkasan:** Mencatat setoran uang jaminan proyek (penawaran/pelaksanaan/pemeliharaan) ke pemberi proyek dan langsung memposting jurnalnya. Dengan registerOnly: true mendaftarkan jaminan dari sebelum tanggal saldo awal yang nilainya sudah ada di saldo awal akun 1.8, tanpa jurnal dan tanpa kas keluar.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `project_guarantee` / `edit`)
- **Catatan akses:** registerOnly: true butuh capability journal.control (bawaan hanya Admin).
- **Handler:** `POST /api/project-guarantees` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal setoran (YYYY-MM-DD). Penyelesaian tidak boleh bertanggal sebelum tanggal ini. Bila registerOnly true: tanggal setor asli, harus sebelum tanggal saldo awal. |
| `partyId` | body | `uuid` | ya | ID pemberi proyek (Customer). |
| `guaranteeType` | body | `enum` | ya | Penawaran \| Pelaksanaan \| Pemeliharaan \| Lainnya. |
| `projectName` | body | `string` | ya | Nama proyek. |
| `referenceNo` | body | `string` | tidak | Nomor referensi (opsional). |
| `amount` | body | `number` | ya | Nilai jaminan Rp > 0, paling banyak 2 angka desimal. |
| `accountId` | body | `uuid` | tidak | Akun kas/bank sumber dana (dipetakan Kas & Bank / CASH di Akun Sistem, per id). Wajib bila registerOnly false; kirim "" bila registerOnly true. |
| `expectedReturnDate` | body | `date` | tidak | Perkiraan tanggal pengembalian (YYYY-MM-DD, opsional). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `registerOnly` | body | `boolean` | ya | false: setoran baru, jurnal diposting. true: jaminan lama yang sudah ada di buku besar, hanya didaftarkan. Selalu isi true atau false; jangan mengirim true tanpa persetujuan. |

**Contoh pemanggilan**

```json
{
  "tool": "pg_create",
  "args": {
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
    "guaranteeType": "<guaranteeType>",
    "projectName": "<projectName>",
    "amount": 1,
    "registerOnly": true
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Catat uang jaminan proyek Rp 1, disetor 31 Jan 2026 (hanya didaftarkan tanpa jurnal: ya)"
}
```

**Isi hasil:** Uang jaminan yang dibuat (guaranteeNumber, status Disetor); registerOnly: isOpening true, openingAsOf, journalEntryId dan accountId null.

**Efek pembukuan/stok:** Jurnal: DR Uang Jaminan Proyek (akun PROJECT_GUARANTEE, 1.8) / CR Kas-Bank sumber dana. Baris jurnal sengaja tanpa partyId agar piutang pihak tidak terdistorsi. Dengan registerOnly: tidak ada jurnal; jaminan dihitung di register sejak openingAsOf (tanggal saldo awal, atau awal tahun buku terbuka berikutnya bila tahun buku tanggal saldo awal sudah ditutup).

**Teks konfirmasi:** Catat uang jaminan proyek[ Rp {amount}][, disetor {date}][ dari {accountId}][ (hanya didaftarkan tanpa jurnal: {registerOnly})]

**Prasyarat**

- Periode fiskal terbuka
- Pihak aktif
- Akun kas/bank valid

**Error umum**

- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem
- 400: jumlah lebih dari 2 angka desimal, atau tanggal bukan YYYY-MM-DD
- 400: Pihak sudah tidak aktif
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 403: registerOnly tanpa capability journal.control
- 400 GUARANTEE_NOT_BEFORE_CUTOVER: registerOnly dengan tanggal setor pada atau sesudah tanggal saldo awal
- 400 GUARANTEE_BALANCE_UNAVAILABLE: tidak ada satu akun uang jaminan (sekarang atau bekas peran) yang saldo belum terdaftarnya, pada openingAsOf dan sekarang, menutup jumlahnya; saldo beberapa akun tidak dijumlahkan
- 400 GUARANTEE_ACCOUNT_SHARED: akun yang saldonya mencukupi juga dipakai peran Akun Sistem lain; petakan Uang Jaminan Proyek ke akun tersendiri dan pindahkan bagian jaminannya di saldo awal
- 400: registerOnly dengan accountId terisi

**Tool terkait:** [`pg_settle`](#pg_settle), [`pg_cancel`](#pg_cancel)

### pg_get

**Ringkasan:** Detail satu uang jaminan proyek beserta riwayat penyelesaian (pengembalian/hangus) dan akun yang memegang saldonya sekarang.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `project_guarantee` / `view`)
- **Handler:** `GET /api/project-guarantees/:id` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID uang jaminan (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "pg_get",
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
  "data": "<Jaminan + settlements[], outstanding, guaranteeAccount (akun pemegang saldo sekarang, meng>"
}
```

**Isi hasil:** Jaminan + settlements[], outstanding, guaranteeAccount (akun pemegang saldo sekarang, mengikuti pemindahan akun sistem), isOpening dan openingAsOf (jaminan lama tanpa jurnal).

**Error umum**

- 404: Uang jaminan tidak ditemukan

**Tool terkait:** [`pg_settle`](#pg_settle), [`pg_cancel`](#pg_cancel)

### pg_list

**Ringkasan:** Daftar uang jaminan proyek. Tanpa page: semua jaminan + ringkasan (filter partyId, status, guaranteeType). Dengan page: paging, status (Disetor/Selesai/Dibatalkan), filter jatuh tempo (overdue/dueSoon), tanggal, pencarian, sort; baris memuat dueState. asOf (kedua mode): posisi register per akhir hari itu.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `project_guarantee` / `view`)
- **Handler:** `GET /api/project-guarantees` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | tidak | ID pemberi proyek. |
| `status` | query | enum: `Disetor`, `Selesai`, `Dibatalkan` | tidak | Status jaminan. |
| `guaranteeType` | query | enum: `Penawaran`, `Pelaksanaan`, `Pemeliharaan`, `Lainnya` | tidak | Jenis jaminan. |
| `page` | query | `number` | tidak | Bila diisi aktifkan mode paging (limit bawaan 25, maksimum 200). |
| `limit` | query | `number` | tidak | Per halaman. |
| `due` | query | enum: `overdue`, `dueSoon` | tidak | Filter jatuh tempo pengembalian. |
| `startDate` | query | `date` | tidak | Tanggal dari. |
| `endDate` | query | `date` | tidak | Tanggal sampai. |
| `search` | query | `string` | tidak | Pencarian nomor/proyek/pihak. |
| `sort` | query | `string` | tidak | date, guaranteeNumber, party, projectName, expectedReturnDate, amount, outstanding; awalan - = menurun. |
| `asOf` | query | `date` | tidak | Posisi per akhir hari itu (YYYY-MM-DD, menurut tanggal jurnal): sisa, hangus, dan status saat itu; status/due menyaring keadaan hari itu, jaminan yang sudah dibatalkan tidak ikut. |

**Contoh pemanggilan**

```json
{
  "tool": "pg_list",
  "args": {
    "partyId": "00000000-0000-0000-0000-000000000000",
    "status": "Disetor"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data, summary } (tanpa page) atau { data, total, page, limit } (dengan page). Baris memu>"
}
```

**Isi hasil:** { data, summary } (tanpa page) atau { data, total, page, limit } (dengan page). Baris memuat isOpening, openingAsOf, guaranteeAccountId; dengan asOf juga statusAsOf, guaranteeAccount (akun pemegang sisa hari itu), dan comparedToGl (false: jaminan lama sebelum openingAsOf, tidak dibandingkan dengan buku besar).

**Tool terkait:** [`pg_summary`](#pg_summary), [`pg_get`](#pg_get), [`pg_settle`](#pg_settle)

### pg_settle

**Ringkasan:** Menyelesaikan uang jaminan: dikembalikan (kas masuk) dan/atau hangus (beban), parsial dan bisa berulang sampai sisa tepat 0. Tanggalnya tidak boleh sebelum tanggal setor atau penyelesaian aktif terakhir, dan totalnya tidak boleh melebihi sisa (tanpa toleransi). Sisa paling banyak Rp 1 bisa dibulatkan dengan roundRemainder.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `project_guarantee` / `edit`)
- **Handler:** `POST /api/project-guarantees/:id/settle` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID uang jaminan. |
| `date` | body | `date` | ya | Tanggal penyelesaian (YYYY-MM-DD); tidak boleh sebelum tanggal setor atau penyelesaian aktif terakhir. |
| `returnAmount` | body | `number` | ya | Bagian yang dikembalikan (Rp), paling banyak 2 angka desimal. Kirim 0 bila tidak ada. |
| `forfeitAmount` | body | `number` | ya | Bagian yang hangus/dipotong penalti (Rp), paling banyak 2 angka desimal. Kirim 0 bila tidak ada. |
| `returnAccountId` | body | `uuid` | tidak | Akun kas/bank penerima pengembalian (wajib bila returnAmount > 0). |
| `expenseAccountId` | body | `uuid` | tidak | Akun beban untuk bagian hangus (opsional; bawaan Beban Lain-lain). |
| `roundRemainder` | body | `boolean` | ya | true: sisa sesudah penyelesaian ini (paling banyak Rp 1) dibukukan ke akun Pembulatan (ROUNDING_ACCOUNT, 8.8) di jurnal yang sama sehingga jaminan Selesai. Untuk sisa kecil yang tertinggal, kirim true dengan returnAmount 0 dan forfeitAmount 0. Selalu isi true atau false. |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "pg_settle",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "returnAmount": 1,
    "forfeitAmount": 1,
    "roundRemainder": true
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Selesaikan uang jaminan <id>: dikembalikan Rp 1, hangus Rp 1, tanggal 31 Jan 2026 (bulatkan sisa sampai Rp 1: ya)"
}
```

**Isi hasil:** { settlement, outstanding (sisa jaminan), roundedAmount, status }. Bagian yang dibulatkan tersimpan di forfeitAmount penyelesaian.

**Efek pembukuan/stok:** Jurnal: DR Kas-Bank (returnAmount) + DR Akun Beban (forfeitAmount; bawaan Beban Lain-lain, harus akun EXPENSE non-grup) + DR Pembulatan (sisa, hanya dengan roundRemainder) / CR akun Uang Jaminan yang memegang saldo jaminan ini sekarang (total; mengikuti reklas pemindahan akun sistem). Status menjadi Selesai hanya bila sisa tepat 0.

**Teks konfirmasi:** Selesaikan uang jaminan {id}[: dikembalikan Rp {returnAmount}][, hangus Rp {forfeitAmount}][, tanggal {date}][ (bulatkan sisa sampai Rp 1: {roundRemainder})]

**Error umum**

- 400: Uang jaminan berstatus {status}, tidak bisa di-settle
- 400: Akun hangus harus akun beban (EXPENSE)
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem
- 400 GUARANTEE_OVER_SETTLED: total melebihi sisa jaminan (tanpa toleransi)
- 400 GUARANTEE_DATE_BEFORE_DEPOSIT: tanggal sebelum tanggal setor jaminan
- 400 GUARANTEE_DATE_BEFORE_OPENING: jaminan lama (registerOnly) di-settle sebelum openingAsOf
- 400 GUARANTEE_ACCOUNT_UNKNOWN: akun jaminan tidak tersimpan (jurnal setor tidak ditemukan)
- 400 GUARANTEE_DATE_BEFORE_LAST: tanggal sebelum penyelesaian aktif terakhir jaminan ini
- 400 GUARANTEE_ROUNDING_TOO_LARGE: roundRemainder padahal sisanya lebih dari Rp 1; isi jumlah dikembalikan atau hangus
- 400 AR_ADJUSTMENT_ROUNDING_SHARED: akun Pembulatan sama dengan akun Selisih Persediaan; petakan akun tersendiri di Akun Sistem
- 400: jumlah lebih dari 2 angka desimal, atau tanggal bukan YYYY-MM-DD
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`pg_get`](#pg_get), [`pg_settlement_cancel`](#pg_settlement_cancel)

### pg_settlement_cancel

**Ringkasan:** Membatalkan satu penyelesaian uang jaminan (pengembalian/hangus): jurnal penyelesaian dibatalkan dan sisa jaminan dipulihkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `project_guarantee` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/project-guarantees/settlements/:id/cancel` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penyelesaian (bukan ID jaminan). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di penyelesaian dan jurnalnya. |

**Contoh pemanggilan**

```json
{
  "tool": "pg_settlement_cancel",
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
  "confirm": "Batalkan penyelesaian uang jaminan (<id>). Jurnalnya dibalik"
}
```

**Isi hasil:** { message: 'Settlement dibatalkan.' }.

**Efek pembukuan/stok:** Soft-cancel jurnal penyelesaian (DR Kas-Bank/Beban/Pembulatan / CR Uang Jaminan 1.8): saldo akun dibalik, sisa jaminan naik (bagian yang dibulatkan ikut kembali), status jaminan Disetor lagi begitu ada sisa.

**Teks konfirmasi:** Batalkan penyelesaian uang jaminan[ ({id})]. Jurnalnya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: Penyelesaian sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400: Uang jaminan induk sudah dibatalkan
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400: alasan pembatalan maksimal 500 karakter

**Tool terkait:** [`pg_get`](#pg_get), [`pg_settle`](#pg_settle)

### pg_summary

**Ringkasan:** Ringkasan KPI uang jaminan proyek (jumlah, total setoran, sisa outstanding, yang jatuh tempo) untuk filter yang sama dengan daftar ber-paging. Dengan asOf: posisi per tanggal, termasuk sisa per akun pemegang saldo (bandingkan dengan saldo akun 1.8).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `project_guarantee` / `view`)
- **Handler:** `GET /api/project-guarantees/summary` (src/routes/projectGuarantees.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Disetor`, `Selesai`, `Dibatalkan` | tidak | Status jaminan. |
| `due` | query | enum: `overdue`, `dueSoon` | tidak | Filter jatuh tempo. |
| `guaranteeType` | query | `string` | tidak | Jenis jaminan. |
| `partyId` | query | `string` | tidak | ID pemberi proyek. |
| `startDate` | query | `date` | tidak | Tanggal dari. |
| `endDate` | query | `date` | tidak | Tanggal sampai. |
| `search` | query | `string` | tidak | Pencarian. |
| `asOf` | query | `date` | tidak | Posisi per akhir hari itu (YYYY-MM-DD, menurut tanggal jurnal): sisa, hangus, dan status saat itu; status/due menyaring keadaan hari itu, jaminan yang sudah dibatalkan tidak ikut. |

**Contoh pemanggilan**

```json
{
  "tool": "pg_summary",
  "args": {
    "status": "Disetor",
    "due": "overdue"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Total jumlah, setoran, sisa, dan hitungan jatuh tempo; dengan asOf ditambah accounts[] (si>"
}
```

**Isi hasil:** Total jumlah, setoran, sisa, dan hitungan jatuh tempo; dengan asOf ditambah accounts[] (sisa per akun) serta notComparedCount/notComparedOutstanding (jaminan lama yang belum dihitung di buku besar pada hari itu).

**Tool terkait:** [`pg_list`](#pg_list)

### rec_create

**Ringkasan:** Membuat template transaksi berulang. Jurnalnya bertanggal jatuh tempo (nextRunDate), lalu jadwal maju satu periode dari jatuh tempo itu; tanggal 29-31 jatuh di hari terakhir pada bulan yang lebih pendek (31 Jan, 28 Feb, 31 Mar). Hanya templateType journal yang dapat dieksekusi otomatis; tipe sales_invoice/purchase_invoice tersimpan tetapi eksekusinya belum didukung. templateData journal berisi narration dan items (accountId, debit, credit, partyId, description).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `recurring` / `edit`)
- **Handler:** `POST /api/recurring` (src/routes/recurring.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama template. |
| `templateType` | body | enum: `journal`, `sales_invoice`, `purchase_invoice` | ya | journal \| sales_invoice \| purchase_invoice (hanya journal yang bisa dieksekusi). |
| `frequency` | body | enum: `daily`, `weekly`, `monthly`, `quarterly`, `yearly` | ya | daily \| weekly \| monthly \| quarterly \| yearly. |
| `dayOfMonth` | body | `number` | tidak | Tanggal jatuh tempo dalam bulan (1-31) untuk monthly/quarterly; bila kosong diisi dari tanggal nextRunDate. yearly selalu mengikuti nextRunDate. |
| `nextRunDate` | body | `date` | ya | Jatuh tempo pertama (YYYY-MM-DD, WIB), tidak boleh sudah lewat; menjadi tanggal jurnal pertama. |
| `endDate` | body | `date` | tidak | Tanggal akhir (YYYY-MM-DD, WIB): jatuh tempo terakhir jatuh pada atau sebelum tanggal ini, sesudahnya template nonaktif otomatis. Kosong = tanpa akhir. |
| `templateData` | body | `object` | ya | Data template. Untuk journal: { narration, items: [{ accountId, debit, credit, description? }] } (minimal 2 baris, seimbang persis, angka 2 desimal; tanpa partyId; akun kontrol/pajak ditolak). Divalidasi saat disimpan. |
| `templateData.narration` | body | `string` | ya |  |
| `templateData.items` | body | `array<object>` | ya |  |
| `templateData.items[].accountId` | body | `uuid` | ya |  |
| `templateData.items[].debit` | body | `number` | ya |  |
| `templateData.items[].credit` | body | `number` | ya |  |
| `templateData.items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "rec_create",
  "args": {
    "name": "<name>",
    "templateType": "journal",
    "frequency": "daily",
    "nextRunDate": "2026-01-31",
    "templateData": {}
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat template transaksi berulang jurnal, harian mulai 31 Jan 2026"
}
```

**Isi hasil:** Template yang dibuat. HTTP 201.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok saat template disimpan. Perubahan template lewat AIRA menunggu persetujuan manusia untuk aktor level Standar (aktor level direct atau alat yang dipin otomatis mengeksekusinya segera). Jurnal baru dibuat nanti oleh eksekusi template (scheduler harian 02:00 atau rec_execute), bertanggal jatuh temponya.

**Teks konfirmasi:** Buat template transaksi berulang[ {templateType}][, {frequency}][ mulai {nextRunDate}]

**Error umum**

- 400: validasi skema (tipe/frekuensi/bentuk data tidak cocok)
- 400 JOURNAL_UNBALANCED / LINES_TOO_FEW / LINE_*: baris jurnal template tidak valid
- 400 ACCOUNT_CONTROL / ACCOUNT_*: akun kontrol/pajak/grup/nonaktif ditolak, begitu juga akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan (penyusutan lewat modul Aset Tetap)
- 400 PARTY_NOT_ALLOWED: template tidak boleh membawa pihak
- 400 RECURRING_DATE_PAST / RECURRING_DATE_BEFORE_LAST_RUN: tanggal berikutnya tidak valid
- 400 RECURRING_END_BEFORE_NEXT: tanggal akhir sebelum jatuh tempo pertama

**Tool terkait:** [`rec_execute`](#rec_execute), [`rec_update`](#rec_update)

### rec_delete

**Ringkasan:** Menonaktifkan template transaksi berulang (soft delete: isActive=false). Data template dan jurnal yang sudah dibuat tidak dihapus.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `recurring` / `edit`)
- **Handler:** `DELETE /api/recurring/:id` (src/routes/recurring.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID template (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "rec_delete",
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
  "confirm": "Nonaktifkan template transaksi berulang <id>"
}
```

**Isi hasil:** { message: 'Template berulang dinonaktifkan.' }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya menonaktifkan template; dapat diaktifkan kembali lewat rec_update).

**Teks konfirmasi:** Nonaktifkan template transaksi berulang {id}

**Tool terkait:** [`rec_update`](#rec_update), [`rec_list`](#rec_list)

### rec_execute

**Ringkasan:** Memposting jatuh tempo berjalan (nextRunDate) satu template berulang sekarang. Tipe journal diposting lewat jalur posting bersama sebagai Jurnal Umum bertanggal jatuh tempo itu (WIB), bukan tanggal dijalankan; bila periodenya dikunci atau tahun bukunya ditutup, bertanggal hari pertama periode terbuka dengan narasi menyebut periode asal dan notifikasi ke Admin/Akuntan; sumber RECURRING dengan kunci RECURRING:<id template>:<tanggal jatuh tempo>. Setelah berhasil, nextRunDate maju satu periode dari jatuh tempo itu, lastRunDate diisi waktu jalan, dan lastError dikosongkan. Satu jatuh tempo per eksekusi: yang paling lama dulu. occurrenceDate memposting satu jatuh tempo yang sudah terlewati tanpa jurnal aktif (jurnalnya dibatalkan, atau dulu terlompat); jadwal, status aktif, dan lastError tidak berubah. Sebelum jatuh tempo ditolak (RECURRING_NOT_DUE). Bila gagal, tidak ada jurnal, jadwal tidak maju, alasan disimpan di lastError template, dan Admin/Akuntan mendapat satu notifikasi per template per hari. Satu jatuh tempo hanya diposting sekali: selama jurnal aktifnya ada, eksekusi tidak memposting apa pun (RECURRING_ALREADY_RAN).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `recurring` / `edit`)
- **Handler:** `POST /api/recurring/:id/execute` (src/routes/recurring.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID template (UUID). |
| `occurrenceDate` | body | `date` | tidak | Jatuh tempo yang sudah terlewati (YYYY-MM-DD) dan belum punya jurnal aktif: harus sesuai jadwal template, atau pernah punya jurnal sendiri yang dibatalkan, dan sebelum nextRunDate. Kosong = jatuh tempo berjalan. |
| `confirmDoubtful` | body | `boolean` | tidak | Hanya bersama occurrenceDate, setelah ditolak RECURRING_OCCURRENCE_DOUBTFUL: true = pengguna sudah memeriksa jurnal yang disebut dan memastikan periode itu belum tercatat. Jangan diisi tanpa penegasan pengguna. |

**Contoh pemanggilan**

```json
{
  "tool": "rec_execute",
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
  "confirm": "Jalankan template transaksi berulang <id> sekarang. Jurnalnya langsung diposting"
}
```

**Isi hasil:** { success: true, result (jurnal) }; jatuh tempo berjalan sudah punya jurnal = HTTP 200 { success: false, code: RECURRING_ALREADY_RAN, message, result (jurnal itu) } tanpa posting; belum jatuh tempo atau gagal = HTTP 400 { error, code } (alasan gagal juga tersimpan di lastError template; belum jatuh tempo tidak).

**Efek pembukuan/stok:** Tipe journal: membuat Jurnal Umum berstatus Submitted dan memposting ke buku besar sesuai baris template (DR/CR menurut templateData); saldo akun diperbarui. Saat dieksekusi, template diperiksa ulang: seimbang tepat, maksimal 2 desimal, tanpa pihak, tanpa akun kontrol/pajak, tahun buku tanggal jatuh tempo ada. Tipe invoice: tidak ada efek (RECURRING_TYPE_UNSUPPORTED).

**Teks konfirmasi:** Jalankan template transaksi berulang {id} sekarang. Jurnalnya langsung diposting

**Prasyarat**

- Template bertipe journal dengan items valid
- Sudah jatuh tempo: nextRunDate (WIB) hari ini atau sebelumnya
- Tahun buku tanggal jatuh tempo sudah dibuat

**Error umum**

- 404: Template tidak ditemukan
- 400 JOURNAL_UNBALANCED / LINE_AMOUNT_PRECISION / LINE_AMOUNT_INVALID / LINE_BOTH_SIDES / LINES_TOO_FEW: baris template melanggar aturan baris jurnal; perbaiki template (rec_update)
- 400 PARTY_NOT_ALLOWED: template membawa pihak; kosongkan pihak di semua baris
- 400 ACCOUNT_CONTROL / ACCOUNT_INACTIVE / ACCOUNT_GROUP / ACCOUNT_NOT_FOUND: akun template tidak boleh diposting (akun kontrol/pajak, akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan, nonaktif, grup, atau terhapus)
- 400 RECURRING_TYPE_MISMATCH: data template tidak sesuai tipenya
- 400 RECURRING_TYPE_UNSUPPORTED: tipe selain journal belum bisa dieksekusi
- 400 FISCAL_YEAR_MISSING / PERIOD_LOCKED: belum ada tahun buku untuk tanggal jatuh tempo, atau hari pertama periode terbuka belum tiba
- 400 RECURRING_NOT_DUE: belum jatuh tempo (pesan memuat tanggalnya); tidak ada posting, jadwal dan lastError tidak berubah
- 400 RECURRING_ENDED: jatuh tempo berikutnya sesudah tanggal akhir template
- 400 RECURRING_OCCURRENCE_INVALID: occurrenceDate bukan jatuh tempo template yang sudah terlewati
- 409 RECURRING_OCCURRENCE_DOUBTFUL: ada jurnal aktif kurang dari satu periode dari occurrenceDate (pesan memuat nomornya) yang mungkin sudah mencatat periode itu, termasuk jurnal lama tanpa kunci sumber yang narasi atau akunnya sama dengan template ini (bisa jadi milik template lain); tidak ada posting. Minta pengguna memeriksa semua jurnal itu, lalu ulangi dengan confirmDoubtful=true bila memang belum tercatat
- 200 RECURRING_ALREADY_RAN: jatuh tempo itu sudah punya jurnal aktif; tidak ada posting, jadwal dan lastError tidak berubah. Batalkan jurnal itu dulu bila ingin menjalankan ulang

**Tool terkait:** [`rec_list`](#rec_list), [`rec_update`](#rec_update)

### rec_list

**Ringkasan:** Daftar semua template transaksi berulang (nama, tipe, frekuensi, jatuh tempo berikutnya nextRunDate, tanggal jangkar dayOfMonth, tanggal akhir endDate, status aktif, overdueCount, lastError). Template sudah jatuh tempo bila tanggal nextRunDate (WIB) hari ini atau sebelumnya; jurnalnya nanti bertanggal nextRunDate itu, atau hari pertama periode terbuka bila periodenya dikunci atau ditutup. overdueCount = jumlah jatuh tempo s.d. hari ini yang belum dilewati jadwal (template journal aktif). cancelledDueDays = jatuh tempo lampau yang jurnalnya dibatalkan dan belum diposting lagi (bisa diposting ulang lewat rec_execute dengan occurrenceDate, bila pengguna memintanya). lastError RECURRING_BACKLOG (jatuh tempo menunggu melebihi batas otomatis 7 harian / 4 mingguan / 3 bulanan ke atas) hanya bisa dikonfirmasi Keuangan lewat tombol Susulkan di halaman Transaksi Berulang.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `recurring` / `view`)
- **Handler:** `GET /api/recurring` (src/routes/recurring.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "rec_list",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: template[] (+ nama pembuat, overdueCount, cancelledDueDays) } urut terbaru.>"
}
```

**Isi hasil:** { data: template[] (+ nama pembuat, overdueCount, cancelledDueDays) } urut terbaru.

**Tool terkait:** [`rec_create`](#rec_create), [`rec_execute`](#rec_execute)

### rec_update

**Ringkasan:** Mengubah template transaksi berulang (nama, tipe, frekuensi, tanggal berikutnya, tanggal akhir, data template) atau mengaktifkan/menonaktifkannya lewat isActive. Semua field opsional (parsial). Mengaktifkan lagi template yang nextRunDate-nya sudah lewat wajib menyertakan nextRunDate baru; periode selama nonaktif tidak disusulkan. Memindahkan nextRunDate mengosongkan lastError.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `recurring` / `edit`)
- **Handler:** `PUT /api/recurring/:id` (src/routes/recurring.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID template (UUID). |
| `name` | body | `string` | tidak | Nama. |
| `templateType` | body | enum: `journal`, `sales_invoice`, `purchase_invoice` | tidak |  |
| `frequency` | body | enum: `daily`, `weekly`, `monthly`, `quarterly`, `yearly` | tidak |  |
| `dayOfMonth` | body | `number` | tidak | Tanggal jatuh tempo dalam bulan (1-31) untuk monthly/quarterly. Mengubah nextRunDate saja tidak mengubahnya: kirim juga bila tanggal bulanannya berubah; dikosongkan = ambil dari nextRunDate. yearly selalu mengikuti nextRunDate. |
| `nextRunDate` | body | `date` | tidak | Jatuh tempo berikutnya (YYYY-MM-DD, WIB), tidak boleh sudah lewat. Wajib bila isActive true untuk template yang jatuh temponya sudah lewat. |
| `endDate` | body | `date` | tidak | Tanggal akhir (YYYY-MM-DD, WIB): jatuh tempo terakhir jatuh pada atau sebelum tanggal ini, sesudahnya template nonaktif otomatis. Dikosongkan = tanpa akhir. |
| `templateData` | body | `object` | tidak | Data template. Untuk journal: { narration, items: [{ accountId, debit, credit, description? }] } (minimal 2 baris, seimbang persis, angka 2 desimal; tanpa partyId; akun kontrol/pajak ditolak). Divalidasi saat disimpan. |
| `templateData.narration` | body | `string` | ya |  |
| `templateData.items` | body | `array<object>` | ya |  |
| `templateData.items[].accountId` | body | `uuid` | ya |  |
| `templateData.items[].debit` | body | `number` | ya |  |
| `templateData.items[].credit` | body | `number` | ya |  |
| `templateData.items[].description` | body | `string` | tidak |  |
| `isActive` | body | `boolean` | tidak | false = nonaktifkan template; true = aktifkan lagi (lihat nextRunDate). |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["dayOfMonth"]`): `dayOfMonth`, `endDate`

**Contoh pemanggilan**

```json
{
  "tool": "rec_update",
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
  "confirm": "Ubah template transaksi berulang <id>"
}
```

**Isi hasil:** Template setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok langsung; mengubah apa yang akan dibukukan pada eksekusi berikutnya. Selalu menunggu persetujuan (tidak draft-capable).

**Teks konfirmasi:** Ubah template transaksi berulang {id}

**Error umum**

- 400: validasi skema (tipe/frekuensi/bentuk data tidak cocok)
- 400 JOURNAL_UNBALANCED / LINES_TOO_FEW / LINE_*: baris jurnal template tidak valid
- 400 ACCOUNT_CONTROL / ACCOUNT_*: akun kontrol/pajak/grup/nonaktif ditolak, begitu juga akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan (penyusutan lewat modul Aset Tetap)
- 400 PARTY_NOT_ALLOWED: template tidak boleh membawa pihak
- 400 RECURRING_DATE_PAST: tanggal berikutnya sudah lewat, atau template diaktifkan lagi tanpa tanggal baru
- 400 RECURRING_END_BEFORE_NEXT: tanggal akhir sebelum jatuh tempo berikutnya
- 400 RECURRING_DATE_BEFORE_LAST_RUN: tanggal berikutnya belum melewati jatuh tempo terakhir yang sudah punya jurnal aktif
- 404: template tidak ditemukan (rec_update)

**Tool terkait:** [`rec_list`](#rec_list), [`rec_delete`](#rec_delete)

### recon_add_items

**Ringkasan:** Menambahkan baris mutasi rekening koran (baris rekening koran) ke sesi rekonsiliasi Draft.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `POST /api/reconciliation/:id/items` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (harus Draft). |
| `items` | body | `array<object>` | ya | Daftar { statementAmount (Rp, + masuk / - keluar), statementDesc, statementDate }, minimal satu. |
| `items[].statementAmount` | body | `number` | ya |  |
| `items[].statementDesc` | body | `string` | tidak |  |
| `items[].statementDate` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "recon_add_items",
  "args": {
    "id": "<id>",
    "items": [
      {
        "statementAmount": 1
      }
    ]
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Baris rekening koran yang ditambahkan / sesi terbaru.>"
}
```

**Isi hasil:** Baris rekening koran yang ditambahkan / sesi terbaru.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya menambah baris rekening koran pada sesi Draft).

**Teks konfirmasi:** Tambah {items} baris rekening koran ke rekonsiliasi {id}

**Error umum**

- 400: Rekonsiliasi sudah selesai
- 400: Rekonsiliasi tidak ditemukan
- 400 RECON_STATEMENT_DATE_INVALID: tanggal baris rekening koran tidak valid (YYYY-MM-DD)

**Tool terkait:** [`recon_match`](#recon_match), [`recon_get`](#recon_get)

### recon_complete

**Ringkasan:** Menyelesaikan (mengunci) sesi rekonsiliasi: status menjadi Completed dan tidak bisa diubah lagi (tidak ada endpoint membuka kembali). Wajib memiliki minimal satu baris rekening koran dan selisih tepat 0,00 (lihat recon_get difference); saldo buku per tanggal koran dibekukan saat itu.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `POST /api/reconciliation/:id/complete` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |

**Contoh pemanggilan**

```json
{
  "tool": "recon_complete",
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
  "confirm": "Selesaikan rekonsiliasi bank <id>. Sesudah itu tidak bisa diubah"
}
```

**Isi hasil:** Sesi dengan status Completed.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Mengunci sesi (Completed) secara permanen; tidak bisa lagi ditambah/dicocokkan/dihapus.

**Teks konfirmasi:** Selesaikan rekonsiliasi bank {id}. Sesudah itu tidak bisa diubah

**Error umum**

- 400: Rekonsiliasi sudah selesai
- 400: Tidak ada baris rekening koran
- 400 RECON_NOT_BALANCED: selisih = saldo koran − (saldo buku per tanggal koran + item koran belum cocok, termasuk yang terbawa dari sesi sebelumnya − entri buku belum cocok) belum 0,00

**Tool terkait:** [`recon_get`](#recon_get), [`recon_delete`](#recon_delete)

### recon_create

**Ringkasan:** Membuat sesi rekonsiliasi bank (Draft) untuk satu akun kas/bank pada tanggal rekening koran tertentu. Saldo buku = saldo buku besar akun per akhir tanggal rekening koran (WIB), bukan saldo hari ini; selama Draft dihitung ulang tiap dibuka.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `POST /api/reconciliation` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `accountId` | body | `string` | ya | ID akun kas/bank (harus dipetakan Kas & Bank / CASH di Akun Sistem, per id). |
| `statementDate` | body | `date` | ya | Tanggal rekening koran (YYYY-MM-DD). |
| `statementBalance` | body | `number` | ya | Saldo akhir menurut rekening koran (Rp). |
| `notes` | body | `string` | tidak | Catatan (opsional). |

**Contoh pemanggilan**

```json
{
  "tool": "recon_create",
  "args": {
    "accountId": "<id>",
    "statementDate": "2026-01-31",
    "statementBalance": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Sesi rekonsiliasi Draft (id, saldo buku, saldo rekening koran). HTTP 201.>"
}
```

**Isi hasil:** Sesi rekonsiliasi Draft (id, saldo buku, saldo rekening koran). HTTP 201.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (sesi Draft; hanya mencatat saldo buku dan saldo rekening koran).

**Teks konfirmasi:** Buat rekonsiliasi bank {accountId}[ per {statementDate}][, saldo rekening koran Rp {statementBalance}]

**Error umum**

- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem
- 400 RECON_STATEMENT_DATE_INVALID: tanggal rekening koran tidak valid
- 400: Akun tidak ditemukan

**Tool terkait:** [`recon_add_items`](#recon_add_items), [`recon_list`](#recon_list)

### recon_delete

**Ringkasan:** Menghapus sesi rekonsiliasi berstatus Draft (beserta item statement-nya). Sesi Completed tidak bisa dihapus.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `DELETE /api/reconciliation/:id` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |

**Contoh pemanggilan**

```json
{
  "tool": "recon_delete",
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
  "data": "<{ message } konfirmasi penghapusan.>"
}
```

**Isi hasil:** { message } konfirmasi penghapusan.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya menghapus data sesi Draft).

**Teks konfirmasi:** Hapus permanen draft rekonsiliasi bank {id}

**Error umum**

- 400: Hanya rekonsiliasi berstatus Draft yang dapat dihapus

**Tool terkait:** [`recon_list`](#recon_list)

### recon_get

**Ringkasan:** Detail satu sesi rekonsiliasi bank per tanggal rekening koran: akun, saldo buku per akhir tanggal koran (Draft dihitung ulang dari buku besar; Completed angka tersimpan), saldo rekening koran, baris rekening koran beserta status pencocokan, dan entri buku besar akun bertanggal s.d. tanggal koran yang belum dicocokkan di rekonsiliasi akun itu bertanggal koran s.d. tanggal ini (berhalaman; cocok di rekonsiliasi sesudahnya = masih beredar di sini). Untuk Draft juga selisih = saldo koran − (saldo buku + item koran belum cocok sesi ini + item koran belum cocok sesi sebelumnya yang terbawa − entri buku belum cocok); Selesai hanya bila selisih 0,00. Item yang dicocokkan ke entri yang sudah dibatalkan dihitung belum cocok dan ditandai matchedEntryCancelled. Rekonsiliasi pertama akun yang sudah punya riwayat: tambah satu item saldo awal koran (tidak dicocokkan), terbawa otomatis ke bulan berikutnya. Nominal: + uang masuk, − uang keluar (debit − kredit).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `view`)
- **Handler:** `GET /api/reconciliation/:id` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (UUID). |
| `cursor` | query | `string` | tidak | unmatchedNextCursor dari halaman sebelumnya (entri buku belum cocok berikutnya). |
| `limit` | query | `number` | tidak | Entri buku belum cocok per halaman (bawaan 200, maksimum 1000). |

**Contoh pemanggilan**

```json
{
  "tool": "recon_get",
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
  "data": "<Sesi + account, statementDay, bookBalance, items (statementAmount, isMatched, ledgerEntryI>"
}
```

**Isi hasil:** Sesi + account, statementDay, bookBalance, items (statementAmount, isMatched, ledgerEntryId, matchedEntryCancelled), outstandingBook { count, total } (semua entri buku belum cocok s.d. tanggal koran), unmatchedStatement { count, total } (item koran sesi ini belum cocok), carriedStatement { count, total } (item koran belum cocok dari sesi akun yang sama bertanggal koran s.d. tanggal ini), difference (keempatnya null untuk Completed), unmatchedLedgerEntries (satu halaman, urut tanggal) + unmatchedTruncated + unmatchedNextCursor.

**Error umum**

- 404: Rekonsiliasi tidak ditemukan

**Tool terkait:** [`recon_add_items`](#recon_add_items), [`recon_match`](#recon_match), [`recon_complete`](#recon_complete)

### recon_item_delete

**Ringkasan:** Menghapus satu baris rekening koran yang belum dicocokkan dari sesi Draft (mis. terketik dua kali). Sesi dan item lain tetap.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `DELETE /api/reconciliation/:id/items/:itemId` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |
| `itemId` | path | `string` | ya | ID baris rekening koran (items[].id di recon_get, atau itemId di recon_suggest). |

**Contoh pemanggilan**

```json
{
  "tool": "recon_item_delete",
  "args": {
    "id": "<id>",
    "itemId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Baris rekening koran yang dihapus + message.>"
}
```

**Isi hasil:** Baris rekening koran yang dihapus + message.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya menghapus satu baris rekening koran pada sesi Draft).

**Teks konfirmasi:** Hapus permanen satu baris rekening koran dari rekonsiliasi {id}

**Error umum**

- 400: Rekonsiliasi sudah selesai
- 404 RECON_ITEM_NOT_FOUND: item tidak ada di sesi ini
- 409 RECON_ITEM_MATCHED: item sudah dicocokkan (juga ke entri yang sudah dibatalkan); lepas dulu lewat recon_unmatch

**Tool terkait:** [`recon_item_update`](#recon_item_update), [`recon_unmatch`](#recon_unmatch)

### recon_item_update

**Ringkasan:** Memperbaiki satu baris rekening koran (nominal, keterangan, atau tanggal yang salah ketik) pada sesi Draft selama item itu belum dicocokkan. Kirim hanya kolom yang diubah.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `PATCH /api/reconciliation/:id/items/:itemId` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |
| `itemId` | path | `string` | ya | ID baris rekening koran (items[].id di recon_get, atau itemId di recon_suggest). |
| `statementAmount` | body | `number` | tidak | Nominal yang benar (Rp, + masuk / - keluar). |
| `statementDesc` | body | `string` | tidak | Keterangan yang benar. |
| `statementDate` | body | `string` | tidak | Tanggal mutasi yang benar (YYYY-MM-DD). |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["statementDesc"]`): `statementDesc`, `statementDate`

**Contoh pemanggilan**

```json
{
  "tool": "recon_item_update",
  "args": {
    "id": "<id>",
    "itemId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Baris rekening koran sesudah diubah + previous { statementAmount, statementDesc, statement>"
}
```

**Isi hasil:** Baris rekening koran sesudah diubah + previous { statementAmount, statementDesc, statementDate } (nilai lama).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya mengubah baris rekening koran pada sesi Draft).

**Teks konfirmasi:** Ubah satu baris rekening koran di rekonsiliasi {id}

**Error umum**

- 400: tidak ada kolom yang diubah
- 400: Rekonsiliasi sudah selesai
- 404 RECON_ITEM_NOT_FOUND: item tidak ada di sesi ini
- 409 RECON_ITEM_MATCHED: item sudah dicocokkan (juga ke entri yang sudah dibatalkan); lepas dulu lewat recon_unmatch
- 400 RECON_STATEMENT_DATE_INVALID: tanggal item tidak valid (YYYY-MM-DD)

**Tool terkait:** [`recon_item_delete`](#recon_item_delete), [`recon_suggest`](#recon_suggest), [`recon_get`](#recon_get)

### recon_list

**Ringkasan:** Daftar sesi rekonsiliasi bank dengan paging. Filter akun kas/bank, status (Draft/Completed), rentang tanggal rekening koran, dan pencarian; tiap baris memuat jumlah baris rekening koran yang sudah dicocokkan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `view`)
- **Handler:** `GET /api/reconciliation` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 50, maksimum 200). |
| `accountId` | query | `string` | tidak | ID akun kas/bank. |
| `status` | query | enum: `Draft`, `Completed` | tidak | Status sesi. |
| `startDate` | query | `date` | tidak | Tanggal rekening koran dari. |
| `endDate` | query | `date` | tidak | Tanggal rekening koran sampai. |
| `search` | query | `string` | tidak | Cari nama/nomor akun atau catatan. |
| `sort` | query | `string` | tidak | statementDate, account, bookBalance, statementBalance, createdAt; awalan - = menurun (bawaan -statementDate). bookBalance mengurutkan menurut angka yang tampil (Draft: per tanggal koran). |

**Contoh pemanggilan**

```json
{
  "tool": "recon_list",
  "args": {
    "page": 1,
    "limit": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: sesi rekonsiliasi (akun, saldo buku, saldo statement, status, statementDay, hitung>"
}
```

**Isi hasil:** { data: sesi rekonsiliasi (akun, saldo buku, saldo statement, status, statementDay, hitungan item cocok), total, page, limit }. Saldo buku sesi Draft = saldo buku besar akun per akhir tanggal rekening koran (WIB), dihitung ulang tiap dibaca; sesi Completed = angka tersimpan saat diselesaikan. account.balance = saldo buku besar akun hari ini.

**Tool terkait:** [`recon_get`](#recon_get), [`recon_create`](#recon_create)

### recon_match

**Ringkasan:** Mencocokkan satu baris rekening koran dengan satu entri buku besar (ledger entry) akun yang sama pada sesi Draft. Wajib nominal sama persis: statementAmount = debit − kredit entri (+ masuk, − keluar); entri bertanggal s.d. tanggal rekening koran; satu entri hanya boleh cocok di satu rekonsiliasi.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `PATCH /api/reconciliation/:id/match` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |
| `itemId` | body | `string` | ya | ID baris rekening koran. |
| `ledgerEntryId` | body | `string` | ya | ID entri buku besar milik akun yang sama. |

**Contoh pemanggilan**

```json
{
  "tool": "recon_match",
  "args": {
    "id": "<id>",
    "itemId": "<id>",
    "ledgerEntryId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Baris rekening koran yang sudah cocok.>"
}
```

**Isi hasil:** Baris rekening koran yang sudah cocok.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya menandai item cocok dengan ledger entry).

**Teks konfirmasi:** Cocokkan satu baris rekening koran dengan buku besar[ di rekonsiliasi {id}]

**Error umum**

- 400: Item sudah dicocokkan
- 400: Ledger entry tidak ditemukan atau bukan milik akun ini
- 400: Rekonsiliasi sudah selesai
- 400 RECON_AMOUNT_MISMATCH: nominal item koran tidak sama persis dengan debit − kredit entri buku
- 400 RECON_ENTRY_AFTER_STATEMENT: entri buku bertanggal sesudah tanggal rekening koran
- 409 RECON_ENTRY_ALREADY_MATCHED: entri buku sudah dicocokkan di rekonsiliasi lain (juga bila dua pencocokan bersamaan)

**Tool terkait:** [`recon_unmatch`](#recon_unmatch), [`recon_complete`](#recon_complete)

### recon_suggest

**Ringkasan:** Saran entri buku untuk tiap baris rekening koran sesi Draft yang belum dicocokkan: paling banyak 3 calon per item, nominal sama persis, bertanggal s.d. tanggal rekening koran, dan belum cocok di rekonsiliasi mana pun; urut jarak hari lalu kemiripan uraian. keyakinan `tinggi` hanya bila satu-satunya calon di kedua arah (item itu hanya punya satu entri, dan tidak ada item koran lain di akun itu yang masih terbuka dengan nominal sama). Tidak mengubah apa pun: cocokkan lewat recon_match. Setoran gabungan (satu item untuk beberapa entri) tidak disarankan. Hasil `tidak_ada_pasangan` belum tentu belum dibukukan: entrinya bisa bertanggal sesudah tanggal koran atau sudah cocok di sesi lain, jadi cek rpt_ledger_detail sebelum membukukan. Item yang entrinya sudah dibatalkan ikut dilaporkan (hasil `entri_dibatalkan`, tanpa calon): recon_unmatch dulu, lalu panggil lagi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `view`)
- **Handler:** `GET /api/reconciliation/:id/suggestions` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |
| `cursor` | query | `string` | tidak | nextCursor dari halaman sebelumnya. |
| `limit` | query | `number` | tidak | Baris rekening koran per halaman (bawaan 30, maksimum 500). Bila jawabannya terpotong, ulangi halaman yang sama dengan limit lebih kecil. |

**Contoh pemanggilan**

```json
{
  "tool": "recon_suggest",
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
  "data": "<{ reconciliationId, statementDay, summary { unmatched, tinggi, tanpaPasangan, entriDibatal>"
}
```

**Isi hasil:** { reconciliationId, statementDay, summary { unmatched, tinggi, tanpaPasangan, entriDibatalkan } (seluruh item belum cocok, sama dengan hitungan recon_get), items [{ itemId, statementAmount, statementDesc, statementDate, hasil (ada_calon | tidak_ada_pasangan | entri_dibatalkan), candidateCount (semua entri bernominal sama yang bisa dicocokkan di sesi ini), candidates [{ ledgerEntryId, date, amount, description, referenceNumber, daysApart (null bila item tanpa tanggal), similarity 0-1, keyakinan (tinggi | rendah) }] }], truncated, nextCursor }.

**Error umum**

- 400: Rekonsiliasi sudah selesai
- 404: Rekonsiliasi tidak ditemukan

**Tool terkait:** [`recon_match`](#recon_match), [`recon_unmatch`](#recon_unmatch), [`recon_item_update`](#recon_item_update)

### recon_unmatch

**Ringkasan:** Membatalkan pencocokan satu baris rekening koran pada sesi rekonsiliasi Draft.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `reconciliation` / `edit`)
- **Handler:** `PATCH /api/reconciliation/:id/unmatch` (src/routes/reconciliation.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID sesi rekonsiliasi (Draft). |
| `itemId` | body | `string` | ya | ID baris rekening koran. |

**Contoh pemanggilan**

```json
{
  "tool": "recon_unmatch",
  "args": {
    "id": "<id>",
    "itemId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Baris rekening koran dengan isMatched=false.>"
}
```

**Isi hasil:** Baris rekening koran dengan isMatched=false.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya melepas tanda cocok).

**Teks konfirmasi:** Lepas pencocokan satu baris rekening koran di rekonsiliasi {id}

**Error umum**

- 400: Item tidak ditemukan
- 400: Rekonsiliasi sudah selesai

**Tool terkait:** [`recon_match`](#recon_match)

