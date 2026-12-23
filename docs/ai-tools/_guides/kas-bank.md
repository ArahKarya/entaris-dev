Toolset **kas-bank** memungkinkan AIRA membaca dan mengoperasikan arus kas Entaris: transaksi pembayaran (terima/bayar/uang muka/refund), buku Transaksi Kas & Bank, uang jaminan proyek, rekonsiliasi bank, dan template transaksi berulang. Buku kas dari foto/nota ditangani lewat **Draft Buku Kas** (`kas_*`): engine mengusulkan baris, manusia meninjau dan memposting. Tool baca aman otomatis; tool yang memposting jurnal (`pay_record`, `pg_create`, `pg_settle`, `rec_execute`) dan semua pembatalan bertingkat kritis, sehingga membutuhkan persetujuan eksplisit.

### Alur bisnis

**Pembayaran (`Payment`)**
- Satu endpoint `pay_record` menangani enam jenis `paymentType`:
  - `Receive` - terima pembayaran dari pelanggan (melunasi Sales Invoice).
  - `Pay` - bayar ke pemasok (melunasi Purchase Invoice).
  - `VendorDeposit` - uang muka ke pemasok.
  - `CustomerDeposit` - uang muka dari pelanggan (boleh ditautkan ke Sales Order lewat `salesOrderId`).
  - `VendorRefund` - pemasok mengembalikan uang ke kita.
  - `CustomerRefund` - kita mengembalikan uang ke pelanggan.
- `Receive`/`Pay` dialokasikan otomatis ke invoice **terlama** yang masih terbuka, kecuali `allocations` diisi manual. Pembayaran boleh multi-akun lewat `splits` (mis. 270 jt ke BCA + 7,5 jt ke Kas Kecil + 2,5 jt beban komisi); total split harus sama dengan `amount`.
- Sisa yang tidak teralokasi mengurangi saldo awal pihak di sisi pembayaran. Sisa sesudah itu (> Rp 0,01) ditolak `PAYMENT_OVERPAYMENT`, kecuali pengguna memilih menjadikannya uang muka (`overpayment: "deposit"`): sisa itu menjadi Uang Muka Customer (Receive) atau Uang Muka Supplier (Pay) bernomor PAY kedua, tercatat di jurnal pembayaran yang sama, bisa dipakai di Invoice (`cdep_apply`/`vdep_apply`) atau di-refund. Uang muka itu tidak bisa dibatalkan dari menu Uang Muka (`DEPOSIT_FROM_PAYMENT`); `pay_cancel` atas pembayaran asalnya melepasnya, dan ditolak selama uang muka itu sudah dipakai atau di-refund. Jangan mengirim `deposit` tanpa pilihan pengguna.
- Untuk melihat Invoice yang bisa dilunasi, pakai `party_open_invoices` (`side=sales` untuk Customer, `side=purchase` untuk Supplier): semua Invoice terbuka tanpa batas halaman, urut tertua dulu. `si_list`/`pi_list` memuat paling banyak satu halaman, jadi Customer dengan banyak Invoice bisa terpotong.
- Potongan pembayaran (split ke akun bukan kas, mis. beban komisi) dibagi ke tiap Invoice menurut porsi pembayaran yang melunasi Invoice itu: pembayaran 100 jt dengan komisi 1 jt yang melunasi 60 jt dan 40 jt mencatat potongan 600 rb dan 400 rb. Akun kas = akun berperan Kas & Bank (`CASH`) di Akun Sistem.
- Pembayaran selalu langsung `Submitted` (tidak ada draf). Nomor `PAY-...`.
- Daftar: `pay_list` (semua, paging sederhana), `pay_ledger` (Transaksi Kas & Bank gabungan: pembayaran + baris jurnal pada akun kas/bank (dipetakan CASH, per id) yang bukan hasil pembayaran, dengan filter tipe/arah/akun/tanggal), `pay_ledger_summary` (KPI uang masuk/keluar/netto), `pay_cash_journals` (100 baris jurnal kas terbaru yang bukan pembayaran).
- Jenis `VendorDepositRefund` (Supplier mengembalikan uang muka) dan `CustomerDepositRefund` (uang muka Customer dikembalikan) hanya muncul di `pay_ledger`/`pay_list` (baca saja): dibuat dan dibatalkan dari modul Uang Muka Supplier/Customer, **tidak** bisa dicatat lewat `pay_record` dan `pay_cancel` menolaknya (`DEPOSIT_REFUND_USE_DEPOSIT_MODULE`).
- Arah uang: `Receive`, `CustomerDeposit`, `VendorRefund`, `VendorDepositRefund` = masuk; lainnya (termasuk `CustomerDepositRefund`) keluar. Pembayaran yang akunnya bukan akun kas/bank (uang muka dari retur atau dari kelebihan bayar, di akun Uang Muka) tidak muncul di `pay_ledger` dan tidak dihitung di `pay_ledger_summary`: penerimaan 10 jt dengan sisa 2 jt dijadikan uang muka tetap uang masuk 10 jt. Baris jurnal: debit di akun kas = masuk, kredit = keluar; jenis `Transfer` (pindah buku) bila entri sama punya baris kas di sisi lawan.

**Uang Jaminan Proyek**
- Setoran jaminan (jenis `Penawaran`, `Pelaksanaan`, `Pemeliharaan`, `Lainnya`) ke pemberi proyek. Status: `Disetor` -> `Selesai` (sisa habis) atau `Dibatalkan`.
- Penyelesaian (`pg_settle`) boleh **parsial dan berulang**: bagian dikembalikan (kas masuk) dan/atau hangus (beban/penalti). Tanggalnya tidak boleh sebelum tanggal setor atau settlement aktif terakhir. Jaminan `Selesai` hanya bila sisa tepat 0; sisa paling banyak Rp 1 bisa dibulatkan dengan `roundRemainder: true` (masuk akun Pembulatan, tersimpan di `forfeitAmount` settlement), juga menyusul dengan kedua jumlah 0. Selalu isi `returnAmount`, `forfeitAmount` (0 bila tidak ada) dan `roundRemainder` (true/false) supaya kalimat persetujuan lengkap. Tawarkan pembulatan, jangan mengirim `true` tanpa persetujuan. Pembatalan setoran hanya bila belum ada settlement aktif; pembatalan settlement membuka kembali jaminan `Selesai` menjadi `Disetor` bila sisa > 0.
- **Jaminan lama** (disetor sebelum tanggal cut-over, sudah termasuk saldo awal akun 1.8): `pg_create` dengan `registerOnly: true` dan `accountId: ""`, butuh hak `journal.control`. Tidak ada jurnal dan tidak ada kas keluar; ditolak bila tidak ada satu akun jaminan yang saldo belum terdaftarnya cukup, atau bila akun itu juga dipakai peran Akun Sistem lain. Jurnal manual yang ditulis di akun bekas peran sesudah perannya pindah juga tidak dihitung; pesan penolakannya menyebut jurnal pemindahan yang diperlukan. Jaminan ini dihitung sejak `openingAsOf` dan bisa di-settle seperti biasa mulai tanggal itu. Untuk setoran baru selalu kirim `registerOnly: false`.
- Posisi per tanggal: `pg_list` / `pg_summary` dengan `asOf`. `pg_summary` memuat sisa per akun pemegang saldo; `comparedToGl: false` berarti jaminan lama itu belum dihitung di buku besar pada hari itu. Bila peran akun Uang Jaminan dipindah di Akun Sistem, saldo ikut akun barunya dan settlement mengkredit akun yang memegang saldo.
- `pg_list` punya mode tanpa `page` (semua + ringkasan) dan dengan `page` (paging, filter `due=overdue|dueSoon`, `dueState` per baris). Nomor `UJ-...`.

**Rekonsiliasi Bank**
- Sesi `Draft` untuk satu akun kas/bank pada tanggal statement: `recon_create` -> `recon_add_items` (mutasi rekening koran) -> `recon_match` / `recon_unmatch` (cocokkan item dengan ledger entry akun yang sama) -> `recon_complete` (kunci, `Completed`).
- Sesi Draft boleh dihapus (`recon_delete`). **Tidak ada** endpoint membuka kembali sesi `Completed`. Rekonsiliasi tidak memposting GL: hanya penanda pencocokan.
- Semua angka per **tanggal rekening koran** (akhir hari WIB): saldo buku = buku besar akun s.d. tanggal itu (Draft dihitung ulang tiap dibuka; `Completed` tetap angka saat diselesaikan). Nominal item koran: + masuk, − keluar, sama dengan debit − kredit entri.
- `recon_match` wajib nominal **sama persis** (`RECON_AMOUNT_MISMATCH`), entri bertanggal s.d. tanggal koran (`RECON_ENTRY_AFTER_STATEMENT`), dan satu entri hanya cocok di satu rekonsiliasi (`RECON_ENTRY_ALREADY_MATCHED`, 409).
- `recon_get`: entri buku belum cocok (s.d. tanggal koran, belum cocok di rekonsiliasi akun itu bertanggal koran s.d. tanggal ini; yang baru cocok di bulan sesudahnya tetap beredar di sini) berhalaman (`limit` default 200, `cursor` = `unmatchedNextCursor`); `difference` = saldo koran − (saldo buku + item koran belum cocok + `carriedStatement` − entri buku belum cocok). `carriedStatement` = item koran belum cocok dari sesi sebelumnya (setoran gabungan, biaya/bunga yang dibukukan belakangan, saldo awal), terbawa sampai sisi buku menutupnya. Item yang entrinya sudah dibatalkan dihitung belum cocok (`matchedEntryCancelled`); lepas lalu cocokkan ke entri penggantinya. `recon_complete` hanya bila `difference` = 0,00 (`RECON_NOT_BALANCED`).
- Rekonsiliasi pertama akun yang sudah punya riwayat: tambahkan satu item **saldo awal** = saldo bank pada awal periode pertama, tanpa dicocokkan; item itu terbawa ke bulan berikutnya, tidak perlu diketik ulang.

**Transaksi Berulang**
- Template (`rec_create`) dengan frekuensi `daily/weekly/monthly/quarterly/yearly`. Hanya tipe **`journal`** yang bisa dieksekusi; tipe `sales_invoice`/`purchase_invoice` tersimpan tetapi eksekusi mengembalikan `success=false`.
- Eksekusi otomatis dilakukan scheduler harian 02:00. `rec_execute` menjalankan **satu** template sekarang (bertanggal hari ini). Endpoint massal `POST /api/recurring/run-due` sengaja **tidak** menjadi tool (lihat DENYLIST).
- `rec_create`, `rec_update` dan `rec_delete` tidak draft-capable: selalu masuk antrean persetujuan.
- `rec_delete` hanyalah soft delete (`isActive=false`); aktifkan lagi lewat `rec_update`.

### Buku kas dari nota (Draft Buku Kas)

Alur untuk engine AIRA bila pengguna mengirim **foto/scan nota atau halaman buku kas** dan meminta pencatatan. Engine hanya *mengusulkan*; Entaris menyimpan draft, memvalidasi, menentukan arah DR/CR, meminta tinjauan manusia, lalu memposting. **Engine tidak pernah memposting sendiri** (`kas_draft_posting` selalu masuk antrian persetujuan untuk aktor level Standar).

1. **`kas_daftar_akun`** - panggil dulu. Hasilnya: katalog akun lawan (`id`, `code`, `name`, `type`, `isCash`, `role`), akun kas/bank untuk dipilih (`cashAccounts`), tabel aturan jenis transaksi, batas baris dan **pola terpelajari** (keterangan -> akun hasil koreksi manusia sebelumnya; pakai sebagai petunjuk).
2. **Baca foto, ekstrak baris, klasifikasikan.** Satu baris = `{date?, description, masuk | keluar}` (atau `amount` + `direction`). `masuk` = kas masuk (kolom debit buku kas), `keluar` = kas keluar (kolom kredit). Salin keterangan apa adanya, jangan merangkum. Untuk tiap baris usulkan `txnType` (`pengeluaran`, `pemasukan`, `uang_muka`, `terima_kasbon`, `lainnya`), `accountCode` **hanya dari daftar `kas_daftar_akun`**, `confidence` 0..1 yang **jujur** (di bawah 0,7 baris otomatis ditandai "perlu ditinjau") dan `reason` singkat. Bila ragu pakai `lainnya` atau kosongkan `accountCode`; jangan mengarang kode akun. Catat juga saldo awal/akhir di halaman bila tertulis (`openingBalance`, `closingBalance`) agar server dapat memeriksa selisihnya.
   **Baris kasbon (`uang_muka` / `terima_kasbon`) wajib punya karyawan:** panggil **`kas_daftar_karyawan`** (`search` = nama di keterangan, `asOf` = tanggal baris) dan isi `employeeId`. Satu nama yang jelas cocok: pakai. Beberapa nama mirip atau tidak ada: tanyakan pengguna, jangan menebak; barisnya boleh dikirim tanpa karyawan, tersimpan dengan alasan `karyawan belum dipilih` dan `suggestedEmployee` sebagai usulan, tetapi tidak bisa diposting. Karyawan tanpa akun dibuatkan pengguna nonaktif oleh Admin.
3. **`kas_buat_draft_dari_baris`** - satu panggilan untuk seluruh halaman (maksimal **300 baris**; pecah bila lebih). Tanggal halaman `entryDate` dipakai bila baris tak bertanggal. `cashAccountId` = salah satu `cashAccounts`. Sertakan `sourceNote` (mis. "halaman 3, tulisan tangan"). Server mencatat `createdVia=mcp`, aktor, dan `sourceRef` (diambil dari `ref` pada actor assertion bila tidak diisi). Hasil: nomor `DKB-YYYYMM-NNNN`, total masuk/keluar, jumlah baris perlu ditinjau, cek saldo, dan `reviewPath`. **Belum ada jurnal.**
4. **Beritahu pengguna** untuk meninjau dan memposting di Entaris: **Kas & Bank -> Draft Buku Kas** (`/cash-book-drafts/<id>`). Sebutkan nomor draft, jumlah baris yang ragu, serta peringatan saldo/duplikat bila ada. Koreksi lewat chat boleh dengan `kas_draft_ubah_baris` / `kas_draft_tambah_baris` / `kas_draft_buang`; posting oleh pengguna di layar peninjauan, atau lewat `kas_draft_posting` (menunggu persetujuan manusia di Persetujuan).

Yang dilakukan server (deterministik, bukan LLM):

- **Arah ditentukan kolom masuk/keluar**, bukan `txnType`. Jenis yang bertentangan (mis. `pemasukan` pada kas keluar) dikoreksi ke jenis polos arah itu, keyakinan dibatasi 0,5, akun usulan engine dibuang (diganti pola terpelajari atau akun default) dan baris ditandai perlu ditinjau dengan alasannya.
- `uang_muka` / `terima_kasbon` selalu memakai akun sistem Uang Muka Karyawan (role `EMPLOYEE_ADVANCE`); `accountCode` dari engine diabaikan. Akunnya diambil dari Akun Sistem **saat posting**: draft yang dibuat sebelum role dipindah masuk ke akun yang baru; bila role belum dipetakan, baris gagal `ACCOUNT_MAPPING_MISSING`.
- **Karyawan kasbon** (E8-R11): `uang_muka` / `terima_kasbon` tanpa `employeeId` gagal saat posting dengan `CASH_BOOK_EMPLOYEE_REQUIRED` (dengan `partial=true` baris lain tetap diposting). `terima_kasbon` ditolak `CASH_BOOK_ADVANCE_EXCEEDED` bila melebihi sisa kasbon **Buku Kas** karyawan itu pada tanggal baris (`cashBookRemaining`), dan `CASH_BOOK_USE_SETTLEMENT` bila `paymentRequestId`-nya menunjuk pengajuan yang belum dipertanggungjawabkan: sisa uang muka dari Pengajuan Dana selalu kembali lewat pertanggungjawaban pengajuannya. Pengajuan yang dibayar tanpa pertanggungjawaban (`settlementStatus` null) ditolak dengan kode yang sama: wajibkan pertanggungjawaban di jenis pengajuannya, lalu batalkan dan ulangi pembayarannya. Karyawan yang punya pengajuan terbuka tetap boleh mengembalikan kasbon Buku Kas-nya.
- **Kasbon yang dibelanjakan** dicatat dua baris: `terima_kasbon` sebesar kasbonnya dan `pengeluaran` sebesar notanya. Kasbon 500 rb, belanja 300 rb: `terima_kasbon` masuk 500 rb + `pengeluaran` keluar 300 rb; kas bersihnya 200 rb, yaitu uang yang dikembalikan.
- **Baris kasbon lama** yang sudah diposting tanpa karyawan tidak dihitung di sisa siapa pun. Tetapkan karyawannya dengan `kas_baris_tetapkan_karyawan` (kritis, butuh `doc.cancel`) sebelum mencatat pengembaliannya.
- Baris tanpa akun / akun tak dikenal / akun grup / nonaktif / sama dengan akun kas: **tidak membatalkan draft**; baris ditandai, akunnya dikosongkan atau diganti usulan default (Beban Diluar Usaha Lainnya `OTHER_EXPENSE` untuk kas keluar, Pendapatan Diluar Usaha Lainnya `OTHER_INCOME` untuk kas masuk).
- Akun usulan engine (atau pola terpelajari) yang merupakan akun kontrol atau akun di kelompok Persediaan dibuang: baris ditandai perlu ditinjau dengan alasan "akun kontrol, pakai modul Pembayaran". Akun aset tetap (1.6.x), akumulasi penyusutan (1.7.x), uang jaminan proyek (1.8), dan hutang reimburse karyawan juga dibuang; alasannya menyebut modul yang benar.
- **Pola terpelajari** dipakai bila engine tak memberi akun atau keyakinannya rendah; akun berkeyakinan tinggi dari engine tidak pernah ditimpa diam-diam (hanya dicatat di `reason`). Satu koreksi manusia = keyakinan 0,65 (tetap perlu ditinjau); dua kali 0,75; tiga kali atau lebih 0,85.
- **Duplikat**: tanggal + nominal + arah + keterangan sama dengan baris di draft/posting lain pada akun kas yang sama (atau baris sebelumnya di draft yang sama) -> `kemungkinan duplikat` + perlu ditinjau.
- **Sudah di buku besar** (E7-R8): baris yang cocok dengan entri buku besar aktif di akun kas yang sama, pada hari bisnis yang sama, dengan nominal dan arah sama persis (kas masuk = debit kas, kas keluar = kredit kas) mendapat `duplicateRef` = nomor JV (mis. `JV-PAY-...`) atau nomor Payment, alasan `mungkin sudah tercatat di buku besar (...)`, dan perlu ditinjau. Jurnal dari Buku Kas sendiri tidak dihitung. Posting menolak baris itu `CASH_BOOK_LEDGER_DUPLICATE` sampai pengguna menegaskan bahwa itu transaksi lain (`kas_draft_konfirmasi_duplikat` dengan `duplicateRef` yang ditunjukkan ke pengguna; bila kecocokan sudah berubah ditolak `CASH_BOOK_LEDGER_REF_CHANGED` dengan nomor terkini, tanyakan lagi ke pengguna); bila transaksinya memang sudah tercatat, lewati barisnya (`skip=true`). Kecocokan dihitung ulang saat posting, dan konfirmasi hilang bila tanggal, nominal, arah, atau akun kas berubah.
- Baris tak valid (nominal <= 0, masuk dan keluar sekaligus, tanggal salah, keterangan kosong, lebih dari 300 baris) membuat **seluruh panggilan ditolak** dengan `rowErrors` berindeks baris; perbaiki dan kirim ulang.

### Aturan posting

| Transaksi | Jurnal |
|---|---|
| `Receive` | DR Kas/Bank (akun yang dipetakan Kas & Bank (CASH) di Akun Sistem, per id; per split) / CR Piutang Usaha (1.2.1); outstanding Sales Invoice turun. Dengan `overpayment: "deposit"`: CR Piutang hanya sebesar yang teralokasi + saldo awal, sisanya CR Uang Muka Pelanggan (2.1.2) ber-partyId |
| `Pay` | DR Hutang Usaha (2.1.1) / CR Kas/Bank (per split); outstanding Purchase Invoice turun. Dengan `overpayment: "deposit"`: sisanya DR Uang Muka Vendor (1.3) ber-partyId |
| `VendorDeposit` | DR Uang Muka Vendor (1.3) / CR Kas-Bank (atau CR Ekuitas Saldo Awal 3.1 bila `isOpeningBalance`) |
| `CustomerDeposit` | DR Kas-Bank / CR Uang Muka Pelanggan (2.1.2) (atau saldo awal) |
| `VendorRefund` | DR Bank / CR Hutang Usaha; **wajib** menunjuk pembayaran asal `Pay` (`refundSourcePaymentId`, tanpa itu `REFUND_SOURCE_REQUIRED`): sisa tak teralokasi pembayaran asal dikembalikan dulu tanpa membuka Invoice, lalu Invoice-nya dibuka kembali lewat baris alokasi negatif milik refund, lalu saldo awal yang diambilnya; alokasi asal tetap utuh. Lebih dari batas: `REFUND_EXCEEDS_SOURCE` |
| `CustomerRefund` | DR Piutang Usaha / CR Bank; wajib menunjuk pembayaran asal `Receive`, selebihnya sama seperti `VendorRefund` |
| Daftarkan jaminan lama (`registerOnly`) | Tidak ada jurnal; nilainya sudah ada di saldo awal akun 1.8 |
| Setor uang jaminan | DR Uang Jaminan Proyek (1.8) / CR Kas-Bank. Baris jurnal **tanpa** partyId (agar piutang pihak tidak terdistorsi) |
| Settlement jaminan | DR Kas-Bank (dikembalikan) + DR Akun Beban (hangus; default Beban Lain-lain, harus EXPENSE non-grup) + DR Pembulatan (8.8; sisa paling banyak Rp 1, hanya dengan `roundRemainder`) / CR akun Uang Jaminan yang memegang saldonya (1.8, atau akun baru sesudah peran dipindah) |
| Eksekusi template `journal` | Jurnal Umum `Submitted` sesuai baris template; saldo akun diperbarui |
| Rekonsiliasi | Tidak ada jurnal |
| Draft Buku Kas diposting (`kas_draft_posting`) | **Satu jurnal seimbang per baris** pada tanggal baris, atas nama pemosting. `pengeluaran` / `lainnya` keluar = DR akun lawan / CR kas; `pemasukan` / `lainnya` masuk = DR kas / CR akun lawan; `uang_muka` = DR Uang Muka Karyawan (1.5.6) / CR kas; `terima_kasbon` = DR kas / CR Uang Muka Karyawan. Semua baris dalam satu transaksi (atau `partial=true`: baris valid saja, sisanya `PartiallyPosted` dengan error per baris) |

Pembatalan memakai pola **soft-cancel**: jurnal berstatus `Cancelled`, ledger `isCancelled`, saldo akun dibalik (tidak membuat jurnal balikan `[BATAL]` baru, agar sinkronisasi ledger-vs-jurnal tetap sehat). Total debit selalu sama dengan total kredit.

Akun kas/bank yang valid = akun detail (non-grup) aktif yang dipetakan sebagai Kas & Bank di Akun Sistem (Kas Kecil, BRI, Mandiri, BCA, ...). Akun dicocokkan per ID, bukan awalan nomor: 1.1.10 bukan akun kas walaupun 1.1.1 akun kas. Pilih `accountId` lewat `coa_flat` `rule=payment_account`. Tool menolak akun lain dengan `PAYMENT_ACCOUNT_NOT_CASH` ("Akun yang dipilih bukan akun kas/bank").

### Persetujuan

- Modul kas-bank **tidak** melewati antrian `needsApproval`: `pay_record`, `pg_create`, `pg_settle`, dan `rec_execute` langsung memposting bagi pemanggil yang punya izin edit modulnya. Kontrol keamanannya berada di tier AIRA (kritis = wajib persetujuan) dan RBAC.
- Draft Buku Kas memakai izin modul `journal` (lihat = view, ubah/posting = edit, sama dengan jurnal manual); posting tidak lewat `needsApproval` tetapi aktor AIRA level Standar selalu lewat antrian persetujuan.
- Akun lawan Draft Buku Kas memakai aturan Buku Kas (bukan aturan jurnal manual): akun kontrol (Piutang Usaha, Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier) dan setiap akun di kelompok akun Persediaan (mis. 1.4.1, juga tanpa item) **selalu ditolak** `ACCOUNT_CONTROL`, juga bagi pemegang `journal.control`; begitu juga aset tetap dan akumulasi penyusutan (modul Aset Tetap), uang jaminan proyek (modul Uang Jaminan Proyek), dan hutang reimburse karyawan (Pengajuan Dana). Hanya akun PPN Masukan/Keluaran yang butuh capability `journal.control` (default hanya Admin). Akun kontrol yang diusulkan engine dibuang saat draft dibuat (baris `needsReview` dengan alasan "akun kontrol, pakai modul Pembayaran"); mengubah baris ke akun kontrol ditolak; saat posting baris itu gagal `ACCOUNT_CONTROL` (dengan `partial=true` baris lain tetap diposting). Untuk membayar Supplier, menerima pelunasan Customer, uang muka, atau pembelian barang, selalu arahkan ke modul Pembayaran (`pay_record`), Uang Muka, atau Pembelian.
- Pembatalan butuh capability `doc.cancel` (default hanya Admin): `pay_cancel`, `pg_cancel`, `pg_settlement_cancel`.
- Izin modul: `payment`, `reconciliation`, `recurring`, `project_guarantee` (Accountant edit; Viewer hanya `payment` dan `project_guarantee` lihat; StaffProduksi tidak punya akses default kecuali yang dikonfigurasi).

### Jebakan umum

- **Salah jenis pembayaran = jurnal terbalik.** Pastikan `Receive` (pelanggan membayar kita) vs `Pay` (kita membayar pemasok). Uang muka dan refund punya jenis sendiri.
- `pay_cancel` untuk `Receive`/`Pay` dan refund (`VendorRefund`/`CustomerRefund`). `Receive`/`Pay` yang punya refund aktif ditolak `PAYMENT_HAS_ACTIVE_REFUND`: batalkan refund-nya dulu. Batal refund ditolak `REFUND_INVOICE_RESETTLED` bila Invoice yang dibukanya sudah dilunasi lagi, atau `REFUND_OPENING_CONSUMED` bila saldo awal yang dikembalikannya sudah dipakai pembayaran lain. Refund lama tanpa pembayaran asal ditolak `REFUND_UNSOURCED_MANUAL`: buat jurnal koreksi manual (toolset akuntansi). Uang muka dibatalkan lewat tool uang muka (`vdep_cancel` di toolset pembelian atau pembatalan uang muka pelanggan di penjualan).
- Pembayaran yang dibatalkan harus dilakukan **sebelum** membatalkan invoice yang dibayarnya (invoice dengan alokasi pembayaran tidak bisa dibatalkan).
- `splits` harus berjumlah sama persis (toleransi 0,01) dengan `amount`. Akun split dipilih lewat `coa_flat` `rule=payment_split` (Receive: `payment_split_receive`) dan boleh akun beban (mis. komisi); `accountId` tetap harus akun Kas & Bank dan, bila memakai splits, harus salah satu split (`PAYMENT_ACCOUNT_NOT_SPLIT`).
- `pay_list` hanya paging dasar; untuk laporan arus kas pakai `pay_ledger` + `pay_ledger_summary`. Perhatikan `pay_cash_journals` dibatasi 100 baris.
- Uang jaminan: bagian hangus **harus** akun beban (EXPENSE); bagian dikembalikan **harus** akun kas/bank. Total return + hangus tidak boleh melebihi sisa jaminan, tanpa toleransi (`GUARANTEE_OVER_SETTLED`); jumlah paling banyak 2 angka desimal; tanggal settlement mundur ditolak `GUARANTEE_DATE_BEFORE_DEPOSIT` / `GUARANTEE_DATE_BEFORE_LAST`.
- `rec_create` / `rec_update` template jurnal: divalidasi saat disimpan (seimbang persis, minimal 2 baris, maksimal 2 desimal, tanpa pihak, tanpa akun kontrol/pajak, tanpa aset tetap, akumulasi penyusutan, uang jaminan, atau hutang reimburse karyawan (penyusutan bulanan lewat modul Aset Tetap, bukan template), `nextRunDate` tidak boleh sudah lewat atau sebelum eksekusi terakhir) dan lagi saat dieksekusi (manual maupun scheduler). Perubahan template lewat AIRA (`rec_create`, `rec_update`, `rec_delete`) menunggu persetujuan manusia, juga untuk aktor level Standar (aktor level direct dan alat yang dipin otomatis tetap dieksekusi langsung).
- Rekonsiliasi `Completed` terkunci permanen; selesaikan hanya setelah semua item dicocokkan sesuai rekening koran.
- **Draft Buku Kas**: jangan menebak kode akun, jangan mengisi `masuk` dan `keluar` sekaligus, jangan menganggap draft = sudah tercatat (belum ada jurnal sampai diposting), dan jangan menunggu `kas_draft_posting` langsung jalan (menunggu persetujuan). Jurnal dari draft yang salah dibatalkan lewat `je_cancel` (toolset akuntansi) pada nomor jurnal baris terkait. Kasbon yang pengembaliannya sudah diposting ditolak `CASH_BOOK_ADVANCE_EXCEEDED`: batalkan jurnal pengembaliannya dulu.
- Format tanggal `YYYY-MM-DD`; jumlah dalam Rupiah (angka, tanpa pemisah ribuan).

### Peta istilah

| Istilah bisnis | Padanan di sistem |
|---|---|
| Penerimaan / Terima Pembayaran | `paymentType=Receive` |
| Pembayaran / Bayar Hutang | `paymentType=Pay` |
| Uang Muka (DP) Vendor / Pelanggan | `VendorDeposit` (akun 1.3) / `CustomerDeposit` (akun 2.1.2) |
| Refund | `VendorRefund` / `CustomerRefund` |
| Alokasi | `PaymentAllocation` (pembayaran -> invoice) |
| Split | `PaymentSplit` (pembayaran multi-akun) |
| Kas & Bank | akun yang dipetakan peran CASH di Akun Sistem, dicocokkan per id (seed: 1.1.1-1.1.5 Petty Cash, BRI, Mandiri, BRI2, BCA). Akun bank baru (mis. 1.1.10) baru dianggap kas sesudah dipetakan; sebelumnya Pembayaran, Pengajuan Pembayaran, Buku Kas, rekonsiliasi, uang jaminan, dan refund uang muka menolaknya dengan `CASH_ACCOUNT_NOT_MAPPED` (Pembayaran: `PAYMENT_ACCOUNT_NOT_CASH`) |
| Pinbuk / Pindah Buku | jenis `Transfer` pada `pay_ledger` |
| Saldo Awal | `isOpeningBalance`, akun Ekuitas Saldo Awal 3.1 |
| Uang Jaminan Proyek | `ProjectGuarantee`, akun 1.8, nomor `UJ-...` |
| Hangus | bagian jaminan yang dipotong/tidak kembali, dibebankan ke akun beban |
| Buku Kas / Kas Harian / Petty Cash dari nota | `CashBookDraft` (`DKB-YYYYMM-NNNN`), baris `CashBookDraftRow`, pola `CashBookLearnedMap` |
| Kasbon / Uang Muka Karyawan | `txnType` `uang_muka` / `terima_kasbon`, akun 1.5.6 (role `EMPLOYEE_ADVANCE`); karyawannya = pengguna (`employeeId` dari `kas_daftar_karyawan`) |
| Rekonsiliasi Bank | `BankReconciliation`, status `Draft/Completed` |
| Rekening Koran / Statement | item statement (`statementAmount`) |
| Transaksi Berulang | `RecurringTemplate` (hanya `journal` yang dieksekusi) |
| Batal (cancel) | soft-cancel: jurnal `Cancelled`, saldo dibalik |
