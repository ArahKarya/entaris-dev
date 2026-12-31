# Toolset: Pembelian (`pembelian`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

39 tool (read 19, write 5, critical 15)

## Tujuan

Toolset **pembelian** memungkinkan AIRA melihat dan menjalankan rantai pengadaan Entaris: Purchase Order (PO), Penerimaan Barang (STT), Invoice Pembelian (PI), Retur Pembelian (RB), dan Uang Muka Supplier. Tool baca (daftar, detail, ringkasan, pratinjau three-way match) aman dipanggil otomatis. Tool tulis membuat dokumen perencanaan atau posting ke stok dan buku besar, dan pembatalan serta pembayaran bertingkat kritis; mana yang menunggu persetujuan bergantung pada level AIRA penggunanya.

## ALUR BISNIS

### Alur bisnis

Rantai dokumen pembelian (Phase 4+). Setiap langkah **independen**: PO boleh dilewati, dan PI tanpa STT hanya untuk baris jasa, biaya, atau aset tetap. Barang persediaan selalu masuk lewat STT; PI tidak pernah menambah stok.

```
PO (perencanaan, tanpa GL/stok)
  -> (opsional, tautan purchaseOrderId)
STT (stok masuk + accrual hutang belum tagih)
  -> (opsional, tautan goodsReceiptItemId pada baris PI)
PI (harga aktual + selisih harga + hutang usaha riil)
  -> Pembayaran "Pay" (toolset kas-bank, tool pay_record)
STT (belum ditagih) atau PI -> Retur Pembelian (RB)
```

**Purchase Order (PO)**
- Status dokumen: `Draft` -> `Submitted` -> (`Cancelled`). PO bisa **Umum** (`partyId` kosong, boleh dipenuhi Supplier mana pun) atau **Khusus** (terikat satu Supplier).
- `po_create` dengan `saveAs=draft` menyimpan Draft; `saveAs=submit` (bawaan) langsung mengajukan. `po_submit` mengajukan Draft yang sudah ada.
- Jika ada `ApprovalRule` aktif untuk dokumen `PurchaseOrder` dan grand total >= `minAmount`, PO **tetap Draft** dengan `approvalStatus=Pending` + `ApprovalRequest`. Setelah disetujui -> `Submitted`; ditolak -> kembali Draft dengan `approvalNote`. Di daftar, kondisi ini tampil sebagai `displayStatus=PendingApproval` (filter `status=PendingApproval`).
- `po_update` mengganti seluruh item selama PO belum dipakai STT/PI aktif dan tidak menunggu persetujuan. Pada PO Submitted, kenaikan grand total yang melampaui batas ApprovalRule ditolak.
- `po_delete` hanya untuk Draft. PO yang sudah dipesan **dibatalkan** (`po_cancel`), bukan dihapus.
- `po_close` = **short-close**: status tetap `Submitted`, `closedAt` terisi, sisa kuantitas dianggap tidak datang; PO tidak bisa dipakai STT baru. Alasan wajib (min 5 karakter).
- Status penerimaan turunan (`receiptStatus`): `unreceived`, `partial`, `full`, `closed` (dari `qtyReceived` vs `quantity` item). `isOverdue` = PO terbuka dengan tanggal kirim lewat dan belum lengkap diterima.

**Penerimaan Barang (STT)**
- Nomor `STT-...`. `gr_create` langsung berstatus `Submitted` (tidak ada draft): memposting stok masuk per gudang dan jurnal accrual.
- STT terkait PO dicek terhadap baris PO: setiap baris harus terhubung ke baris PO (`purchaseOrderItemId`, atau otomatis bila barangnya tepat satu kali ada di PO; baris PO tanpa barang selalu dipilih eksplisit), selain itu `GR_PO_LINE_REQUIRED` dan barang di luar PO dicatat dengan STT terpisah tanpa PO; barang harus sama (baris PO tanpa barang menerima barang apa pun, tercatat di jejak audit), satuan harus sama (`GR_PO_UNIT_MISMATCH`; tidak ada konversi satuan; PO lama yang bukan dalam satuan stok tidak bisa diterima: ubah PO bila belum punya STT, bila sudah tutup PO lalu buat PO baru dengan satuan stok untuk sisanya), dan qty per baris PO (baris STT ke baris PO yang sama dijumlah) tidak boleh membuat `qtyReceived` melebihi qty PO x (1 + toleransi `RECEIPT_OVER_TOLERANCE_PCT`, bawaan 0%) (`GR_OVER_RECEIPT`, pesan menyebut sisa). Hanya pemegang `approval.bypass` (bawaan Admin) yang boleh meloloskan dengan `overReceiptReason` minimal 10 karakter; peran lain yang mengirim alasan ditolak 403 `GR_OVER_RECEIPT_FORBIDDEN`. Staf yang menerima lebih dari PO meminta PO diubah dulu; jangan mengulang `gr_create` dengan alasan atas nama staf.
- Harga di STT **tidak wajib**. Bila `lockedUnitCost` = 0/kosong, harga provisional = harga bersih baris PO tertaut (`estimatedRate x (1 - diskon/100)`, ditambah PPN yang tidak dikreditkan; satuan dan item sudah dijamin sama dengan baris PO); STT tanpa PO memakai `averageCost` saat ini. Harga aktual baru muncul di PI.
- Terkait PO: PO harus `Submitted`, belum ditutup, belum dibatalkan. `qtyReceived` item PO bertambah.
- **Barang titipan Customer** (`isCustomerOwned=true`, jasa olah): `partyId` adalah Customer pemiliknya dan item yang ditulis barang biasa; server membukukannya ke barang titipan milik Customer itu ("<barang> (Titipan: <Customer>)", dibuat otomatis). Nilai dan buku besar nol, tidak boleh terkait PO, dan tidak pernah ditagih PI. STT barang perusahaan ke item lama yang masih berisi barang titipan ditolak `GR_CUSTOMER_OWNED_OWN_STOCK`: pakai item lain.
- `gr_pending` = STT `Submitted` yang masih punya sisa belum ditagih (status tagihan `Unbilled` atau `Partial`; STT yang baru ditagih sebagian tetap muncul), bukan legacy, bukan titipan, untuk satu Supplier. Dipakai saat menyusun PI. Tiap baris membawa `unbilledQty` (sisa belum ditagih) dan `billingStatus`; baris yang sudah habis ditagih tidak ikut. Qty Invoice per baris paling banyak `unbilledQty`. Tiap baris juga membawa `poTerms` (nomor PO, harga bersih, PPN %) untuk dicocokkan dengan Invoice Supplier, dan `waitingRequest` bila baris itu sudah ada di pengajuan Invoice yang menunggu persetujuan: jangan ajukan lagi tanpa penegasan pengguna, pengajuan kedua gagal saat disetujui.
- Filter daftar STT (`status`): `Uninvoiced` (masih ada sisa belum ditagih, termasuk yang ditagih sebagian), `Invoiced` (sudah ditagih, penuh atau sebagian), `CustomerOwned`, `Cancelled`, `Draft`, `Submitted`. STT virtual hasil backfill PI lama (`isLegacyBackfill=true`) disembunyikan kecuali `includeLegacy=true`.

**PPN pembelian**

Di perusahaan PKP tiap baris ber-PPN butuh `vatTreatment`: `CREDITABLE` = dikreditkan (ke PPN Masukan 1.5.3, tidak masuk harga barang), `NON_CREDITABLE` = tidak dikreditkan (masuk harga barang), `SHARED` = dipakai bersama, sebagian menurut persentase di Pengaturan > Perusahaan.

1. Pilihannya dari pengguna, per baris. Tanyakan; jangan memilihnya sendiri dan jangan menebak dari nama barang. Bila PO punya pilihan (`poTerms.vatTreatment` di `gr_pending`), sebutkan sebagai saran dari PO dan minta ditegaskan.
2. `VAT_TREATMENT_REQUIRED` = pertanyaan itu belum dijawab. `VAT_SHARE_NOT_SET` dan `VAT_DEFAULT_NOT_SET` = pengaturan perusahaan belum diisi orang; jangan mengulang panggilannya.
3. Perusahaan bukan PKP: kosongkan `vatTreatment`; PPN-nya masuk harga barang.
4. Tarif yang tidak dikirim mengikuti baris PO, atau status PPN barangnya. `biayaLain` tidak punya PPN: ongkos angkut ber-PPN ditulis sebagai baris.

**Invoice Pembelian (PI)**
- Status: `Draft`, `Submitted`, `PartiallyPaid`, `Paid`, `Overdue`, `Cancelled`. `outstanding` = sisa hutang ke Supplier.
- Barang persediaan masuk hanya lewat STT: baris berbarang tanpa `goodsReceiptItemId` ditolak. PI **tertaut STT** (baris dengan `goodsReceiptItemId`): stok **tidak** dibuat ulang; PI hanya memposting hutang riil dan selisih harga; `STT.invoiceId` terisi (Invoice aktif pertama, tampilan saja). PI tanpa STT hanya berisi baris jasa/biaya.
- **Tagihan bertahap** (`billingMode` per baris STT): satu baris STT boleh ditagih beberapa Invoice. `partial` = tagihan bertahap: menagih qty fisik (tanpa refaksi, kalau tidak `PI_PARTIAL_REFAKSI`), baris STT tetap punya sisa (kecuali qty-nya tepat sisa). `final` = tagihan penutup: menutup seluruh sisa baris STT, boleh lebih kecil karena refaksi. Tanpa `billingMode` = penutup (perilaku lama). Selalu tanyakan dan kirim pilihan ini; baris yang sudah tidak punya sisa ditolak `PI_RECEIPT_LINE_BILLED`, STT backfill legacy ditolak `PI_RECEIPT_LEGACY_BACKFILL`. Status tagihan STT: `Unbilled`, `Partial`, `Billed`.
- Baris **jasa/biaya** (tanpa `inventoryItemId` dan tanpa `goodsReceiptItemId`, termasuk barang bernama bebas) wajib `accountId`: akun beban atau biaya dibayar dimuka yang aktif dan rinci (daftar: `coa_reference` atau `coa_flat` dengan `rule=purchase_line`), atau akun aset tetap bila barisnya membeli aset (`rule=purchase_asset_line`). Uang jaminan, uang muka karyawan, akun pajak, akun kontrol, kelompok Persediaan, akun grup dan nonaktif ditolak (`ACCOUNT_*`, `PURCHASE_LINE_INVENTORY`); tanpa akun ditolak `PI_LINE_ACCOUNT_REQUIRED`. Baris jasa tidak pernah masuk Persediaan.
- **Beli aset tetap** (mesin, kendaraan): baris tanpa barang dengan `accountId` akun aset tetap (bukan `biayaLain`), boleh ber-PPN tetapi tanpa PPh (`PI_ASSET_LINE_TAX`), lalu sesudah diposting daftarkan asetnya dengan `fa_create` `acquisitionSource=LINK_PI`. Satu Invoice boleh menjadi beberapa aset; jumlah harganya tidak melebihi nilai yang dibukukan di akun aset itu (`pi_get` `fixedAssets.accounts[].left`). PPN yang dikreditkan ke PPN Masukan, yang tidak dikreditkan ikut menjadi nilai aset; bila PPh dipotong, akuntan mencatat pembeliannya dengan jurnal lalu `LINK_JOURNAL`. Baris pengurang boleh selama jumlah per akun aset tidak negatif (`PI_ASSET_LINE_NEGATIVE`). Selama asetnya terdaftar, Invoice tidak bisa dibatalkan (`PI_LINE_HAS_FIXED_ASSET`): batalkan pendaftarannya dulu (`fa_cancel_registration`). Harga baris aset tidak pernah bisa direvisi (`PI_ASSET_LINE_NOT_REVISABLE`): batalkan Invoice lalu buat ulang; bila periodenya sudah ditutup, kenaikan masuk Invoice baru sebagai aset tambahan dan penurunan ke akun beban. Baris aset tidak bisa diretur.
- **Biaya perolehan** (mis. ongkos angkut gabah): tandai baris jasa `isLandedCost=true` (tanpa akun). Bersama `biayaLain` yang tidak diberi `biayaLainAccountId`, nilainya disebar ke baris STT Invoice yang sama menurut DPP (harga x qty setelah diskon − potongan, tanpa PPN/PPh); sisa pembulatan ke baris STT terakhir. Tanpa baris STT keduanya ditolak (`PI_LANDED_COST_NO_RECEIPT`): pilih akun. `biayaLain` dengan `biayaLainAccountId` diposting ke akun itu dan tidak disebar.
- **Voucher biaya perolehan lintas Supplier** (mis. Invoice transporter untuk angkut gabah petani): baris `isLandedCost` memilih `landedTargets` (baris STT Supplier mana pun, cari dengan `gr_landed_targets`) dan `landedBasis` (`DPP` = qty x biaya STT, bawaan; `QTY` = qty fisik). Invoice tidak butuh baris STT sendiri. STT tujuan harus `Submitted`, bukan titipan Customer, bukan legacy, diterima pada atau sebelum tanggal Invoice (`PI_LANDED_TARGET_AFTER_INVOICE`), dan bukan baris yang ditagih Invoice itu sendiri (`PI_LANDED_TARGET_INVALID`). Hutang ke Supplier Invoice ini; Hutang Belum Tagih Supplier STT tidak tersentuh. STT tujuan tidak bisa dibatalkan selama voucher aktif (`GR_LANDED_COST_ACTIVE`); voucher tidak bisa direvisi harganya (`PI_REVISE_LANDED_EXTERNAL`): batalkan lalu buat ulang.
- PPh pada baris jasa mengurangi nilai beban (belum dicatat sebagai hutang PPh).
- `pi_update` hanya mengubah `notes` dan `dueDate` (bukan baris/harga). Koreksi harga setelah posting = `pi_revise_price`.
- Aturan keras baris tertaut STT (dicek saat posting, saat diantrekan untuk persetujuan, dan saat diajukan ulang): barang, gudang dan satuan mengikuti baris STT (boleh dikosongkan; nilai lain ditolak `PI_LINE_STT_MISMATCH`, satuan tidak dikonversi), dan qty (timbanganDiterima bila diisi) tidak boleh melebihi sisa baris STT yang belum ditagih (`PI_QTY_OVER_RECEIPT`). Selisih timbangan Supplier yang lebih besar dicatat lewat STT tambahan.
- Aturan lunak terhadap PO (dicek saat posting): harga bersih baris di atas harga PO bersih + 2%, atau baris PO yang tertagih melebihi qty PO bersama Invoice aktif lain. Peran bypass wajib mengisi `matchOverrideReason` (minimal 10 karakter, kalau tidak `PI_MATCH_OVERRIDE_REQUIRED`); peran lain masuk antrean dan penyetuju wajib menulis catatan minimal 10 karakter yang menjadi alasan (`PI_MATCH_APPROVAL_NOTE_REQUIRED`). Alasan, pemberi alasan, dan hasil pencocokan disimpan di Invoice. Harga di bawah PO dan qty di bawah STT hanya ditandai.
- `pi_match_preview` memberi three-way match PO-STT-faktur untuk draft baris yang belum disimpan, termasuk PPN bila `taxPct` diisi (status `tax` = hanya PPN yang beda dari PO; tanyakan ke pengguna, tidak butuh alasan), termasuk qty PO yang sudah ditagih Invoice aktif lain (`otherBilledQty`) dan kelebihannya (`overOrderedQty`); jalankan sebelum `pi_create` untuk tahu apakah alasan dibutuhkan. `pi_get` menyertakan ringkasan `match` yang sama (Invoice itu sendiri tidak dihitung dua kali).
- Pembayaran PI dilakukan lewat toolset **kas-bank** (`pay_record` tipe `Pay`), atau lewat aplikasi uang muka (`vdep_apply`).

**Retur Pembelian (RB)**
- Satu retur merujuk tepat satu sumber: satu Invoice (barang yang sudah ditagih, `purchaseInvoiceId` + `purchaseInvoiceItemId` per baris) atau satu STT (hanya sisa yang belum ditagih, `goodsReceiptId` + `goodsReceiptItemId`). Barang STT yang sudah ditagih diretur dari Invoice-nya (`PURCHASE_RETURN_OVER_UNBILLED`). Qty dalam satuan stok. Selalu jalankan `pret_eligible` (id Invoice atau STT) dulu: `remaining` per baris, `apUnitValue`, `earliestReturnDate`, dan `blockedCode` per baris/dokumen.
- Nilai hutang per qty: nilai baris Invoice / qty fisik yang ditutup baris itu (tagihan bertahap dan refaksi dinilai benar), atau biaya STT untuk retur dari STT. Porsi biaya perolehan tidak dikembalikan.
- Tanggal tidak boleh sebelum Invoice/STT sumbernya (`PURCHASE_RETURN_BEFORE_SOURCE`); barangnya harus ada di gudang (tanpa izin stok minus). Baris jasa, titipan Customer, dan STT backfill legacy tidak bisa diretur.
- Kelebihan atas sisa hutang Invoice menjadi kredit Supplier (Payment `VendorDeposit`, nomor `referenceNo` = RB) yang muncul di `vdep_list` dan dipakai lewat `vdep_apply` atau direfund lewat `vdep_refund`. Tidak ada refund kas langsung dari retur; kredit itu tidak bisa dibatalkan lewat `vdep_cancel` (`DEPOSIT_FROM_PURCHASE_RETURN`), batalkan returnya.
- Selama ada retur aktif: `pi_cancel` dan `pi_revise_price` ditolak `PI_HAS_ACTIVE_RETURNS`, dan `gr_cancel` atas STT yang barangnya diretur ditolak dengan pesan yang menyebut nomor RB. `pret_cancel` ditolak bila kreditnya sudah dipakai/direfund (`VENDOR_CREDIT_APPLIED` / `VENDOR_CREDIT_REFUNDED`).

**Uang Muka Supplier**
- Uang muka dibuat lewat `pay_record` dengan `paymentType=VendorDeposit` (toolset kas-bank), bukan lewat toolset ini. Toolset ini melihat saldo, mengaplikasikan, membatalkan, dan menyelesaikan (refund/offset).
- `vdep_apply` mengaplikasikan sisa uang muka ke PI Supplier yang sama; `vdep_refund` menyelesaikan sisa pada tanggal `date` lewat offset ke hutang (ke PI di `allocations`, atau FIFO ke PI terbuka bertanggal sampai `date`, urut jatuh tempo) dan/atau pengembalian kas. PI bertanggal sesudah `date` tidak pernah ikut offset.
- `vdep_list` punya dua mode: tanpa `page` (semua uang muka, mode legacy) dan dengan `page` (paging + status turunan `Active`/`PartiallyUsed`/`FullyUsed`).

### Aturan posting

| Langkah | Jurnal / efek |
|---|---|
| PO (buat/ubah/ajukan/tutup/batal) | Tidak ada buku besar, stok, HPP rata-rata |
| STT submit (`gr_create`) | DR Persediaan (akun item atau 1.4.0) / CR Hutang Pembelian Belum Ditagih (2.2.3, `ACCRUED_PAYABLE`) sebesar qty x harga. Stok dan nilai persediaan masuk, rata-rata dari nilai. Bila stok item sedang minus, bagian yang menutupnya dinilai ulang pada harga STT: jurnal otomatis terpisah HPP lawan Persediaan (baris Revaluation "Penyelesaian Stok Minus"); biaya batch STT tetap harga STT. Titipan Customer: nilai dan buku besar nol |
| STT batal (`gr_cancel`) | Jurnal `JV-{stt}` dibatalkan (void, tanpa `JV-{stt}-CXL`): ledger-nya batal, saldo 1.4.0 dan Hutang Belum Tagih dibalik per baris; stok dan nilainya dibalik sebesar debit Persediaan jurnal STT; `qtyReceived` PO dikurangi. Ditolak selama ada baris STT yang masih ditagih PI aktif (`GR_LINE_INVOICED`) atau masih menerima biaya perolehan dari PI aktif (`GR_LANDED_COST_ACTIVE`, 409); bila barang item itu sudah keluar sejak STT diterima, selisih nilai yang ikut keluar dikoreksi otomatis (true-up): satu jurnal bertanggal hari pembatalan, Persediaan lawan COGS (409 `TRUE_UP_PRE_BASELINE` untuk mutasi dari sebelum nilai awal buku nilai) |
| PI tanpa STT (`pi_create`, peran bypass) | Hanya baris jasa/biaya: DR akun baris (beban atau biaya dibayar dimuka; negatif = CR) dan DR akun `biayaLainAccountId` / CR Hutang Usaha (2.1.1). Baris item persediaan wajib tertaut ke baris STT dan ditolak bila tidak; stok (termasuk penyelesaian stok minus, baris "Penyelesaian Stok Minus") masuk lewat STT, bukan invoice |
| PI dari STT | DR Hutang Belum Tagih (`ACCRUED_PAYABLE`) sebesar akrual yang dibalik, DR PPN Masukan sebesar PPN yang dikreditkan / CR Hutang Usaha (2.1.1); stok tidak dibuat ulang. Tagihan bertahap membalik round(qty tagih x biaya STT, 2); tagihan penutup membalik sisa akrual baris STT (akrual penuh − yang dibalik Invoice aktif lain − retur STT), jadi Hutang Belum Tagih baris itu habis tanpa sisa sen. Baris jasa yang bukan biaya perolehan: DR akun barisnya. Selisih harga (nilai baris + porsi biaya perolehan) vs akrual yang dibalik dibagi per item atas semua baris STT item itu sekaligus, dengan qty yang ditutup sebagai dasar dan stok item saat itu sebagai batas: porsi barang yang masih di stok = baris Revaluation buku nilai (mutasi STT tidak ditimpa; biaya batch = nilai buku: nilai STT + Revaluation-nya) DR/CR Persediaan; porsi barang yang sudah keluar (dan penurunan melebihi nilai stok, atau stok minus) DR/CR Selisih Harga Pembelian (akun terpetakan, bawaan 5.11), tidak pernah ke HPP |
| Voucher biaya perolehan lintas Supplier (`pi_create`, baris `isLandedCost` + `landedTargets`) | CR Hutang Usaha (Supplier Invoice ini). Per item STT tujuan (semua tujuan item itu sekaligus, dasar qty STT tujuan, batas stok item): porsi barang yang masih di stok = baris Revaluation `PurchaseLandedCost` atas mutasi STT tujuan (mutasi tidak ditimpa; biaya batch = nilai buku) DR Persediaan item; porsi barang yang sudah keluar DR Selisih Harga Pembelian (5.11), tidak pernah ke HPP. Hutang Belum Tagih Supplier STT tidak tersentuh. Batal voucher membalik Revaluation-nya (barang yang keluar sesudahnya: true-up ke HPP) |
| Revisi harga PI (`pi_revise_price`) | Nilai baris yang direvisi dihitung ulang penuh (harga, opsional diskon/PPN %/PPh %/potongan; qty tidak bisa direvisi); delta = nilai baru - nilai lama, dibagi dengan aturan yang sama dengan PI (per item, dasar qty STT yang ditutup baris itu, batas stok item saat ini): porsi masih di stok -> baris Revaluation buku nilai + Persediaan (rata-rata tidak pernah negatif); porsi sudah keluar dan penurunan melebihi nilai stok -> akun Selisih Harga Pembelian terpetakan (bawaan 5.11), tidak pernah ke HPP. Baris aset tetap tidak bisa direvisi. Baris jasa: ke akun barisnya bila lolos aturan akun baris, selain itu (baris lama berakun Persediaan) ke Selisih Harga Pembelian. Baris biaya perolehan boleh direvisi: selisih nilainya dibagi ke baris STT menurut DPP sesudah revisi (porsi lama tetap) dan tercatat di alokasi biaya perolehan Invoice per revisi; di Invoice lama yang barangnya tidak semua dari STT ditolak `PI_REVISE_LANDED_NO_RECEIPT`. Revisi baris lain tidak menyebar ulang porsi biaya perolehan. Baris barang Invoice lama tanpa STT menyesuaikan mutasi stok masuk Invoice itu (tanpa mutasi: `PI_REVISE_NO_RECEIPT_MOVEMENT`). Baris yang nilai tersimpannya tidak sama dengan hitungan syaratnya sendiri (sisa revisi versi lama) ditolak `PI_REVISE_AMOUNT_DRIFT`. Lawan selalu Hutang Usaha (akun AP terpetakan, bawaan 2.1.1). Satu jurnal `JV-<noPI>-REV-<n>` bertanggal hari revisi. Revisi turun melebihi sisa hutang: Hutang Usaha didebit sebesar sisa hutang (Invoice menjadi lunas) dan sisanya DR Uang Muka Pembelian (ber-Supplier) di jurnal yang sama sebagai kredit Supplier (Payment `VendorDeposit` tanpa jurnal milik revisi, baris alokasi negatif di Invoice); kredit itu bisa dipakai di Invoice lain atau di-refund, tidak bisa dibatalkan dari menu uang muka (`DEPOSIT_FROM_PURCHASE_REVISION`). Batal Pay atau aplikasi uang muka atas Invoice itu hanya melepas dari kredit yang belum dipakai bagian yang membuat sisa hutang melebihi grand total (sisa hutang + yang dibuka - grand total), yang terkecil dulu, sebagian bila kreditnya lebih besar (jurnal `JV-<noPI>-REV-<n>-REL`, lalu `-REL-2` dst., DR Hutang Usaha / CR Uang Muka Pembelian); pembatalan yang muat dalam grand total tidak menyentuh kredit. Bila kredit yang belum dipakai tidak cukup (sisanya sudah dipakai atau di-refund) pembatalan itu ditolak `PI_REVISION_CREDIT_ACTIVE`, begitu juga batal PI selama kredit aktif; revisi yang membuat kredit di tengah pembatalan menolaknya `PI_REVISION_CREDIT_RACE` (409, ulangi), begitu juga refund Pay (VendorRefund) yang melebihi grand total − sisa hutang Invoice itu. Jurnal dan riwayat revisi ikut dibatalkan bila PI dibatalkan |
| PI batal (`pi_cancel`) | Reverse Buku Besar, stok yang dibuat PI dibalik (ditolak `STOCK_INSUFFICIENT` bila gudangnya tidak cukup, kecuali `allowNegativeStock` + alasan dengan capability `inventory.negative_stock`), Revaluation selisih harga milik PI (landed cost dan revisi) dibalik sebesar nilainya dan jurnal revisinya dibatalkan (bila barangnya sudah keluar sejak itu, bagian selisih yang ikut keluar dikoreksi otomatis ke COGS; sisa nilai saat stok 0 disapu ke COGS), qty STT yang ditutupnya kembali menjadi sisa yang bisa ditagih (status tagihan STT dihitung ulang; `invoiceId` STT pindah ke Invoice aktif lain atau dikosongkan; tautan baris Invoice ke STT tetap sebagai riwayat; alokasi biaya perolehannya ditandai batal). Invoice yang masih punya jurnal revisi harga lama tanpa kunci (dari sebelum buku nilai) ditolak `PI_LEGACY_REVISION_ACTIVE` (409); akuntan membuat jurnal koreksi |
| Retur Pembelian (`pret_create`, peran bypass) | Stok keluar pada rata-rata item (batch = mutasi STT sumber). JV-RB: sumber Invoice DR Hutang Usaha (ber-Supplier) sampai sisa hutang Invoice + DR Uang Muka Pembelian (1.3, kredit Supplier) untuk kelebihannya; sumber STT DR Hutang Belum Ditagih (2.2.3, ber-Supplier). CR Persediaan sebesar nilai keluar; selisih rata-rata vs nilai hutang ke Selisih Harga Pembelian (5.11). Revaluation Invoice tidak dibalik |
| Batal retur pembelian (`pret_cancel`) | Mutasi keluar dibalik (barang yang keluar lagi sejak retur: true-up ke COGS pada hari pembatalan), JV-RB dibatalkan, sisa hutang Invoice naik lagi, kredit Supplier dilepas (depositBalance turun); retur dari STT mengembalikan qty yang bisa ditagih |
| Aplikasi uang muka (`vdep_apply`) | DR Hutang Usaha (2.1.1) / CR Uang Muka Supplier (1.3); outstanding PI turun |
| Refund/offset uang muka (`vdep_refund`) | Offset: DR 2.1.1 / CR 1.3. Refund kas: dokumen Pembayaran PAY (`VendorDepositRefund`, induknya uang muka) dengan jurnal `JV-<PAY>`: DR Kas/Bank / CR 1.3; refund kas butuh izin modul Pembayaran (edit) dan capability `deposit.refund` (bawaan Admin dan Accountant), offset saja tidak |
| Batal refund uang muka (`vdep_refund_payment_cancel` per ID dokumen; `vdep_refund_cancel` per ID jurnal untuk refund lama) | Dokumen refund dibatalkan, jurnal refund kas dibatalkan; `refundedAmount` turun dan saldo uang muka Supplier pulih |
| Batal uang muka (`vdep_cancel`) | Soft-cancel jurnal (DR 1.3 / CR Kas-Bank dibalik) |

PPN yang dikreditkan: DR PPN Masukan (peran `TAX_INPUT`, bawaan 1.5.3). PPN yang tidak dikreditkan, PPh, dan potongan item dilebur ke nilai baris; revisi harga dan retur membalik PPN Masukannya menurut porsi yang sama. Hanya baris `isLandedCost` dan `biayaLain` tanpa akun yang menjadi biaya perolehan barang (disebar menurut DPP, atau ke `landedTargets` menurut DPP/QTY); baris jasa lain ke akunnya sendiri. Total debit selalu sama dengan total kredit.

### Persetujuan

- **Gate `needsApproval(role)`**: peran tanpa capability `approval.bypass` (bawaan hanya Admin yang bypass). Untuk `pi_create` peran non-bypass menghasilkan **HTTP 202** `{ pendingApproval: true, request }` dan **tidak ada** dokumen/buku besar/stok sampai disetujui (`ApprovalRequest` tipe `PurchaseInvoice`; eksekusi memakai pengaju sebagai aktor). Admin langsung memposting.
- `pi_revise_price` non-bypass: antrian `PurchaseInvoiceRevisePrice` (HTTP 202). Satu permintaan Pending per PI (409 bila duplikat). Saat diajukan revisi dihitung sebagai pratinjau (tanpa efek) dan hasilnya disimpan sebagai `previewTotalDelta`, `previewToCredit` (porsi yang menjadi kredit Supplier) dan `previewLines` (syarat lama/baru dan nilai per baris, ditampilkan ke penyetuju) bersama snapshot `_before`; saat disetujui, selisih atau kredit yang beda lebih dari Rp 0,01 (mis. ada pembayaran sesudah pengajuan) ditolak `REVISION_PREVIEW_CHANGED`, dan pengajuan lama tanpa pratinjau ditolak `REVISION_PREVIEW_MISSING` (ajukan ulang).
- Sebelum `pi_revise_price`, `pi_revise_preview` menghitung revisi yang sama tanpa menyimpan apa pun (transaksi dibatalkan) dan tanpa antrian: selisih total, porsi stok/5.11/akun baris jasa, grand total dan sisa hutang baru. Penolakannya sama dengan revisi sungguhan. Riwayat revisi ada di `revisions` pada `pi_get`.
- `pret_create` non-bypass: antrian `PurchaseReturn` (HTTP 202) sesudah cek yang sama dengan posting kecuali stok; nilai dihitung ulang dari sumbernya saat disetujui (penolakan saat itu membuat pengajuan tetap Pending). Pengajuan yang diminta revisi bisa diajukan ulang dengan payload yang diperbaiki.
- PO: persetujuan berbasis `ApprovalRule` (nilai minimum), bukan peran. Hasil: PO Draft + `approvalStatus=Pending`.
- Pembatalan (`po_cancel`, `po_close`, `gr_cancel`, `pi_cancel`, `pret_cancel`, `vdep_apply_cancel`, `vdep_cancel`, `vdep_refund_payment_cancel`, `vdep_refund_cancel`) butuh capability `doc.cancel` (bawaan Admin dan Accountant).
- STT dan `vdep_apply`/`vdep_refund` tidak melewati antrian persetujuan: langsung memposting.

### Jebakan umum

- **STT tidak punya harga wajib.** Jangan menyimpulkan nilai persediaan dari STT; nilai aktual ada di PI. Selisih antara harga provisional STT dan harga PI masuk ke 5.11.
- **Membatalkan STT yang sudah ditagih** ditolak sampai PI-nya dibatalkan; PI yang sudah punya pembayaran teralokasi atau uang muka aktif juga tidak bisa dibatalkan (batalkan pembayaran/aplikasi dulu). Urutan pembatalan: pembayaran/aplikasi uang muka -> Retur Pembelian -> PI -> STT.
- `gr_cancel` menolak bila stok tidak cukup untuk dibalikkan (barang sudah dipakai/dijual). Opsi `allowNegativeStock` + `negativeStockReason` (min 10 karakter) hanya untuk override Admin, dan bila barang item itu sudah keluar, selisih nilainya dikoreksi otomatis (true-up) ke COGS pada hari pembatalan.
- STT titipan Customer tidak muncul di `gr_pending` dan tidak bisa ditagih; jangan menaut ke PO.
- PO Draft tidak dibatalkan, tetapi dihapus; PO Submitted tidak dihapus, tetapi dibatalkan atau ditutup.
- `po_close` tidak mengubah `status` (tetap `Submitted`); gunakan `receiptStatus=closed` atau `closedAt` untuk mengenalinya.
- `pi_create` bisa mengembalikan 202 (antrian) alih-alih dokumen. Jangan menganggap PI sudah ada sebelum disetujui.
- `vdep_apply` mensyaratkan Supplier uang muka dan PI sama, serta jumlah tidak melebihi sisa uang muka maupun outstanding PI. `date` (bawaan hari ini) adalah tanggal akuntansi aplikasi dan jurnalnya: tidak boleh sebelum tanggal uang muka, sebelum tanggal Invoice, atau sesudah hari ini, dan tahun bukunya harus terbuka.
- Format tanggal selalu `YYYY-MM-DD`. ID bertipe UUID kecuali dinyatakan lain.
- Yang **tidak ada** di kode saat ini: tool khusus persetujuan PO tahap lanjut (approval-nya lewat `ApprovalRule` + toolset persetujuan), outstanding PO dan kinerja Supplier ada di toolset **laporan** (`/api/reports/po-outstanding`, `/api/reports/supplier-performance`), bukan di toolset ini.

### Peta istilah

| Istilah bisnis | Padanan di sistem |
|---|---|
| PO / Pesanan Pembelian | `PurchaseOrder`, nomor `PO-...`, status `Draft/Submitted/Cancelled` |
| PO Umum / PO Khusus | `partyId` kosong / terisi |
| Tutup PO (short-close) | `po_close`, `closedAt` |
| STT / Penerimaan Barang | `GoodsReceipt`, nomor `STT-...` |
| Hutang Belum Tagih / accrual | akun sistem `ACCRUED_PAYABLE` (bawaan 2.2.3), dibentuk saat STT, dibalik saat PI |
| PI / Invoice Pembelian | `PurchaseInvoice`, nomor `PI-...`, status `Draft/Submitted/PartiallyPaid/Paid/Overdue/Cancelled` |
| Hutang Usaha / AP | akun 2.1.1, `outstanding` pada PI |
| Selisih Harga Pembelian | akun 5.11 (varian harga STT vs PI, revisi harga) |
| Persediaan | akun 1.4.0 (atau akun persediaan per item) |
| HPP rata-rata / HPP rata-rata | `averageCost` item (weighted average cost) |
| Retur Pembelian / RB | `PurchaseReturn`, nomor `RB-...`, jurnal `JV-RB-...`; modul izin `purchase_return` |
| Kredit Supplier dari retur | `Payment` `VendorDeposit` dengan `referenceNo` = nomor RB (`vendorDepositId` pada retur) |
| Uang Muka Supplier / uang muka Supplier | akun 1.3, `Payment` tipe `VendorDeposit` |
| Offset uang muka | `vdep_refund` bagian `offsetAmount` |
| Three-way match | pencocokan PO - STT - PI (`pi_match_preview`, `match` pada `pi_get`) |
| Barang titipan | `isCustomerOwned=true` pada STT; barangnya punya `consignmentOwnerId` |
| PPN Masukan, faktur pajak masukan | peran `TAX_INPUT` (1.5.3), `vatTreatment` per baris |
| Revisi harga | `pi_revise_price` (pratinjau `pi_revise_preview`, riwayat `revisions` pada `pi_get`) |
| Timbangan diterima / refaksi | `timbanganDiterima` / `refaksi` pada baris PI (bahan baku curah) |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`gr_cancel`](#gr_cancel) | critical | tidak | `POST /api/goods-receipts/:id/cancel` |
| [`gr_create`](#gr_create) | critical | tidak | `POST /api/goods-receipts` |
| [`gr_get`](#gr_get) | read | - | `GET /api/goods-receipts/:id` |
| [`gr_landed_targets`](#gr_landed_targets) | read | - | `GET /api/goods-receipts/landed-targets` |
| [`gr_list`](#gr_list) | read | - | `GET /api/goods-receipts` |
| [`gr_pending`](#gr_pending) | read | - | `GET /api/goods-receipts/pending` |
| [`pi_cancel`](#pi_cancel) | critical | tidak | `POST /api/purchase/invoices/:id/cancel` |
| [`pi_create`](#pi_create) | critical | ya | `POST /api/purchase/invoices` |
| [`pi_get`](#pi_get) | read | - | `GET /api/purchase/invoices/:id` |
| [`pi_list`](#pi_list) | read | - | `GET /api/purchase/invoices` |
| [`pi_match_preview`](#pi_match_preview) | read | - | `POST /api/purchase/invoices/match-preview` |
| [`pi_revise_preview`](#pi_revise_preview) | read | - | `POST /api/purchase/invoices/:id/revise-price/preview` |
| [`pi_revise_price`](#pi_revise_price) | critical | ya | `POST /api/purchase/invoices/:id/revise-price` |
| [`pi_summary`](#pi_summary) | read | - | `GET /api/purchase/invoices/summary` |
| [`pi_update`](#pi_update) | write | tidak | `PUT /api/purchase/invoices/:id` |
| [`po_cancel`](#po_cancel) | critical | tidak | `POST /api/purchase-orders/:id/cancel` |
| [`po_close`](#po_close) | critical | tidak | `POST /api/purchase-orders/:id/close` |
| [`po_create`](#po_create) | write | ya | `POST /api/purchase-orders` |
| [`po_delete`](#po_delete) | write | ya | `DELETE /api/purchase-orders/:id` |
| [`po_get`](#po_get) | read | - | `GET /api/purchase-orders/:id` |
| [`po_list`](#po_list) | read | - | `GET /api/purchase-orders` |
| [`po_submit`](#po_submit) | write | ya | `POST /api/purchase-orders/:id/submit` |
| [`po_update`](#po_update) | write | ya | `PUT /api/purchase-orders/:id` |
| [`pret_cancel`](#pret_cancel) | critical | tidak | `POST /api/purchase/returns/:id/cancel` |
| [`pret_create`](#pret_create) | critical | ya | `POST /api/purchase/returns` |
| [`pret_eligible`](#pret_eligible) | read | - | `GET /api/purchase/returns/eligible/:sourceId` |
| [`pret_get`](#pret_get) | read | - | `GET /api/purchase/returns/:id` |
| [`pret_list`](#pret_list) | read | - | `GET /api/purchase/returns` |
| [`pret_sources`](#pret_sources) | read | - | `GET /api/purchase/returns/sources` |
| [`vdep_apply`](#vdep_apply) | critical | tidak | `POST /api/vendor-deposits/apply` |
| [`vdep_apply_cancel`](#vdep_apply_cancel) | critical | tidak | `POST /api/vendor-deposits/apply/:id/cancel` |
| [`vdep_balance`](#vdep_balance) | read | - | `GET /api/vendor-deposits/balance/:partyId` |
| [`vdep_cancel`](#vdep_cancel) | critical | tidak | `PATCH /api/vendor-deposits/:id/cancel` |
| [`vdep_list`](#vdep_list) | read | - | `GET /api/vendor-deposits` |
| [`vdep_refund`](#vdep_refund) | critical | tidak | `POST /api/vendor-deposits/:id/refund` |
| [`vdep_refund_cancel`](#vdep_refund_cancel) | critical | tidak | `POST /api/vendor-deposits/:id/refunds/:journalId/cancel` |
| [`vdep_refund_list`](#vdep_refund_list) | read | - | `GET /api/vendor-deposits/:id/refunds` |
| [`vdep_refund_payment_cancel`](#vdep_refund_payment_cancel) | critical | tidak | `POST /api/vendor-deposits/refunds/:id/cancel` |
| [`vdep_summary`](#vdep_summary) | read | - | `GET /api/vendor-deposits/summary` |

## Rincian tool

### gr_cancel

**Ringkasan:** Membatalkan STT: stok dikembalikan (reverse stock movement), jurnal accrual STT dibatalkan (void, tanpa jurnal balik -CXL), dan qtyReceived PO dikurangi. Ditolak bila stok tidak cukup untuk dibalikkan (kecuali allowNegativeStock dengan alasan minimal 10 karakter dan capability inventory.negative_stock), bila STT legacy, atau bila ada baris STT yang masih ditagih di PI yang belum dibatalkan (batalkan PI dulu).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `goods_receipt` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant). Izin stok minus (allowNegativeStock) juga butuh capability inventory.negative_stock (bawaan hanya Admin).
- **Handler:** `POST /api/goods-receipts/:id/cancel` (src/routes/goodsReceipts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID STT (UUID). |
| `allowNegativeStock` | body | `boolean` | tidak | true = abaikan guard stok minus saat membalikkan stok (override Admin). |
| `negativeStockReason` | body | `string` | tidak | Alasan stok minus; wajib minimal 10 karakter bila allowNegativeStock=true. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di STT dan jurnal aslinya. |

**Contoh pemanggilan**

```json
{
  "tool": "gr_cancel",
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
  "confirm": "Batalkan STT <id>. Stok keluar lagi dan hutang belum tagihnya dibalik"
}
```

**Isi hasil:** STT dengan status Cancelled.

**Efek pembukuan/stok:** Reverse stok masuk (stok & per-gudang berkurang, nilai persediaan berkurang sebesar nilai baris STT = debit Persediaan jurnal STT). Bila barang item itu sudah keluar sejak nilainya masuk, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay mutasi stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN per mutasi yang dibalik, bertanggal hari pembatalan, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation di dokumen ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama. Jurnal STT JV-{stt} dibatalkan (void): status Cancelled, ledger-nya ditandai batal, saldo Persediaan dan Hutang Belum Tagih dibalik per baris jurnal; tidak ada jurnal JV-{stt}-CXL. STT hilang dari laporan bulan penerimaannya. qtyReceived PO dikurangi.

**Teks konfirmasi:** Batalkan STT {id}. Stok keluar lagi dan hutang belum tagihnya dibalik

**Prasyarat**

- STT berstatus Submitted
- Semua PI yang menagih baris STT ini (bila ada) sudah dibatalkan
- Tidak ada PI aktif yang membagi biaya perolehan ke baris STT ini
- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: STT sudah dibatalkan
- 400: STT legacy - batalkan PI-nya
- 400: ada PI Paid / PI belum dibatalkan
- 400 GR_LINE_INVOICED: masih ada baris STT yang ditagih di PI yang belum dibatalkan (pesan menyebut nomor PI-nya); batalkan PI tersebut dulu
- 409 GR_LANDED_COST_ACTIVE: baris STT masih menerima biaya perolehan dari PI yang belum dibatalkan (pesan menyebut nomor PI-nya); batalkan PI tersebut dulu
- 400 GR_CANCEL_INSUFFICIENT_STOCK: stok gudang penerimaan tidak cukup untuk dibalikkan (baris item yang sama dijumlah per gudang)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400: alasan stok minus wajib (min 10 karakter)
- 403 NEGATIVE_STOCK_FORBIDDEN: allowNegativeStock tanpa capability inventory.negative_stock (alasan dicek lebih dulu)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan dokumen ini lebih dulu; tidak ada yang dibalik dua kali. Muat ulang lalu periksa statusnya.
- 400: alasan pembatalan maksimal 500 karakter
- 409 TRUE_UP_PRE_BASELINE: mutasi stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai
- 400: barang STT sudah dipakai dokumen lain (pesan menyebut nomornya, mis. Retur Pembelian RB-...); batalkan dokumen itu dulu (pret_cancel untuk retur)

**Tool terkait:** [`pi_cancel`](#pi_cancel), [`gr_get`](#gr_get)

### gr_create

**Ringkasan:** Mencatat Penerimaan Barang (STT) dari Supplier: langsung memposting stok masuk per gudang dan accrual hutang belum tagih. Boleh terkait PO (menambah qtyReceived PO); qty per baris PO tidak boleh melebihi sisa PO (toleransi RECEIPT_OVER_TOLERANCE_PCT, bawaan 0%) kecuali pemegang approval.bypass memberi overReceiptReason, dan barang serta satuan harus sama dengan baris PO (baris PO tanpa barang menerima barang apa pun dengan satuan sama); setiap baris STT terkait PO harus terhubung ke baris PO (purchaseOrderItemId, atau barang yang tepat satu kali ada di PO), barang di luar PO dicatat dengan STT terpisah tanpa PO. Harga item opsional: bila 0, harga provisional = harga bersih baris PO tertaut (setelah diskon, ditambah PPN yang tidak dikreditkan; hanya bila satuan sama dan item PO sama atau kosong), selain itu averageCost saat ini; harga aktual datang dari PI. Barang titipan Customer (isCustomerOwned=true): partyId adalah Customer, item yang ditulis barang biasa, dan stoknya dibukukan ke barang titipan milik Customer itu ("<barang> (Titipan: <Customer>)", dibuat otomatis); tanpa harga dan tanpa PO.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `goods_receipt` / `edit`)
- **Handler:** `POST /api/goods-receipts` (src/routes/goodsReceipts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal penerimaan (YYYY-MM-DD). |
| `partyId` | body | `uuid` | ya | ID Supplier (Supplier/Both aktif); untuk isCustomerOwned=true ID Customer pemilik barangnya. |
| `purchaseOrderId` | body | `uuid` | tidak | ID PO asal (opsional). Tidak boleh untuk barang titipan; PO harus Submitted, belum ditutup/dibatalkan. |
| `isCustomerOwned` | body | `boolean` | tidak | true = barang titipan Customer (jasa olah): partyId diisi Customer, tanpa harga dan PO, buku besar nol, tidak bisa ditagih. |
| `nomorMobil` | body | `string` | tidak | Nomor kendaraan pengirim. |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `items` | body | `array<object>` | ya | Baris: inventoryItemId, warehouseId, itemName, quantity, unit wajib; lockedUnitCost harga provisional opsional; purchaseOrderItemId untuk menautkan ke baris PO. |
| `items[].inventoryItemId` | body | `uuid` | ya |  |
| `items[].warehouseId` | body | `uuid` | ya |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].lockedUnitCost` | body | `number` | tidak | Harga provisional per satuan (opsional). 0/kosong = harga bersih baris PO tertaut (estimatedRate x (1 - diskon/100), ditambah PPN yang tidak dikreditkan; satuan dan item harus sama dengan baris PO, baris PO tanpa item berlaku untuk item apa pun), selain itu averageCost item. PI mengoreksi ke harga aktual. |
| `items[].description` | body | `string` | tidak |  |
| `items[].purchaseOrderItemId` | body | `uuid` | tidak |  |
| `overReceiptReason` | body | `string` | tidak | Alasan menerima melebihi sisa PO (minimal 10 karakter). Hanya untuk peran dengan approval.bypass (bawaan Admin); peran lain ditolak 403. Tercatat di jejak audit per baris PO. Kosongkan bila qty masih dalam sisa PO. |

**Contoh pemanggilan**

```json
{
  "tool": "gr_create",
  "args": {
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
    "items": [
      {
        "inventoryItemId": "00000000-0000-0000-0000-000000000000",
        "warehouseId": "00000000-0000-0000-0000-000000000000",
        "itemName": "<itemName>",
        "quantity": 1,
        "unit": "<unit>"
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
  "confirm": "Catat STT dari 00000000-0000-0000-0000-000000000000 tanggal 31 Jan 2026, 1 baris. Stok masuk dan hutang belum tagih dicatat"
}
```

**Isi hasil:** STT yang dibuat (id, sttNumber, status Submitted). Untuk titipan, barisnya menyebut barang titipan Customer yang dipakai. HTTP 201.

**Efek pembukuan/stok:** Stok masuk (StockMovement In) + stok per gudang bertambah; nilai persediaan item bertambah sebesar qty x harga provisional (lockedUnitCost; bila 0: harga bersih baris PO tertaut setelah diskon ditambah PPN yang tidak dikreditkan bila satuan dan item cocok, selain itu averageCost) dan rata-rata dihitung dari nilai itu. Jurnal: DR Persediaan (akun item atau 1.4.0) / CR Hutang Pembelian Belum Ditagih (2.2.3, Akun Sistem ACCRUED_PAYABLE) sebesar nilai yang sama. qtyReceived item PO bertambah bila terkait PO (header dan baris PO dikunci lebih dulu; STT yang membuat qtyReceived melebihi qty PO x (1 + toleransi) ditolak tanpa efek apa pun, kecuali dengan overReceiptReason). Barang titipan Customer (isCustomerOwned): nilai dan buku besar nol, tidak bisa ditagih, dan stoknya terpisah di barang titipan milik Customer itu, tidak bercampur dengan stok perusahaan.

**Teks konfirmasi:** Catat STT dari {partyId}[ tanggal {date}], {items} baris. Stok masuk dan hutang belum tagih dicatat

**Prasyarat**

- Periode fiskal terbuka
- Supplier (atau Customer untuk barang titipan), item, dan gudang aktif
- Jika terkait PO: PO Submitted dan belum ditutup
- Jika terkait PO: tiap baris terhubung ke baris PO, qty tidak melebihi sisa PO, barang dan satuan sama dengan baris PO

**Error umum**

- 400: Supplier tidak aktif/bukan supplier
- 400: PO sudah dibatalkan/belum dipesan/sudah ditutup
- 400: item atau gudang tidak ditemukan/tidak aktif
- 400 GR_OVER_RECEIPT: qty STT melebihi sisa baris PO (pesan menyebut dipesan, sudah diterima, dan sisa); kurangi qty, minta PO diubah, atau pemegang approval.bypass mengirim overReceiptReason
- 400 GR_PO_ITEM_MISMATCH: baris STT terhubung ke baris PO untuk barang lain
- 400 GR_PO_UNIT_MISMATCH: satuan baris STT berbeda dengan satuan baris PO (tidak ada konversi satuan), atau baris PO lama itu sendiri bukan dalam satuan stok sehingga tidak bisa diterima dalam satuan apa pun: bila PO belum punya STT ubah PO (po_update) ke satuan stok, bila sudah tutup PO (po_close) lalu buat PO baru dengan satuan stok untuk sisanya
- 400 GR_PO_LINE_REQUIRED: baris STT terkait PO tidak terhubung ke baris PO (barang di luar PO, atau baris PO tanpa barang yang tidak dipilih lewat purchaseOrderItemId); pilih baris PO atau catat dengan STT terpisah tanpa PO
- 400: overReceiptReason kurang dari 10 karakter
- 403 GR_OVER_RECEIPT_FORBIDDEN: overReceiptReason dikirim oleh peran tanpa approval.bypass
- 400 ITEM_CONSIGNED: item yang ditulis sudah barang titipan; tulis barang biasanya, server memilih barang titipan Customer itu
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 GR_CUSTOMER_OWNED_OWN_STOCK: STT barang perusahaan ke item yang masih berisi barang titipan dari STT lama; pakai item lain

**Tool terkait:** [`gr_pending`](#gr_pending), [`pi_create`](#pi_create), [`gr_cancel`](#gr_cancel), [`po_get`](#po_get)

### gr_get

**Ringkasan:** Detail satu STT: item (barang, gudang, stock movement, baris PO), Supplier, PO asal, dan invoice (PI) yang menaganinya bila ada.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `goods_receipt` / `view`)
- **Handler:** `GET /api/goods-receipts/:id` (src/routes/goodsReceipts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID STT (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "gr_get",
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
  "data": "<Objek STT lengkap dengan items (tiap baris dengan landedAllocations: biaya perolehan yang >"
}
```

**Isi hasil:** Objek STT lengkap dengan items (tiap baris dengan landedAllocations: biaya perolehan yang diterima baris itu dari Invoice pembelian, termasuk yang dibatalkan: basis DPP/QTY, amount, isCancelled, revision.seq, purchaseInvoice{invoiceNumber,status,supplier}, purchaseInvoiceItem.itemName), supplier, invoice{id,invoiceNumber,status,grandTotal}, purchaseOrder, user.

**Error umum**

- 404: STT tidak ditemukan

**Tool terkait:** [`gr_list`](#gr_list), [`gr_cancel`](#gr_cancel)

### gr_landed_targets

**Ringkasan:** Baris STT dari Supplier mana pun yang bisa menerima biaya perolehan lintas Supplier (mis. ongkos angkut transporter atas gabah petani): STT Submitted, bukan barang titipan Customer, bukan STT legacy, opsional hanya yang diterima pada atau sebelum tanggal Invoice. Dipakai untuk mengisi landedTargets baris isLandedCost di pi_create.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `goods_receipt` / `view`)
- **Catatan akses:** Butuh izin lihat modul Penerimaan Barang dan Invoice Pembelian.
- **Handler:** `GET /api/goods-receipts/landed-targets` (src/routes/goodsReceipts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal Invoice (YYYY-MM-DD): hanya STT yang diterima pada atau sebelum tanggal ini. |
| `partyId` | query | `uuid` | tidak | Hanya STT Supplier ini (opsional; kosong = semua Supplier). |
| `search` | query | `string` | tidak | Cari nomor STT atau nama barang. |
| `limit` | query | `number` | tidak | Jumlah baris maksimal (bawaan 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "gr_landed_targets",
  "args": {
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{ goodsReceiptItemId, goodsReceiptId, sttNumber, date, supplier, inventoryItem, w>"
}
```

**Isi hasil:** { data: [{ goodsReceiptItemId, goodsReceiptId, sttNumber, date, supplier, inventoryItem, warehouse, itemName, quantity, unit, lockedUnitCost, priceBeforeVat (harga sebelum PPN), value (qty x priceBeforeVat = DPP pembagian), landedCarried (biaya perolehan aktif yang sudah diterima baris itu) }] }, urut tanggal STT turun.

**Error umum**

- 400: format tanggal salah (YYYY-MM-DD)

**Tool terkait:** [`pi_create`](#pi_create), [`gr_pending`](#gr_pending)

### gr_list

**Ringkasan:** Daftar Penerimaan Barang (STT) dengan paging. Filter status Invoice (Uninvoiced, Invoiced, CustomerOwned, Cancelled, Draft, Submitted), Supplier, tanggal, dan pencarian nomor STT/Supplier/no. mobil/PO. STT legacy hasil backfill disembunyikan kecuali includeLegacy=true.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `goods_receipt` / `view`)
- **Handler:** `GET /api/goods-receipts` (src/routes/goodsReceipts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 50, maksimum 200). |
| `status` | query | enum: `Uninvoiced`, `Invoiced`, `CustomerOwned`, `Cancelled`, `Draft`, `Submitted` | tidak | Uninvoiced = masih punya sisa yang belum ditagih PI (termasuk yang ditagih sebagian); Invoiced = sudah ditagih PI, penuh atau sebagian; Submitted = masih punya sisa (termasuk titipan); CustomerOwned = barang titipan Customer. |
| `partyId` | query | `uuid` | tidak | ID Supplier. |
| `startDate` | query | `date` | tidak | Tanggal dari (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal sampai (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor STT, Supplier, no. mobil, atau nomor PO. |
| `includeLegacy` | query | `boolean` | tidak | true = sertakan STT virtual hasil backfill PI lama. |
| `sort` | query | `string` | tidak | date, sttNumber, supplier; awalan - = menurun (bawaan -date). |

**Contoh pemanggilan**

```json
{
  "tool": "gr_list",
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
  "data": "<{ data: STT[] (+ supplier, invoice, purchaseOrder, jumlah item), total, page, limit }.>"
}
```

**Isi hasil:** { data: STT[] (+ supplier, invoice, purchaseOrder, jumlah item), total, page, limit }.

**Error umum**

- 400: status/format tanggal tidak dikenal

**Tool terkait:** [`gr_get`](#gr_get), [`gr_pending`](#gr_pending), [`gr_create`](#gr_create)

### gr_pending

**Ringkasan:** STT milik satu Supplier yang berstatus Submitted dan masih punya sisa yang belum ditagih (status tagihan Unbilled atau Partial; STT yang sudah ditagih sebagian tetap muncul), tidak termasuk STT legacy dan barang titipan Customer. Dipakai untuk memilih STT saat membuat PI.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `goods_receipt` / `view`)
- **Handler:** `GET /api/goods-receipts/pending` (src/routes/goodsReceipts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | ya | ID Supplier (wajib). |

**Contoh pemanggilan**

```json
{
  "tool": "gr_pending",
  "args": {
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: STT[] beserta item (inventoryItem, gudang) dan Supplier }, urut tanggal naik. Tiap>"
}
```

**Isi hasil:** { data: STT[] beserta item (inventoryItem, gudang) dan Supplier }, urut tanggal naik. Tiap item membawa unbilledQty (sisa yang belum ditagih = quantity − qtyInvoiced − qtyReturnedUnbilled) dan billingStatus (Unbilled/Partial); baris yang sudah habis ditagih tidak ikut. poTerms = {poNumber, poDate, unitPrice, taxPct, vatTreatment, paymentTermDays} dari baris PO-nya (harga setelah diskon sebelum PPN, null bila PO tanpa harga; poTerms null bila STT tanpa PO atau satuannya beda): cocokkan dengan Invoice Supplier, terutama PPN. waitingRequest = {id, requestedBy, requestedAt} bila baris itu sudah ada di pengajuan Invoice yang menunggu persetujuan: beri tahu pengguna dan jangan ajukan lagi tanpa penegasannya, karena pengajuan kedua gagal saat disetujui. Untuk tagihan bertahap atau penutup, qty Invoice per baris paling banyak unbilledQty. poTerms.vatTreatment hanya saran dari PO: sebutkan ke pengguna, jangan dipakai diam-diam.

**Error umum**

- 400: partyId wajib diisi

**Tool terkait:** [`pi_create`](#pi_create), [`pi_match_preview`](#pi_match_preview)

### pi_cancel

**Ringkasan:** Membatalkan Invoice Pembelian: jurnal Invoice dibalik, stok yang dibuat PI dikembalikan, qty STT yang ditutupnya dikembalikan ke sisa belum ditagih (qtyInvoiced dan status tagihan STT dihitung ulang, STT.invoiceId pindah ke Invoice aktif lain atau dikosongkan; tautan baris Invoice ke STT tetap sebagai riwayat; stok milik STT tidak terganggu). Ditolak bila Invoice sudah lunas (kecuali Invoice Rp 0, mis. sesudah direvisi ke 0), punya pembayaran teralokasi, atau punya alokasi uang muka aktif, atau punya Retur Pembelian aktif (batalkan returnya dulu), atau asetnya masih terdaftar sebagai aset tetap (batalkan pendaftarannya dulu).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `purchase_invoice` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/purchase/invoices/:id/cancel` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice pembelian (UUID). |
| `allowNegativeStock` | body | `boolean` | tidak | true = tetap membatalkan walau stok yang dibuat invoice lama (tanpa STT) sudah keluar dari gudangnya (stok jadi minus); butuh capability inventory.negative_stock. |
| `negativeStockReason` | body | `string` | tidak | Alasan stok minus; wajib minimal 10 karakter bila allowNegativeStock=true. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal invoice. |

**Contoh pemanggilan**

```json
{
  "tool": "pi_cancel",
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
  "confirm": "Batalkan Invoice Pembelian <id>. Jurnal dan stoknya dibalik"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Reverse Buku Besar Invoice (jurnal Cancelled, saldo akun dibalik, outstanding = 0, outstanding Supplier dihitung ulang); stok yang dibuat PI dibalik beserta nilainya, dan baris Revaluation selisih harga milik PI (landed cost/revisi, termasuk voucher biaya perolehan atas STT Supplier lain) dibalik sebesar nilainya sehingga nilai persediaan turun sebesar selisih itu; jurnal revisi harga PI ini (sejak buku nilai) ikut dibatalkan (jurnal revisi lama tanpa kunci yang masih aktif menolak pembatalan), alokasi biaya perolehannya ditandai batal, sehingga akrual Hutang Belum Tagih yang dibalik Invoice ini kembali; qty STT yang ditutupnya kembali menjadi sisa yang bisa ditagih (status STT Unbilled/Partial). Bila barang item itu sudah keluar sejak nilainya masuk, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay mutasi stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN per mutasi yang dibalik, bertanggal hari pembatalan, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation di dokumen ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama.

**Teks konfirmasi:** Batalkan Invoice Pembelian {id}. Jurnal dan stoknya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: Invoice sudah dibatalkan
- 400: Invoice sudah lunas
- 400: Invoice memiliki pembayaran teralokasi - batalkan pembayaran dulu
- 400: Invoice memiliki alokasi uang muka aktif - batalkan alokasi dulu
- 400 STOCK_INSUFFICIENT: invoice lama (tanpa STT) yang membuat stok sendiri: stok gudangnya tidak cukup untuk dibalik (dicek per gudang)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 409 REVERSAL_NEEDS_TRUE_UP: penyelesaian HPP menyusul lama (antrean COGS backfill) invoice ini tidak bisa dibalik karena barang item itu sudah keluar sesudahnya; nilai persediaan perlu dikoreksi akuntan (koreksi otomatis belum tersedia)
- 409 REVERSAL_NEEDS_TRUE_UP: selisih biaya perolehan Invoice tidak didukung baris Revaluation aktif milik Invoice ini (dari sebelum buku nilai, atau alokasi biaya perolehannya menunjuk mutasi yang bukan miliknya); minta akuntan membuat jurnal koreksi
- 409 PI_LEGACY_REVISION_ACTIVE: Invoice masih punya jurnal revisi harga lama tanpa kunci (dari sebelum buku nilai persediaan) yang belum dibatalkan; tidak dapat dibatalkan otomatis, minta akuntan membuat jurnal koreksi
- 400: alasan stok minus wajib (min 10 karakter)
- 403 NEGATIVE_STOCK_FORBIDDEN: allowNegativeStock tanpa capability inventory.negative_stock (alasan dicek lebih dulu)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan dokumen ini lebih dulu; tidak ada yang dibalik dua kali. Muat ulang lalu periksa statusnya.
- 400: alasan pembatalan maksimal 500 karakter
- 409 TRUE_UP_PRE_BASELINE: mutasi stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai
- 400 PI_HAS_ACTIVE_RETURNS: Invoice punya Retur Pembelian aktif (pesan menyebut nomor RB); batalkan returnya dulu (pret_cancel)
- 400 PI_REVISION_CREDIT_ACTIVE: Invoice punya kredit Supplier aktif dari revisi harga turun; batalkan pembayaran dan alokasi uang muka Invoice ini dulu (kredit yang belum dipakai ikut dilepas)
- 400 PI_LINE_HAS_FIXED_ASSET: aset tetap masih terdaftar dari Invoice ini (pesan menyebut nomor FA); batalkan dulu pendaftarannya (fa_cancel_registration)

**Tool terkait:** [`pay_cancel`](kas-bank.md#pay_cancel), [`vdep_apply_cancel`](#vdep_apply_cancel), [`gr_cancel`](#gr_cancel), [`fa_cancel_registration`](akuntansi.md#fa_cancel_registration)

### pi_create

**Ringkasan:** Membuat Invoice Pembelian dengan harga aktual. Untuk peran tanpa capability approval.bypass (non-Admin) dokumen tidak dibuat: payload diantrekan sebagai ApprovalRequest PurchaseInvoice (HTTP 202) dan baru dibuat saat disetujui. Untuk peran bypass, langsung diposting. Mesin, kendaraan, atau aset tetap lain dibeli lewat baris tanpa barang dengan accountId akun aset tetap (coa_flat rule=purchase_asset_line), boleh ber-PPN tetapi tanpa pphPct; sesudah Invoice diposting, daftarkan asetnya dengan fa_create acquisitionSource=LINK_PI. PPN: di perusahaan PKP tiap baris ber-PPN butuh vatTreatment dari pengguna. Ongkos angkut ber-PPN ditulis sebagai baris, bukan biayaLain (biayaLain tanpa PPN). Baris STT dari PO: sarankan poTerms.vatTreatment dari gr_pending dan sebutkan itu saran dari PO.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `edit`)
- **Handler:** `POST /api/purchase/invoices` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal Invoice (YYYY-MM-DD). |
| `partyId` | body | `string` | ya | ID Supplier. |
| `items` | body | `array<object>` | ya | Baris: itemName, quantity, rate wajib (rate boleh negatif untuk potongan jasa); inventoryItemId, warehouseId, goodsReceiptItemId (tautan STT), timbanganDiterima, discount, taxPct, pphPct, potonganItem opsional. Baris bertaut STT mengambil inventoryItemId, warehouseId dan unit dari STT (boleh dikosongkan; bila diisi harus sama, unit tidak dikonversi: STT kg ditagih dalam kg) dan memilih billingMode (partial = tagihan bertahap, final = tagihan penutup; kosong = final). Satu baris STT boleh ditagih beberapa Invoice selama masih punya sisa (lihat gr_pending). Baris tanpa barang dan tanpa STT wajib accountId (akun beban/biaya dibayar dimuka), kecuali ditandai isLandedCost. Baris isLandedCost boleh memilih landedTargets (baris STT Supplier lain, lihat gr_landed_targets) + landedBasis DPP/QTY: biaya itu menambah nilai batch STT tujuan, bukan baris STT Invoice ini. |
| `items[].itemName` | body | `string` | ya |  |
| `items[].itemType` | body | enum: `product`, `service` | tidak |  |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak | multi-warehouse: source for SI, destination for PI |
| `items[].serviceItemId` | body | `uuid` | tidak |  |
| `items[].accountId` | body | `uuid` | tidak | Wajib untuk baris tanpa inventoryItemId dan tanpa goodsReceiptItemId (jasa, atau barang bernama bebas) kecuali isLandedCost: akun beban atau biaya dibayar dimuka (coa_flat rule=purchase_line), atau akun aset tetap bila barisnya membeli aset (rule=purchase_asset_line). Diabaikan untuk baris berbarang/STT. |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak |  |
| `items[].discount` | body | `number` | tidak | persen diskon per baris |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris. Kosong = tarif baris PO asalnya, selain itu menurut status PPN barang; 0 = tanpa PPN. |
| `items[].vatTreatment` | body | enum: `CREDITABLE`, `NON_CREDITABLE`, `SHARED` | tidak | PPN masukan baris ini: CREDITABLE = dikreditkan (ke PPN Masukan 1.5.3), NON_CREDITABLE = tidak dikreditkan (masuk harga barang), SHARED = dipakai bersama (sebagian menurut persentase di Pengaturan > Perusahaan). Wajib bila perusahaan PKP di tanggal dokumen dan baris ber-PPN. Selalu tanyakan ke pengguna, jangan dipilih sendiri; di luar itu kosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris |
| `items[].description` | body | `string` | tidak |  |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | From-DO line: skip stock-out (DO already did); COGS is the value of the DO movement. |
| `items[].sourceMovementId` | body | `uuid` | tidak | the sales line for Phase 6 "loaded margin" reports. |
| `items[].rate` | body | `number` | ya | (mis. potongan jasa angkutan Supplier pakai armada perusahaan). |
| `items[].kualitas` | body | `string` | tidak |  |
| `items[].refaksi` | body | `number` | tidak |  |
| `items[].timbanganTruk` | body | `number` | tidak |  |
| `items[].timbanganDiterima` | body | `number` | tidak |  |
| `items[].nomorMobil` | body | `string` | tidak |  |
| `items[].potonganItem` | body | `number` | tidak |  |
| `items[].goodsReceiptItemId` | body | `uuid` | tidak | (STT yang sudah create). PI hanya post AP + variance harga. |
| `items[].billingMode` | body | enum: `partial`, `final` | tidak | Hanya untuk baris bertaut STT: partial = tagihan bertahap (qty fisik yang ditagih, tanpa refaksi; baris STT tetap punya sisa kecuali qty = sisa), final = tagihan penutup (menutup seluruh sisa baris STT, refaksi boleh). Kosong = final (perilaku lama). Selalu kirim pilihan ini untuk baris STT. |
| `items[].isLandedCost` | body | `boolean` | tidak | Baris tanpa barang dan tanpa STT yang merupakan biaya perolehan (mis. ongkos angkut): tidak memakai accountId. Tanpa landedTargets disebar ke baris STT Invoice yang sama menurut DPP (butuh baris STT); dengan landedTargets disebar ke baris STT pilihan dari Supplier mana pun. Tidak boleh pada baris berbarang/STT. |
| `items[].landedTargets` | body | `array<object>` | tidak | Hanya untuk baris isLandedCost: baris STT tujuan [{ goodsReceiptItemId }] dari Supplier mana pun (cari dengan gr_landed_targets), maks 200, tanpa duplikat. STT harus Submitted, bukan titipan Customer, bukan legacy, diterima pada atau sebelum tanggal Invoice, dan bukan baris STT yang ditagih Invoice ini. Invoice boleh tanpa baris STT sendiri (voucher transporter). |
| `items[].landedBasis` | body | enum: `DPP`, `QTY` | tidak | Dasar pembagian landedTargets: DPP (bawaan, qty x biaya STT) atau QTY (qty fisik STT). Hanya bersama landedTargets. |
| `dueDate` | body | `date` | tidak | Tanggal jatuh tempo (opsional); sebelum tanggal Invoice ditolak DATE_ORDER_INVALID. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `terms` | body | `string` | tidak | Termin/syarat pembayaran (opsional). |
| `taxPct` | body | `number` | tidak | PPN % tingkat header. |
| `biayaLain` | body | `number` | tidak | Biaya lain tingkat header (boleh negatif = potongan tagihan). Tanpa biayaLainAccountId: biaya perolehan yang disebar ke baris STT menurut DPP (butuh baris STT). |
| `biayaLainAccountId` | body | `uuid` | tidak | Akun beban/biaya dibayar dimuka untuk biayaLain (coa_flat rule=purchase_line). Wajib bila biayaLain diisi dan Invoice tanpa baris STT; bila diisi, biayaLain diposting ke akun ini dan tidak disebar. |
| `potongan` | body | `number` | tidak | Cache jumlah potonganItem per baris; sebaiknya tidak dikirim. Bila dikirim (> 0) wajib sama dengan jumlah potonganItem (toleransi 0,01), kalau tidak ditolak 400. Tidak pernah dikurangkan lagi dari total. |
| `matchOverrideReason` | body | `string` | tidak | Alasan (minimal 10 karakter, maks. 500) bila Invoice melanggar aturan lunak pencocokan: harga bersih baris di atas harga PO bersih + 2%, atau baris PO tertagih melebihi qty PO bersama Invoice aktif lain (lihat pi_match_preview). Wajib untuk peran bypass bila ada pelanggaran; disimpan di Invoice dan jejak audit. Untuk peran non-bypass diabaikan saat disetujui: catatan penyetuju yang menjadi alasan. |

**Contoh pemanggilan**

```json
{
  "tool": "pi_create",
  "args": {
    "date": "2026-01-31",
    "partyId": "<id>",
    "items": [
      {
        "itemName": "<itemName>",
        "quantity": 1,
        "rate": 1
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
  "confirm": "Buat Invoice Pembelian dari <id> tanggal 31 Jan 2026, 1 baris"
}
```

**Isi hasil:** Bypass: PI yang dibuat (HTTP 201). Non-bypass: { pendingApproval: true, request, message } (HTTP 202).

**Efek pembukuan/stok:** Cabang non-bypass: tidak ada efek jurnal/stok sampai disetujui (ApprovalRequest Pending, notifikasi ke Admin). Cabang bypass: CR Hutang Usaha (2.1.1) @ grand total. PPN Masukan yang dikreditkan: DR PPN Masukan (peran TAX_INPUT, bawaan 1.5.3); sisanya tetap di nilai barang. Baris jasa/biaya tanpa barang dan tanpa STT: DR akun barisnya (akun beban, biaya dibayar dimuka, atau aset tetap; negatif = CR, kecuali jumlah baris per akun aset tetap), tidak pernah ke Persediaan; biayaLain dengan biayaLainAccountId: DR/CR akun itu. Baris isLandedCost dan biayaLain tanpa akun = biaya perolehan, disebar ke baris STT menurut DPP (harga x qty setelah diskon − potongan, tanpa PPN/PPh), sisa pembulatan ke baris STT terakhir; porsinya tersimpan per baris (landedShare). Baris isLandedCost dengan landedTargets (voucher biaya perolehan lintas Supplier) disebar ke baris STT tujuan dari Supplier mana pun menurut landedBasis (DPP = qty x biaya STT, atau QTY): per item tujuan, porsi barang yang masih di stok menjadi baris Revaluation PurchaseLandedCost atas mutasi STT tujuan (DR Persediaan item; biaya batch = nilai buku), porsi barang yang sudah keluar DR Selisih Harga Pembelian (5.11), tidak pernah ke HPP; Hutang Belum Tagih Supplier STT tujuan tidak tersentuh, hutang ke Supplier Invoice ini; tercatat di alokasi biaya perolehan Invoice (basis DPP/QTY). STT tujuan tidak bisa dibatalkan selama voucher aktif, dan Invoice voucher tidak bisa direvisi harganya. Baris tertaut STT (goodsReceiptItemId): stok tidak dibuat ulang; DR Hutang Belum Tagih (akun terpetakan ACCRUED_PAYABLE) sebesar akrual yang dibalik baris itu: billingMode partial = round(qty tagih x biaya STT, 2) dan baris STT tetap punya sisa; final (atau kosong) = sisa akrual baris STT (akrual penuh − yang sudah dibalik Invoice aktif lain − yang dibalik retur STT), sehingga Hutang Belum Tagih baris itu habis tanpa sisa sen, refaksi termasuk. Selisih harga (nilai baris + porsi biaya perolehan − akrual yang dibalik) dibagi per item atas semua baris STT item itu sekaligus, dasar qty yang ditutup, batas stok item saat itu: porsi barang yang masih di stok menjadi baris Revaluation di buku nilai persediaan (mutasi STT tidak ditimpa) DR/CR Persediaan; porsi barang yang sudah keluar, penurunan melebihi nilai stok, atau stok minus DR/CR Selisih Harga Pembelian (akun terpetakan PURCHASE_PRICE_VARIANCE, bawaan 5.11), tidak pernah ke HPP. Qty yang ditutup (receiptQtyCovered) menambah qtyInvoiced baris STT; status tagihan STT menjadi Partial atau Billed; STT.invoiceId = Invoice aktif pertama (tampilan saja). Baris item persediaan tanpa STT ditolak (stok masuk lewat STT). Tidak ada efek posting dari aturan lunak pencocokan: harga di atas harga PO bersih + 2% atau baris PO tertagih melebihi qty PO (termasuk Invoice aktif lain) hanya butuh matchOverrideReason (bypass) atau catatan penyetuju (non-bypass); hasil pencocokan dan alasannya disimpan di Invoice (matchStatus, matchOverrideReason, matchOverrideBy). Harga di bawah PO hanya ditandai

**Teks konfirmasi:** Buat Invoice Pembelian dari {partyId}[ tanggal {date}], {items} baris

**Prasyarat**

- Supplier aktif
- Periode fiskal terbuka
- STT yang ditautkan belum dibatalkan, bukan STT backfill legacy, dan baris STT-nya masih punya sisa yang belum ditagih (gr_pending)
- Baris bertaut STT memakai barang, gudang dan satuan STT; qty tidak melebihi sisa STT yang belum ditagih
- Baris jasa/biaya tanpa barang dan tanpa STT punya accountId (akun beban atau biaya dibayar dimuka) atau isLandedCost; biayaLain tanpa baris STT punya biayaLainAccountId
- Harga di atas harga PO bersih + 2% atau qty PO tertagih melebihi pesanan: peran bypass mengisi matchOverrideReason; peran non-bypass masuk antrean dan penyetuju wajib mengisi catatan (minimal 10 karakter)
- Baris isLandedCost dengan landedTargets: tiap baris STT tujuan Submitted, bukan titipan Customer, bukan STT legacy, diterima pada atau sebelum tanggal Invoice, dan tidak ditagih Invoice ini (gr_landed_targets)

**Error umum**

- 400: STT sudah dibatalkan / barang titipan / Supplier berbeda
- 400 PI_RECEIPT_LINE_BILLED: baris STT sudah tidak punya sisa yang bisa ditagih (sudah ditagih penuh atau ditutup tagihan penutup)
- 400 PI_PARTIAL_REFAKSI: refaksi pada baris billingMode partial; refaksi hanya pada tagihan penutup
- 400 PI_RECEIPT_LEGACY_BACKFILL: baris dari STT backfill otomatis Invoice lama; tidak bisa ditagih lagi
- 400 PI_LINE_STT_MISMATCH: barang, gudang atau satuan baris bertaut STT berbeda dari STT (kosongkan agar diambil dari STT), atau baris STT tidak ditemukan; juga dicek sebelum diantrekan
- 400 PI_QTY_OVER_RECEIPT: qty baris (timbanganDiterima bila diisi) melebihi sisa baris STT yang belum ditagih; juga dicek sebelum diantrekan dan saat diajukan ulang
- 400 PI_MATCH_OVERRIDE_REQUIRED: harga bersih baris di atas harga PO bersih + 2%, atau baris PO tertagih melebihi qty PO bersama Invoice aktif lain, tanpa matchOverrideReason minimal 10 karakter (peran bypass)
- 400 PI_MATCH_APPROVAL_NOTE_REQUIRED: saat menyetujui Invoice antrean dengan pelanggaran yang sama, catatan persetujuan kosong atau kurang dari 10 karakter; pengajuan tetap Pending
- 400 PI_LINE_ACCOUNT_REQUIRED: baris tanpa barang dan tanpa STT tidak punya accountId dan tidak ditandai isLandedCost; juga dicek sebelum diantrekan dan saat diajukan ulang
- 400 PI_LANDED_COST_NO_RECEIPT: baris isLandedCost tanpa landedTargets, atau biayaLain tanpa biayaLainAccountId, pada Invoice tanpa baris STT
- 400 PI_LANDED_TARGET_INVALID: landedTargets pada baris yang bukan isLandedCost, satu baris STT dipilih dua kali, atau baris STT tujuan tidak ditemukan / STT tidak Submitted / titipan Customer / STT legacy / ditagih Invoice ini sendiri; juga dicek sebelum diantrekan dan saat diajukan ulang
- 400 PI_LANDED_TARGET_AFTER_INVOICE: STT tujuan diterima sesudah tanggal Invoice
- 400 PI_LANDED_COST_LINE_INVALID: isLandedCost pada baris berbarang atau bertaut STT
- 400 PI_LANDED_COST_NO_BASIS: ada biaya perolehan tetapi baris STT tidak punya DPP sebagai dasar pembagian
- 400 ACCOUNT_MAPPING_MISSING / ACCOUNT_GROUP / ACCOUNT_INACTIVE: ada selisih harga untuk barang yang sudah keluar, tetapi akun sistem Selisih Harga Pembelian (PURCHASE_PRICE_VARIANCE) belum dipetakan, berupa akun grup, atau nonaktif
- 400 ACCOUNT_ROOT_TYPE / ACCOUNT_CONTROL / ACCOUNT_GROUP / ACCOUNT_INACTIVE / ACCOUNT_NOT_FOUND / PURCHASE_LINE_INVENTORY: accountId bukan akun beban/biaya dibayar dimuka/aset tetap yang aktif dan rinci, atau biayaLainAccountId bukan akun beban/biaya dibayar dimuka (untuk biayaLain aset tetap ditolak); pajak, akun kontrol, kelompok Persediaan, dan akun aset yang belum dipetakan di Akun Sistem ditolak. Pilih dari coa_flat rule=purchase_line, atau rule=purchase_asset_line untuk baris aset
- 400 PI_ASSET_LINE_TAX: baris di akun aset tetap memakai pphPct; bila PPh dipotong, akuntan mencatat pembeliannya dengan jurnal (je_create), lalu fa_create LINK_JOURNAL
- 400 PI_ASSET_LINE_NEGATIVE: jumlah baris di satu akun aset tetap negatif; potongan harga aset dicatat di Invoice pembelian asetnya atau di akun beban
- 400: potongan header tidak sama dengan jumlah potonganItem per baris (isi potongan di baris item)
- 202: menunggu persetujuan (bukan error); amount pengajuan = grand total invoice (Σ harga akhir baris + biayaLain)
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 PARTY_TYPE_MISMATCH: mitra bertipe Customer tidak punya sisi Hutang; Invoice pembelian hanya untuk Supplier atau Both
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 VAT_TREATMENT_REQUIRED: baris ber-PPN di perusahaan PKP tanpa vatTreatment; tanyakan ke pengguna per baris, lalu kirim lagi
- 400 VAT_SHARE_NOT_SET / VAT_DEFAULT_NOT_SET: persentase PPN bersama atau tarif PPN umum belum diisi; orang mengisinya di Pengaturan > Perusahaan. Jangan diulang
- 400 VAT_CREDIT_NOT_PKP: PPN tidak bisa dikreditkan karena perusahaan tidak PKP di tanggal dokumen; kosongkan vatTreatment, PPN masuk harga barang
- 400 VAT_CREDIT_NEGATIVE: baris potongan (negatif) ber-PPN tidak bisa dikreditkan; turunkan harga atau pakai diskon di baris barangnya
- 400 ITEM_CONSIGNED: barang titipan Customer tidak bisa dibeli atau ditagih

**Tool terkait:** [`gr_pending`](#gr_pending), [`pi_match_preview`](#pi_match_preview), [`pay_record`](kas-bank.md#pay_record), [`pi_cancel`](#pi_cancel), [`gr_landed_targets`](#gr_landed_targets), [`fa_create`](akuntansi.md#fa_create)

### pi_get

**Ringkasan:** Detail satu Invoice Pembelian: Supplier, baris (dengan STT asal per baris), alokasi pembayaran, aplikasi uang muka Supplier, retur, ringkasan three-way match PO-STT-faktur, riwayat revisi harga, alokasi biaya perolehan ke baris STT (termasuk STT Supplier lain), dan baris aset tetap beserta aset yang sudah didaftarkan darinya. Uang yang dibayar dihitung dari alokasi pembayaran dan uang muka, bukan dari grandTotal - outstanding: retur dan pembatalan juga menurunkan outstanding.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `view`)
- **Handler:** `GET /api/purchase/invoices/:id` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice pembelian (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "pi_get",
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
  "data": "<PI + items(goodsReceiptItem; amount per baris sudah termasuk PPN, PPh dan potongan; vatTre>"
}
```

**Isi hasil:** PI + items(goodsReceiptItem; amount per baris sudah termasuk PPN, PPh dan potongan; vatTreatment dan vatCredited = bagian PPN yang dikreditkan ke 1.5.3, null = Invoice lama, PPN di nilai barang), taxSummary {subtotal (sebelum pajak), ppn, pph}, depositApplications, paymentAllocations, purchaseReturns[] {id, returnNumber, date, status, apReducedAmount (mengurangi hutang Invoice ini), creditCreatedAmount (menjadi saldo Supplier)}, match (ringkasan three-way match, bisa null), revisions (riwayat revisi harga urut seq: reason, totalDelta, lines, status Active/Cancelled, isLegacy, journalEntry.entryNumber, user.fullName), landedAllocations (alokasi biaya perolehan per baris Invoice dan baris STT tujuan, termasuk yang dibatalkan: basis DPP/QTY, basisValue, amount, isCancelled, revision.seq bila dari revisi, goodsReceiptItem{itemName,quantity,unit,goodsReceipt{sttNumber,date,supplier}}), fixedAssets{accounts[{accountId,accountNumber,name,itemNames,booked,registered,left (yang masih bisa didaftarkan lewat fa_create LINK_PI)}],assets[{id,assetNumber,name,acquisitionCost,status}]}.

**Error umum**

- 404: Invoice tidak ditemukan

**Tool terkait:** [`pi_list`](#pi_list), [`pi_cancel`](#pi_cancel), [`pi_revise_price`](#pi_revise_price)

### pi_list

**Ringkasan:** Daftar Invoice Pembelian (PI) dengan paging. Filter status, Supplier, tanggal, dan pencarian nomor Invoice/Supplier. Mengembalikan item per Invoice.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `view`)
- **Handler:** `GET /api/purchase/invoices` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 50, maksimum 500). |
| `status` | query | enum: `Draft`, `Submitted`, `Paid`, `PartiallyPaid`, `Overdue`, `Cancelled` | tidak | Status Invoice. |
| `partyId` | query | `string` | tidak | ID Supplier. |
| `startDate` | query | `date` | tidak | Tanggal Invoice dari (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal Invoice sampai (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor Invoice atau nama Supplier. |
| `sort` | query | `string` | tidak | date, dueDate, invoiceNumber, supplier, grandTotal, outstanding; awalan - = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "pi_list",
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
  "data": "<{ data: PI[] (+ supplier, items, returnedAmount = bagian yang selesai lewat retur, bukan d>"
}
```

**Isi hasil:** { data: PI[] (+ supplier, items, returnedAmount = bagian yang selesai lewat retur, bukan dibayar), total, page, limit }.

**Error umum**

- 400: status Invoice/format tanggal tidak dikenal

**Tool terkait:** [`pi_summary`](#pi_summary), [`pi_get`](#pi_get), [`pay_record`](kas-bank.md#pay_record)

### pi_match_preview

**Ringkasan:** Pratinjau three-way match (PO - STT - Invoice) untuk baris Invoice yang belum disimpan; tidak menyimpan apa pun. Over-billing dihitung per baris PO bersama qty Invoice aktif lain (otherBilledQty). Aturan keras berlaku saat pi_create: barang, gudang dan satuan baris bertaut STT harus sama dengan STT, dan qty tidak boleh melebihi sisa STT yang belum ditagih (400 PI_LINE_STT_MISMATCH / PI_QTY_OVER_RECEIPT; baris tanpa sisa 400 PI_RECEIPT_LINE_BILLED). Kirim billingMode per baris STT seperti pi_create (partial = tagihan bertahap, final = penutup). Aturan lunak: harga bersih di atas harga PO bersih + 2% atau baris PO tertagih melebihi qty PO (overOrderedQty) butuh matchOverrideReason (peran bypass, 400 PI_MATCH_OVERRIDE_REQUIRED) atau catatan penyetuju (non-bypass); harga di bawah PO dan qty di bawah sisa STT hanya ditandai. receiptQty = sisa baris STT yang belum ditagih (qty STT − qty Invoice aktif lain − retur STT), jadi tagihan penutup sebesar sisa itu Sesuai. Baris PO tanpa harga bersih positif tidak dibandingkan harganya; baris STT yang satuannya beda dengan baris PO-nya (STT lama) hanya dicocokkan dengan STT.

- **Risk:** `read`, dijalankan langsung (POST murni baca)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `view`)
- **Handler:** `POST /api/purchase/invoices/match-preview` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `items` | body | `array<object>` | ya | Baris Invoice: quantity, rate wajib; itemName, unit, timbanganDiterima, discount, taxPct (isi supaya PPN dibandingkan dengan PO), potonganItem, goodsReceiptItemId, billingMode opsional (maksimum 500). billingMode sama dengan pi_create: baris partial dengan qty di bawah sisa STT tidak ditandai selisih qty. Harga yang dibandingkan dengan PO = DPP per qty dibayar (harga setelah diskon dikurangi potonganItem/qty). |
| `items[].itemName` | body | `string` | tidak |  |
| `items[].unit` | body | `string` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].timbanganDiterima` | body | `number` | tidak |  |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak |  |
| `items[].taxPct` | body | `number` | tidak |  |
| `items[].potonganItem` | body | `number` | tidak |  |
| `items[].goodsReceiptItemId` | body | `uuid` | tidak |  |
| `items[].billingMode` | body | enum: `partial`, `final` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "pi_match_preview",
  "args": {
    "items": [
      {
        "quantity": 1,
        "rate": 1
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
  "data": "<Hasil pencocokan per baris (selisih kuantitas/harga/PPN terhadap PO dan STT; status tax = >"
}
```

**Isi hasil:** Hasil pencocokan per baris (selisih kuantitas/harga/PPN terhadap PO dan STT; status tax = hanya PPN yang beda, taxDiffPct = selisih PPN dalam poin persen, tidak butuh alasan; qty PO yang sudah ditagih Invoice lain dan kelebihannya).

**Tool terkait:** [`pi_create`](#pi_create), [`gr_pending`](#gr_pending)

### pi_revise_preview

**Ringkasan:** Pratinjau revisi harga Invoice Pembelian tanpa menyimpan apa pun: revisi sungguhan (kunci, cek, pembulatan yang sama dengan pi_revise_price) dijalankan dalam transaksi yang dibatalkan, jadi angkanya persis yang akan diposting saat ini. Mengembalikan selisih total, porsi ke Persediaan (stok), ke Selisih Harga Pembelian (5.11) dan ke akun baris jasa, porsi revisi turun yang akan menjadi kredit Supplier, grand total dan sisa hutang baru, serta syarat lama/baru per baris. Tidak pernah mengantrekan persetujuan. Penolakan sama dengan pi_revise_price (mis. PI_REVISE_LANDED_EXTERNAL, PI_REVISE_AMOUNT_DRIFT).

- **Risk:** `read`, dijalankan langsung (POST murni baca)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `edit`)
- **Catatan akses:** POST di bawah izin modul purchase_invoice, jadi butuh izin ubah walau hanya membaca.
- **Handler:** `POST /api/purchase/invoices/:id/revise-price/preview` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice pembelian (UUID). |
| `lines` | body | `array<object>` | ya | Daftar { itemId (ID baris PI), newRate (harga baru per unit), opsional discount (% 0-100), taxPct (PPN % 0-100), pphPct (PPh % 0-100), potonganItem (rupiah) }, minimal satu; field yang tidak dikirim memakai nilai tersimpan. |
| `lines[].itemId` | body | `uuid` | ya |  |
| `lines[].newRate` | body | `number` | ya |  |
| `lines[].discount` | body | `number` | tidak |  |
| `lines[].taxPct` | body | `number` | tidak |  |
| `lines[].vatTreatment` | body | enum: `CREDITABLE`, `NON_CREDITABLE`, `SHARED` | tidak | PPN masukan baris ini: CREDITABLE = dikreditkan (ke PPN Masukan 1.5.3), NON_CREDITABLE = tidak dikreditkan (masuk harga barang), SHARED = dipakai bersama (sebagian menurut persentase di Pengaturan > Perusahaan). Wajib bila perusahaan PKP di tanggal dokumen dan baris ber-PPN. Selalu tanyakan ke pengguna, jangan dipilih sendiri; di luar itu kosongkan. Tidak dikirim = tetap. |
| `lines[].pphPct` | body | `number` | tidak |  |
| `lines[].potonganItem` | body | `number` | tidak |  |
| `reason` | body | `string` | tidak | Opsional, maksimal 500 karakter; hanya menamai jurnal pratinjau, tidak mengubah angka. |

**Contoh pemanggilan**

```json
{
  "tool": "pi_revise_preview",
  "args": {
    "id": "<id>",
    "lines": [
      {
        "itemId": "00000000-0000-0000-0000-000000000000",
        "newRate": 1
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
  "data": "<{ seq, entryNumber (nomor JV-<noPI>-REV-<n> yang akan dipakai, null bila tidak ada jurnal)>"
}
```

**Isi hasil:** { seq, entryNumber (nomor JV-<noPI>-REV-<n> yang akan dipakai, null bila tidak ada jurnal), totalDelta, toStock, toVariance, toLineAccounts, toInputVat (perubahan PPN Masukan 1.5.3; totalDelta = toInputVat + bagian lain), toCredit (kredit Supplier yang akan dibuat, 0.00 bila tidak ada), creditPaymentNumber (nomor PAY yang akan dipakai, atau null), grandTotal, outstanding, lines[] { itemId, itemName, old, new (rate, discount, taxPct, pphPct, potonganItem, amount), delta } }.

**Tool terkait:** [`pi_revise_price`](#pi_revise_price), [`pi_get`](#pi_get)

### pi_revise_price

**Ringkasan:** Merevisi harga baris Invoice Pembelian yang sudah diposting (Supplier mengoreksi harga): harga, dan opsional diskon, PPN %, perlakuan PPN Masukan, PPh % dan potongan per baris; qty tidak bisa direvisi, begitu juga harga baris aset tetap. Nilai baris dihitung ulang penuh dengan rumus Invoice. Selisih dipecah: porsi barang masih di stok masuk ke Persediaan, porsi yang sudah keluar masuk ke akun Selisih Harga Pembelian (terpetakan di Akun Sistem, bawaan 5.11). Untuk peran non-bypass hanya mengantrekan ApprovalRequest PurchaseInvoiceRevisePrice (HTTP 202) dengan pratinjau selisih; persetujuan memposting hanya bila hasilnya sama. Kosong pada vatTreatment = perlakuan tersimpan; mengubahnya hanya atas pilihan pengguna.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `edit`)
- **Handler:** `POST /api/purchase/invoices/:id/revise-price` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice pembelian (UUID). |
| `lines` | body | `array<object>` | ya | Daftar { itemId (ID baris PI), newRate (harga baru per unit), opsional discount (% 0-100), taxPct (PPN % 0-100), pphPct (PPh % 0-100), potonganItem (rupiah) }, minimal satu; field yang tidak dikirim memakai nilai tersimpan. |
| `lines[].itemId` | body | `uuid` | ya |  |
| `lines[].newRate` | body | `number` | ya |  |
| `lines[].discount` | body | `number` | tidak |  |
| `lines[].taxPct` | body | `number` | tidak |  |
| `lines[].vatTreatment` | body | enum: `CREDITABLE`, `NON_CREDITABLE`, `SHARED` | tidak | PPN masukan baris ini: CREDITABLE = dikreditkan (ke PPN Masukan 1.5.3), NON_CREDITABLE = tidak dikreditkan (masuk harga barang), SHARED = dipakai bersama (sebagian menurut persentase di Pengaturan > Perusahaan). Wajib bila perusahaan PKP di tanggal dokumen dan baris ber-PPN. Selalu tanyakan ke pengguna, jangan dipilih sendiri; di luar itu kosongkan. Tidak dikirim = tetap. |
| `lines[].pphPct` | body | `number` | tidak |  |
| `lines[].potonganItem` | body | `number` | tidak |  |
| `reason` | body | `string` | ya | Alasan revisi, 10-500 karakter. |
| `previewTotalDelta` | body | `number` | tidak | Opsional: selisih total yang diharapkan (pratinjau). Bila dikirim, revisi ditolak REVISION_PREVIEW_CHANGED kalau hasil hitung beda lebih dari Rp 0,01. Antrean persetujuan mengisinya sendiri. |
| `previewToCredit` | body | `number` | tidak | Opsional: porsi kredit Supplier yang diharapkan (toCredit pratinjau, >= 0). Bila dikirim, revisi ditolak REVISION_PREVIEW_CHANGED kalau kredit hasil hitung beda lebih dari Rp 0,01 (sisa hutang berubah sejak pratinjau). Antrean persetujuan mengisinya sendiri. |

**Contoh pemanggilan**

```json
{
  "tool": "pi_revise_price",
  "args": {
    "id": "<id>",
    "lines": [
      {
        "itemId": "00000000-0000-0000-0000-000000000000",
        "newRate": 1
      }
    ],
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
  "confirm": "Revisi harga Invoice Pembelian <id>, 1 baris"
}
```

**Isi hasil:** Bypass: Invoice sesudah revisi + `revision` { seq, entryNumber JV-<noPI>-REV-<n>, totalDelta, toStock, toVariance, toLineAccounts, toInputVat (perubahan PPN Masukan 1.5.3), toCredit (porsi revisi turun yang menjadi kredit Supplier, 0.00 bila tidak ada), creditPaymentNumber (nomor PAY kredit itu atau null), grandTotal, outstanding, lines }. Non-bypass: permintaan persetujuan (HTTP 202, amount = total Invoice baru menurut pratinjau; payload menyimpan previewTotalDelta, previewToCredit dan previewLines per baris).

**Efek pembukuan/stok:** Cabang bypass: nilai baru tiap baris yang direvisi dihitung ulang (harga x qty x (1 - diskon), + PPN - PPh - potongan); delta = nilai baru - nilai lama (porsi biaya perolehan baris STT tetap seperti saat posting, kecuali baris biaya perolehan yang direvisi: selisih nilainya dibagi ke baris STT menurut DPP sesudah revisi dan menjadi bagian delta baris STT itu). Baris barang dibagi per item dengan dasar qty STT yang ditutup baris itu (baris barang Invoice lama tanpa STT: qty barisnya, menyesuaikan mutasi stok masuk Invoice itu) dan batas stok item saat ini; harga naik: CR Hutang Usaha (akun terpetakan, ber-Supplier) / DR Persediaan (porsi stok, lewat baris Revaluation buku nilai) + DR Selisih Harga Pembelian (akun terpetakan, bawaan 5.11; porsi sudah keluar); harga turun kebalikannya (penurunan melebihi nilai stok ke Selisih Harga Pembelian). Tidak ada yang ke HPP. Baris jasa/biaya tanpa barang: delta ke akun barisnya bila akun itu akun beban/biaya dibayar dimuka (aturan baris Invoice pembelian), selain itu (mis. baris lama berakun Persediaan) ke Selisih Harga Pembelian. Satu jurnal JV-<noPI>-REV-<n> bertanggal hari revisi; grand total dan sisa hutang Invoice ikut berubah, status diturunkan dari sisa hutang (Paid yang naik menjadi PartiallyPaid); revisi tercatat di riwayat revisi Invoice. Revisi turun melebihi sisa hutang: Hutang Usaha didebit sebesar sisa hutang (sisa hutang menjadi 0, Paid) dan sisanya DR Uang Muka Pembelian (akun VENDOR_DEPOSIT terpetakan, ber-Supplier) di jurnal yang sama, menjadi kredit Supplier: Payment VendorDeposit bernomor PAY sendiri tanpa jurnal (saldo uang muka Supplier naik) milik revisi itu, plus baris alokasi negatif kredit itu di Invoice (jumlah alokasi aktif = grand total - sisa hutang). Kredit bisa dipakai di Invoice lain (vdep_apply) atau di-refund; tidak bisa dibatalkan dari menu uang muka. Batal Pay/aplikasi uang muka atas Invoice ini melepas dari kredit yang belum dipakai hanya bagian yang membuat sisa hutang melebihi grand total (jurnal JV-<noPI>-REV-<n>-REL: DR Hutang Usaha / CR Uang Muka Pembelian). Pembagian selisih baris biaya perolehan per baris STT tercatat di alokasi biaya perolehan Invoice. Jurnal dan riwayat revisi ikut dibatalkan bila PI dibatalkan. Cabang non-bypass: tidak ada efek sampai permintaan disetujui (satu permintaan Pending per PI); saat diajukan revisi dihitung dalam transaksi yang dibatalkan (pratinjau) dan selisih serta porsi kredit Supplier-nya disimpan, saat disetujui hasil (selisih atau kredit) yang beda lebih dari Rp 0,01 ditolak. Perubahan PPN yang dikreditkan masuk ke PPN Masukan (peran TAX_INPUT, bawaan 1.5.3), bukan ke Persediaan atau Selisih Harga Pembelian.

**Teks konfirmasi:** Revisi harga Invoice Pembelian {id}[, {lines} baris]

**Prasyarat**

- PI berstatus Submitted/Paid (belum dibatalkan)
- Tidak ada permintaan revisi Pending untuk PI yang sama
- Tahun buku untuk tanggal revisi (hari ini) ada dan terbuka; jurnal revisi masuk tahun buku tanggal itu, invoice dari tahun tertutup tetap boleh direvisi.

**Error umum**

- 409: sudah ada pengajuan Pending untuk dokumen ini
- 400: alasan minimal 10 karakter
- 400 PERIOD_CLOSED: tahun buku tanggal revisi (hari ini) sudah ditutup
- 400 FISCAL_YEAR_MISSING: tahun buku untuk tanggal revisi belum dibuat
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 ACCOUNT_MAPPING_MISSING: akun sistem Hutang Usaha (AP) atau Selisih Harga Pembelian (PURCHASE_PRICE_VARIANCE) belum dipetakan
- 400 ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun terpetakan Selisih Harga Pembelian (PURCHASE_PRICE_VARIANCE) berupa akun grup atau nonaktif
- 400 PI_REVISE_LANDED_NO_RECEIPT: baris biaya perolehan (isLandedCost) di Invoice lama yang barangnya tidak semua dari STT (Invoice memasukkan barang sendiri, atau tanpa baris STT); batalkan Invoice lalu buat ulang
- 400 PI_REVISE_LANDED_EXTERNAL: Invoice membagi biaya perolehan ke STT Supplier lain (voucher lintas Supplier, landedTargets); tidak bisa direvisi, batalkan Invoice lalu buat ulang; juga dicek sebelum diantrekan
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PI_REVISE_NO_RECEIPT_MOVEMENT: baris barang Invoice lama tanpa STT yang mutasi stok masuknya tidak ada; minta akuntan membuat jurnal koreksi
- 400 PI_REVISE_AMOUNT_DRIFT: nilai tersimpan baris yang direvisi tidak sama dengan hitungan syaratnya sendiri (sisa revisi harga versi lama tanpa PPN/PPh/diskon); minta akuntan membuat jurnal koreksi
- 400 REVISION_PREVIEW_CHANGED: hasil revisi berbeda dari pratinjau (previewTotalDelta, atau porsi kredit Supplier previewToCredit karena sisa hutang berubah) yang dikirim atau yang dilihat penyetuju; ajukan ulang
- 400 REVISION_PREVIEW_MISSING: saat disetujui, pengajuan revisi lama tanpa pratinjau tersimpan; tolak lalu ajukan ulang
- 400 PARTY_TYPE_MISMATCH: pihak Invoice bukan Supplier untuk baris Hutang Usaha
- 400 PI_HAS_ACTIVE_RETURNS: Invoice punya Retur Pembelian aktif; harganya tidak bisa direvisi sebelum returnya dibatalkan (pret_cancel)
- 400 PI_LINE_HAS_FIXED_ASSET: harga baris aset yang direvisi sudah terdaftar sebagai aset tetap (pesan menyebut nomor FA); batalkan pendaftarannya (fa_cancel_registration), lalu batalkan Invoice (pi_cancel) dan buat ulang
- 400 PI_ASSET_LINE_NOT_REVISABLE: baris di akun aset tetap tidak bisa direvisi harganya walau asetnya belum didaftarkan; batalkan Invoice lalu buat ulang. Bila periodenya sudah ditutup: kenaikan di Invoice baru pada akun aset (aset tambahan), penurunan di Invoice baru pada akun beban
- 400 PI_REVISE_VAT_OLD_LINE: baris Invoice dari sebelum status pajak diisi tidak bisa diubah menjadi dikreditkan; batalkan Invoice lalu buat ulang
- 400 VAT_TREATMENT_REQUIRED: baris ber-PPN di perusahaan PKP tanpa vatTreatment; tanyakan ke pengguna per baris, lalu kirim lagi
- 400 VAT_SHARE_NOT_SET / VAT_DEFAULT_NOT_SET: persentase PPN bersama atau tarif PPN umum belum diisi; orang mengisinya di Pengaturan > Perusahaan. Jangan diulang
- 400 VAT_CREDIT_NOT_PKP: PPN tidak bisa dikreditkan karena perusahaan tidak PKP di tanggal dokumen; kosongkan vatTreatment, PPN masuk harga barang

**Tool terkait:** [`pi_get`](#pi_get), [`pi_cancel`](#pi_cancel), [`pi_revise_preview`](#pi_revise_preview)

### pi_summary

**Ringkasan:** Ringkasan KPI Invoice Pembelian (jumlah dan total per status, total outstanding, jumlah dan nilai yang lewat jatuh tempo) untuk filter yang sama dengan daftar PI.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `view`)
- **Handler:** `GET /api/purchase/invoices/summary` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Submitted`, `Paid`, `PartiallyPaid`, `Overdue`, `Cancelled` | tidak | Status Invoice. |
| `partyId` | query | `string` | tidak | ID Supplier. |
| `startDate` | query | `date` | tidak | Tanggal dari. |
| `endDate` | query | `date` | tidak | Tanggal sampai. |
| `search` | query | `string` | tidak | Cari nomor Invoice/Supplier. |

**Contoh pemanggilan**

```json
{
  "tool": "pi_summary",
  "args": {
    "status": "Draft",
    "partyId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Ringkasan per status + total grandTotal/outstanding + overdue{count,outstanding}.>"
}
```

**Isi hasil:** Ringkasan per status + total grandTotal/outstanding + overdue{count,outstanding}.

**Tool terkait:** [`pi_list`](#pi_list)

### pi_update

**Ringkasan:** Mengubah catatan (notes), tanggal jatuh tempo (dueDate) dan/atau termin (terms) Invoice Pembelian yang belum dibatalkan. Tidak mengubah baris, harga, atau jurnal.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_invoice` / `edit`)
- **Handler:** `PUT /api/purchase/invoices/:id` (src/routes/purchase.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice pembelian (UUID). |
| `notes` | body | `string` | tidak | Catatan Invoice. |
| `dueDate` | body | `date` | tidak | Tanggal jatuh tempo baru; sebelum tanggal Invoice ditolak DATE_ORDER_INVALID. |
| `terms` | body | `string` | tidak | Termin/syarat pembayaran. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["notes"]`): `notes`, `dueDate`, `terms`

**Contoh pemanggilan**

```json
{
  "tool": "pi_update",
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
  "confirm": "Ubah catatan atau jatuh tempo Invoice Pembelian <id>"
}
```

**Isi hasil:** PI setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata (hanya metadata notes/dueDate/terms).

**Teks konfirmasi:** Ubah catatan atau jatuh tempo Invoice Pembelian {id}

**Error umum**

- 404: Invoice tidak ditemukan
- 400: Invoice sudah dibatalkan

**Tool terkait:** [`pi_get`](#pi_get), [`pi_revise_price`](#pi_revise_price)

### po_cancel

**Ringkasan:** Membatalkan PO yang sudah dipesan (status menjadi Cancelled). STT yang sudah terbit tetap valid. PO Draft tidak dibatalkan (gunakan po_delete).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `purchase_order` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/purchase-orders/:id/cancel` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID PO (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "po_cancel",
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
  "confirm": "Batalkan Purchase Order <id>. Sesudah itu tidak bisa dipakai untuk penerimaan barang"
}
```

**Isi hasil:** PO dengan status Cancelled.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. STT terkait tetap valid; PO tidak bisa dipakai STT baru.

**Teks konfirmasi:** Batalkan Purchase Order {id}. Sesudah itu tidak bisa dipakai untuk penerimaan barang

**Error umum**

- 400: PO sudah dibatalkan
- 400: PO Draft tidak dibatalkan - hapus draft

**Tool terkait:** [`po_delete`](#po_delete), [`po_close`](#po_close)

### po_close

**Ringkasan:** Menutup PO (short-close): sisa kuantitas yang belum diterima dianggap tidak akan datang. Status tetap Submitted, tetapi closedAt terisi sehingga PO tidak bisa dipakai STT baru. Alasan wajib (minimal 5 karakter).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `purchase_order` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/purchase-orders/:id/close` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID PO (UUID). |
| `reason` | body | `string` | ya | Alasan penutupan, 5-500 karakter. |

**Contoh pemanggilan**

```json
{
  "tool": "po_close",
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
  "confirm": "Tutup Purchase Order <id>. Sisa barangnya tidak akan diterima"
}
```

**Isi hasil:** PO dengan closedAt dan alasan penutupan.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya menandai PO ditutup (closedAt) dan menyimpan alasan.

**Teks konfirmasi:** Tutup Purchase Order {id}. Sisa barangnya tidak akan diterima

**Prasyarat**

- PO berstatus Submitted dan belum ditutup

**Error umum**

- 400: hanya PO yang sudah dipesan yang bisa ditutup
- 400: PO sudah ditutup

**Tool terkait:** [`po_get`](#po_get), [`gr_create`](#gr_create)

### po_create

**Ringkasan:** Membuat Purchase Order baru (dokumen perencanaan). saveAs=draft menyimpan PO Draft; saveAs=submit (bawaan) langsung mengajukan: PO menjadi Submitted, atau tetap Draft + permintaan persetujuan bila grand total mencapai batas ApprovalRule PurchaseOrder yang aktif. Nomor PO dibuat otomatis. partyId kosong = PO Umum. expectedDeliveryDate sebelum tanggal PO ditolak.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** bila grand total mencapai ambang aturan persetujuan yang aktif, juga bagi pemegang `approval.bypass`. PO tetap Draft dengan `approvalStatus` Pending sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_order` / `edit`)
- **Handler:** `POST /api/purchase-orders` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal PO (YYYY-MM-DD). |
| `partyId` | body | `uuid` | tidak | ID Supplier; null = PO Umum (boleh dipenuhi Supplier mana pun). |
| `expectedDeliveryDate` | body | `date` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `terms` | body | `string` | tidak |  |
| `paymentTermDays` | body | `number` | tidak | Termin pembayaran dalam hari (0-365). |
| `warehouseId` | body | `uuid` | tidak | Gudang tujuan penerimaan (opsional). |
| `supplierQuoteRef` | body | `string` | tidak |  |
| `otherCosts` | body | `number` | tidak | Biaya lain di luar item (ongkos kirim dll), tidak negatif. |
| `otherCostsLabel` | body | `string` | tidak |  |
| `saveAs` | body | enum: `draft`, `submit` | tidak | draft = simpan Draft; submit = ajukan langsung (bawaan). |
| `items` | body | `array<object>` | ya | Baris item: itemName, quantity, unit wajib; estimatedRate (harga perkiraan), discount %, taxPct % opsional; inventoryItemId untuk item stok. |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].estimatedRate` | body | `number` | tidak |  |
| `items[].discount` | body | `number` | tidak |  |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris. Kosong = menurut status PPN barang; 0 = tanpa PPN. |
| `items[].vatTreatment` | body | enum: `CREDITABLE`, `NON_CREDITABLE`, `SHARED` | tidak | PPN masukan baris ini: CREDITABLE = dikreditkan (ke PPN Masukan 1.5.3), NON_CREDITABLE = tidak dikreditkan (masuk harga barang), SHARED = dipakai bersama (sebagian menurut persentase di Pengaturan > Perusahaan). Wajib bila perusahaan PKP di tanggal dokumen dan baris ber-PPN. Selalu tanyakan ke pengguna, jangan dipilih sendiri; di luar itu kosongkan. PO Draft boleh menunggu; saat diajukan wajib terisi. |
| `items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "po_create",
  "args": {
    "date": "2026-01-31",
    "items": [
      {
        "itemName": "<itemName>",
        "quantity": 1,
        "unit": "<unit>"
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
  "data": "<PO yang dibuat (id, poNumber, status) + approvalRequestId bila diantrekan untuk persetujua>"
}
```

**Isi hasil:** PO yang dibuat (id, poNumber, status) + approvalRequestId bila diantrekan untuk persetujuan. HTTP 201.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata (PO hanya dokumen perencanaan). Hasil: PO Draft, PO Submitted, atau PO Draft dengan ApprovalRequest Pending.

**Teks konfirmasi:** Buat Purchase Order untuk {partyId}[, {items} baris][, tanggal {date}][ ({saveAs})]

**Prasyarat**

- Supplier aktif dan bertipe Supplier/Both (bila partyId diisi)
- Gudang tujuan aktif (bila diisi)

**Error umum**

- 400: Supplier tidak ditemukan/tidak aktif/bukan supplier
- 400: format tanggal tidak valid
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 VAT_TREATMENT_REQUIRED: baris ber-PPN di perusahaan PKP tanpa vatTreatment; tanyakan ke pengguna per baris, lalu kirim lagi
- 400 VAT_SHARE_NOT_SET / VAT_DEFAULT_NOT_SET: persentase PPN bersama atau tarif PPN umum belum diisi; orang mengisinya di Pengaturan > Perusahaan. Jangan diulang
- 400 VAT_CREDIT_NOT_PKP: PPN tidak bisa dikreditkan karena perusahaan tidak PKP di tanggal dokumen; kosongkan vatTreatment, PPN masuk harga barang
- 400 VAT_CREDIT_NEGATIVE: baris potongan (negatif) ber-PPN tidak bisa dikreditkan; turunkan harga atau pakai diskon di baris barangnya
- 400 ITEM_CONSIGNED: barang titipan Customer tidak bisa dipesan

**Tool terkait:** [`po_submit`](#po_submit), [`po_update`](#po_update), [`gr_create`](#gr_create)

### po_delete

**Ringkasan:** Menghapus PO berstatus Draft (draft). PO yang sudah dipesan tidak dihapus tetapi dibatalkan; PO yang menunggu persetujuan tidak bisa dihapus.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_order` / `edit`)
- **Handler:** `DELETE /api/purchase-orders/:id` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID PO Draft (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "po_delete",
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
  "data": "<{ success: true, id, ... } PO draft yang dihapus.>"
}
```

**Isi hasil:** { success: true, id, ... } PO draft yang dihapus.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Menghapus dokumen draft.

**Teks konfirmasi:** Hapus permanen draft Purchase Order {id}

**Error umum**

- 400: hanya PO Draft yang bisa dihapus
- 400: PO sedang menunggu persetujuan

**Tool terkait:** [`po_cancel`](#po_cancel), [`po_list`](#po_list)

### po_get

**Ringkasan:** Detail satu Purchase Order: item (dengan PPN dan perlakuan PPN Masukannya, vatTreatment), Supplier, gudang tujuan, STT terkait yang belum dibatalkan, total (subtotal, diskon, PPN, biaya lain, grand total), status penerimaan, dan riwayat permintaan persetujuan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `purchase_order` / `view`)
- **Handler:** `GET /api/purchase-orders/:id` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID PO (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "po_get",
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
  "data": "<Objek PO lengkap + receiptStatus, displayStatus, isOverdue, totals{subtotal,discountTotal,>"
}
```

**Isi hasil:** Objek PO lengkap + receiptStatus, displayStatus, isOverdue, totals{subtotal,discountTotal,taxTotal,otherCosts,grandTotal}, approvals[].

**Error umum**

- 404: PO tidak ditemukan

**Tool terkait:** [`po_list`](#po_list), [`po_submit`](#po_submit), [`po_update`](#po_update)

### po_list

**Ringkasan:** Daftar Purchase Order (PO) dengan paging. Filter status (termasuk PendingApproval = Draft yang menunggu persetujuan), Supplier, rentang tanggal, pencarian nomor PO/nama Supplier, status penerimaan barang, PO terbuka, dan PO terlambat. Tiap baris memuat receiptStatus, displayStatus, dan isOverdue turunan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `purchase_order` / `view`)
- **Handler:** `GET /api/purchase-orders` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Jumlah per halaman (bawaan 50, maksimum 200). |
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled`, `PendingApproval` | tidak | Status PO. PendingApproval = Draft yang menunggu persetujuan. |
| `partyId` | query | `uuid` | tidak | ID Supplier. |
| `startDate` | query | `date` | tidak | Tanggal PO dari (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal PO sampai (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor PO atau nama Supplier. |
| `receipt` | query | enum: `unreceived`, `partial`, `full`, `closed` | tidak | Status penerimaan: belum diterima, sebagian, lengkap, atau sudah ditutup (short-close). |
| `open` | query | `boolean` | tidak | 1/true = hanya PO Submitted yang belum ditutup (daftar pilihan untuk STT). |
| `due` | query | enum: `overdue` | tidak | overdue = PO terbuka yang tanggal kirimnya lewat dan belum lengkap diterima. |
| `sort` | query | `string` | tidak | Urutan: date, poNumber, supplier, expectedDeliveryDate, totalEstimated; awalan - = menurun (bawaan -date). |

**Contoh pemanggilan**

```json
{
  "tool": "po_list",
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
  "data": "<{ data: PO[] (+ supplier, jumlah item/STT, receiptStatus, displayStatus, isOverdue), total>"
}
```

**Isi hasil:** { data: PO[] (+ supplier, jumlah item/STT, receiptStatus, displayStatus, isOverdue), total, page, limit }.

**Error umum**

- 400: status/receipt/due/format tanggal tidak dikenal

**Tool terkait:** [`po_get`](#po_get), [`po_create`](#po_create), [`gr_create`](#gr_create)

### po_submit

**Ringkasan:** Mengajukan PO Draft. Bila grand total mencapai minAmount ApprovalRule PurchaseOrder aktif, PO tetap Draft dengan approvalStatus Pending dan dibuat ApprovalRequest; jika tidak, PO menjadi Submitted (siap dipakai STT).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** bila grand total mencapai ambang aturan persetujuan yang aktif, juga bagi pemegang `approval.bypass`. PO tetap Draft dengan `approvalStatus` Pending sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_order` / `edit`)
- **Handler:** `POST /api/purchase-orders/:id/submit` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID PO Draft (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "po_submit",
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
  "data": "<PO + approvalRequestId (null bila langsung Submitted).>"
}
```

**Isi hasil:** PO + approvalRequestId (null bila langsung Submitted).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Mengubah status PO ke Submitted atau mengantrekan persetujuan.

**Teks konfirmasi:** Ajukan Purchase Order {id}

**Prasyarat**

- PO berstatus Draft dan tidak sedang menunggu persetujuan

**Error umum**

- 400: hanya PO berstatus Draft yang bisa diajukan
- 400: PO sedang menunggu persetujuan
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.

**Tool terkait:** [`po_create`](#po_create), [`po_update`](#po_update)

### po_update

**Ringkasan:** Mengubah PO (header dan seluruh item diganti) selama belum ada STT/Invoice aktif yang merujuknya dan tidak sedang menunggu persetujuan. Nomor PO dan status tetap. Pada PO Submitted, kenaikan grand total yang melampaui batas ApprovalRule ditolak (harus lewat persetujuan). expectedDeliveryDate sebelum tanggal PO ditolak.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_order` / `edit`)
- **Handler:** `PUT /api/purchase-orders/:id` (src/routes/purchaseOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID PO (UUID). |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `partyId` | body | `uuid` | tidak | null = PO Umum |
| `expectedDeliveryDate` | body | `date` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `terms` | body | `string` | tidak |  |
| `paymentTermDays` | body | `number` | tidak |  |
| `warehouseId` | body | `uuid` | tidak | ID gudang. |
| `supplierQuoteRef` | body | `string` | tidak |  |
| `otherCosts` | body | `number` | tidak |  |
| `otherCostsLabel` | body | `string` | tidak |  |
| `saveAs` | body | enum: `draft`, `submit` | tidak | Diabaikan pada pengubahan; status mengikuti PO saat ini. |
| `items` | body | `array<object>` | ya | Baris dokumen (item). |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].estimatedRate` | body | `number` | tidak |  |
| `items[].discount` | body | `number` | tidak |  |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris. Kosong = menurut status PPN barang; 0 = tanpa PPN. |
| `items[].vatTreatment` | body | enum: `CREDITABLE`, `NON_CREDITABLE`, `SHARED` | tidak | PPN masukan baris ini: CREDITABLE = dikreditkan (ke PPN Masukan 1.5.3), NON_CREDITABLE = tidak dikreditkan (masuk harga barang), SHARED = dipakai bersama (sebagian menurut persentase di Pengaturan > Perusahaan). Wajib bila perusahaan PKP di tanggal dokumen dan baris ber-PPN. Selalu tanyakan ke pengguna, jangan dipilih sendiri; di luar itu kosongkan. PO Draft boleh menunggu; saat diajukan wajib terisi. |
| `items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "po_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "items": [
      {
        "itemName": "<itemName>",
        "quantity": 1,
        "unit": "<unit>"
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
  "data": "<PO setelah diubah.>"
}
```

**Isi hasil:** PO setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya mengganti data PO (item diganti seluruhnya).

**Teks konfirmasi:** Ubah Purchase Order {id}[: {items} baris][, tanggal {date}]

**Prasyarat**

- PO belum dibatalkan, tidak menunggu persetujuan, belum ada STT/PI aktif terkait

**Error umum**

- 400: PO sedang menunggu persetujuan
- 400: PO sudah dipakai STT/Invoice
- 400: kenaikan total melampaui batas persetujuan
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 VAT_TREATMENT_REQUIRED: baris ber-PPN di perusahaan PKP tanpa vatTreatment; tanyakan ke pengguna per baris, lalu kirim lagi
- 400 VAT_SHARE_NOT_SET / VAT_DEFAULT_NOT_SET: persentase PPN bersama atau tarif PPN umum belum diisi; orang mengisinya di Pengaturan > Perusahaan. Jangan diulang
- 400 VAT_CREDIT_NOT_PKP: PPN tidak bisa dikreditkan karena perusahaan tidak PKP di tanggal dokumen; kosongkan vatTreatment, PPN masuk harga barang
- 400 VAT_CREDIT_NEGATIVE: baris potongan (negatif) ber-PPN tidak bisa dikreditkan; turunkan harga atau pakai diskon di baris barangnya

**Tool terkait:** [`po_get`](#po_get), [`po_submit`](#po_submit)

### pret_cancel

**Ringkasan:** Membatalkan Retur Pembelian: stok yang keluar dikembalikan, jurnal JV-<RB> dibatalkan, sisa hutang Invoice naik lagi, kredit Supplier dilepas (depositBalance turun), retur dari STT mengembalikan qty yang bisa ditagih. Ditolak bila kredit Supplier dari retur sudah dipakai atau di-refund.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `purchase_return` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/purchase/returns/:id/cancel` (src/routes/purchaseReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID retur pembelian (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di retur, jurnal dan kreditnya. |

**Contoh pemanggilan**

```json
{
  "tool": "pret_cancel",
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
  "confirm": "Batalkan Retur Pembelian <id>. Stok, jurnal, dan kredit Suppliernya dibalik"
}
```

**Isi hasil:** { id, returnNumber, status: 'Cancelled' }.

**Efek pembukuan/stok:** Mutasi keluar retur dibalik lewat buku nilai (stok dan nilai persediaan masuk lagi sebesar nilai keluarnya); bila barang item itu sudah keluar lagi sejak retur, selisih nilai yang ikut keluar dikoreksi otomatis (true-up): satu jurnal JV-YYYYMM-NNNN per mutasi, bertanggal hari pembatalan, Persediaan item lawan akun terpetakan COGS. JV-<RB> dibatalkan (ledger batal, saldo akun dibalik). Sumber Invoice: sisa hutang naik sebesar bagian Hutang Usaha, Payment kredit Supplier dibatalkan dan depositBalance turun; sumber STT: qty_returned_unbilled dan accrual_returned turun, status tagihan STT dihitung ulang.

**Teks konfirmasi:** Batalkan Retur Pembelian {id}. Stok, jurnal, dan kredit Suppliernya dibalik

**Prasyarat**

- Retur berstatus Submitted.
- Kredit Supplier dari retur (bila ada) belum dipakai (vdep_apply) atau di-refund; batalkan dulu.
- Tahun buku dan periode retur masih terbuka.

**Error umum**

- 404: retur pembelian tidak ditemukan
- 400 PURCHASE_RETURN_CANCELLED: retur sudah dibatalkan
- 400 VENDOR_CREDIT_APPLIED: kredit Supplier dari retur sudah dipakai di Invoice; batalkan aplikasinya dulu (vdep_apply_cancel)
- 400 VENDOR_CREDIT_REFUNDED: kredit Supplier dari retur sudah di-refund; batalkan refund-nya dulu (vdep_refund_cancel)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400: alasan pembatalan maksimal 500 karakter
- 409 TRUE_UP_PRE_BASELINE: mutasi stok dicatat sebelum buku nilai dirilis dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya; koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 403: tanpa capability doc.cancel

**Tool terkait:** [`pret_get`](#pret_get), [`vdep_apply_cancel`](#vdep_apply_cancel)

### pret_create

**Ringkasan:** Membuat Retur Pembelian (nomor RB otomatis) dari tepat satu sumber: satu Invoice Pembelian (barang yang sudah ditagih) atau satu STT (barang yang belum ditagih). Qty dalam satuan stok. Peran tanpa capability approval.bypass hanya mengajukan persetujuan (HTTP 202) sesudah cek yang sama dengan posting kecuali stok; dokumen dibuat saat disetujui. Peran bypass langsung memposting.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_return` / `edit`)
- **Catatan akses:** Peran tanpa approval.bypass hanya mengantrikan persetujuan; keputusan oleh pemegang approval.decide. Modul izin purchase_return (bawaan mengikuti izin Invoice pembelian).
- **Handler:** `POST /api/purchase/returns` (src/routes/purchaseReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal retur (YYYY-MM-DD); tidak boleh sebelum tanggal Invoice/STT sumbernya. |
| `purchaseInvoiceId` | body | `string` | tidak | ID Invoice Pembelian sumber. Isi ini ATAU goodsReceiptId. |
| `goodsReceiptId` | body | `string` | tidak | ID STT sumber (hanya sisa yang belum ditagih). Isi ini ATAU purchaseInvoiceId. |
| `items` | body | `array<object>` | ya | Baris retur: purchaseInvoiceItemId (sumber Invoice) atau goodsReceiptItemId (sumber STT), dan quantity (satuan stok, <= remaining dari pret_eligible, maks 3 desimal). Satu baris sumber hanya sekali. |
| `items[].purchaseInvoiceItemId` | body | `string` | tidak |  |
| `items[].goodsReceiptItemId` | body | `string` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `reason` | body | `string` | tidak | Alasan retur (maks 500 karakter). |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "pret_create",
  "args": {
    "date": "2026-01-31",
    "items": [
      {
        "quantity": 1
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
  "confirm": "Buat Retur Pembelian tanggal 31 Jan 2026"
}
```

**Isi hasil:** 201: PurchaseReturn terposting (apReducedAmount, creditCreatedAmount, accrualReducedAmount, inventoryCredit, varianceAmount, vendorDepositId). 202: { pendingApproval, request } bila perlu persetujuan (amount = nilai hutang yang dikembalikan).

**Efek pembukuan/stok:** Cabang langsung (peran bypass): stok keluar lewat buku nilai persediaan pada rata-rata item (batch = mutasi STT sumber, atau mutasi masuk Invoice lama tanpa STT); tanpa izin stok minus. Satu jurnal JV-<RB>: sumber Invoice: DR Hutang Usaha (akun terpetakan AP, ber-Supplier) sebesar nilai hutang baris (nilai baris Invoice / qty fisik yang ditutup baris itu x qty retur) sampai sisa hutang Invoice, kelebihannya DR Uang Muka Pembelian (VENDOR_DEPOSIT, bawaan 1.3) sebagai kredit Supplier (Payment VendorDeposit, depositBalance Supplier naik, bisa dipakai lewat vdep_apply atau direfund); sumber STT: DR Hutang Pembelian Belum Ditagih (ACCRUED_PAYABLE, bawaan 2.2.3, ber-Supplier) @ biaya STT, qty itu tidak bisa ditagih lagi. CR Persediaan (akun item) sebesar nilai keluar rata-rata; selisih rata-rata vs nilai hutang ke Selisih Harga Pembelian (bawaan 5.11). Sisa hutang Invoice turun; porsi biaya perolehan dan Revaluation Invoice tidak dibalik. Cabang non-bypass: hanya ApprovalRequest PurchaseReturn (belum ada efek jurnal/stok).

**Teks konfirmasi:** Buat Retur Pembelian[ tanggal {date}][ dari Invoice {purchaseInvoiceId}][ dari STT {goodsReceiptId}]

**Prasyarat**

- Invoice tidak Draft/Cancelled; STT Submitted, bukan titipan Customer, bukan backfill legacy.
- Qty retur <= remaining (cek pret_eligible).
- Barangnya masih ada di gudang baris sumber.
- Akun AP, VENDOR_DEPOSIT, ACCRUED_PAYABLE dan PURCHASE_PRICE_VARIANCE terpetakan di Akun Sistem.

**Error umum**

- 400 PURCHASE_RETURN_SOURCE: tidak ada sumber, atau Invoice dan STT sekaligus
- 400 PURCHASE_RETURN_QTY: tanpa baris, atau qty tidak > 0 / lebih dari 3 desimal
- 400 PURCHASE_RETURN_DUPLICATE_LINE: satu baris sumber muncul lebih dari sekali; gabungkan qty-nya
- 400 PURCHASE_RETURN_BEFORE_SOURCE: tanggal retur sebelum tanggal Invoice atau STT sumbernya
- 400 PURCHASE_RETURN_SOURCE_STATUS: Invoice Draft/Cancelled atau STT bukan Submitted
- 400 PURCHASE_RETURN_LINE_NOT_FOUND: baris bukan milik sumber
- 400 PURCHASE_RETURN_SERVICE_LINE: baris jasa/biaya tanpa barang persediaan
- 400 PURCHASE_RETURN_NO_WAREHOUSE: baris tanpa gudang
- 400 PURCHASE_RETURN_OVER_INVOICE: qty melebihi sisa yang bisa diretur dari baris Invoice
- 400 PURCHASE_RETURN_OVER_UNBILLED: qty melebihi sisa STT yang belum ditagih; barang yang sudah ditagih diretur dari Invoice-nya
- 400 PURCHASE_RETURN_CUSTOMER_OWNED: STT barang titipan Customer
- 400 PURCHASE_RETURN_LEGACY_RECEIPT: STT backfill legacy; retur dari Invoice lamanya
- 400 STOCK_INSUFFICIENT: stok gudang tidak cukup (tanpa izin stok minus)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 ACCOUNT_MAPPING_MISSING: peran AP, VENDOR_DEPOSIT, ACCRUED_PAYABLE atau PURCHASE_PRICE_VARIANCE belum dipetakan
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`pret_eligible`](#pret_eligible), [`pret_cancel`](#pret_cancel), [`vdep_apply`](#vdep_apply)

### pret_eligible

**Ringkasan:** Baris yang masih bisa diretur dari satu Invoice Pembelian atau satu STT (id salah satunya): qty yang ditutup/diterima, sudah diretur, sisa, nilai hutang per unit, gudang, dan kode penolakan per baris atau per dokumen. Dari STT hanya sisa yang belum ditagih; yang sudah ditagih diretur dari Invoice-nya (daftar per baris). Dipakai sebelum pret_create.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_return` / `view`)
- **Handler:** `GET /api/purchase/returns/eligible/:sourceId` (src/routes/purchaseReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `sourceId` | path | `string` | ya | ID Invoice Pembelian atau ID STT (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "pret_eligible",
  "args": {
    "sourceId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ source{kind invoice|receipt,id,number,status,date,earliestReturnDate,outstanding,supplie>"
}
```

**Isi hasil:** { source{kind invoice|receipt,id,number,status,date,earliestReturnDate,outstanding,supplier,blockedCode}, lines[{purchaseInvoiceItemId,goodsReceiptItemId,sttNumber,itemName,quantity,billedQty,alreadyReturned,remaining,apUnitValue,blockedCode,invoices}] }.

**Error umum**

- 404: Invoice pembelian atau STT tidak ditemukan.

**Tool terkait:** [`pret_create`](#pret_create)

### pret_get

**Ringkasan:** Detail satu Retur Pembelian: baris (qty, nilai hutang per unit, nilai keluar persediaan), Invoice atau STT sumber, kredit Supplier (Uang Muka Pembelian) bila ada, dan jurnal JV-<nomor RB> (akun debit/kredit).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_return` / `view`)
- **Handler:** `GET /api/purchase/returns/:id` (src/routes/purchaseReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID retur pembelian (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "pret_get",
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
  "data": "<PurchaseReturn lengkap + vendorDeposit (kredit) + journal (items per akun) bila ada.>"
}
```

**Isi hasil:** PurchaseReturn lengkap + vendorDeposit (kredit) + journal (items per akun) bila ada.

**Error umum**

- 404: retur pembelian tidak ditemukan.

### pret_list

**Ringkasan:** Daftar Retur Pembelian (nomor RB) dengan paging. Filter: status, Supplier, Invoice atau STT sumber, rentang tanggal, pencarian nomor retur/Supplier/Invoice/STT.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_return` / `view`)
- **Handler:** `GET /api/purchase/returns` (src/routes/purchaseReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200). |
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status retur. |
| `partyId` | query | `uuid` | tidak | ID Supplier. |
| `purchaseInvoiceId` | query | `uuid` | tidak | ID Invoice Pembelian sumber retur. |
| `goodsReceiptId` | query | `uuid` | tidak | ID STT sumber retur. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor retur / Supplier / nomor Invoice / nomor STT. |
| `sort` | query | `string` | tidak | date \| returnNumber \| supplier; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "pret_list",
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
  "data": "<{ data: PurchaseReturn[], total, page, limit }: returnNumber, Supplier, Invoice/STT sumber>"
}
```

**Isi hasil:** { data: PurchaseReturn[], total, page, limit }: returnNumber, Supplier, Invoice/STT sumber, apReducedAmount, creditCreatedAmount, accrualReducedAmount, inventoryCredit, varianceAmount, status.

**Tool terkait:** [`pret_get`](#pret_get), [`pret_eligible`](#pret_eligible)

### pret_sources

**Ringkasan:** Dokumen yang bisa menjadi asal retur ke Supplier, terbaru dulu: Invoice Pembelian (bukan Draft atau Cancelled) atau STT yang masih punya sisa belum ditagih, dicari dengan nomor atau nama Supplier. Cukup hak Retur Pembelian. Ambil id-nya untuk pret_eligible lalu pret_create.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `purchase_return` / `view`)
- **Handler:** `GET /api/purchase/returns/sources` (src/routes/purchaseReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `kind` | query | enum: `invoice`, `receipt` | tidak | invoice (bawaan) = Invoice Pembelian; receipt = STT. |
| `search` | query | `string` | tidak | Cari nomor dokumen / nama Supplier; untuk STT juga nomor mobil dan nomor PO. |
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 50, maksimum 200). |

**Contoh pemanggilan**

```json
{
  "tool": "pret_sources",
  "args": {
    "kind": "invoice",
    "search": "<search>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{id,number,date,status (null untuk STT),party{id,name}}], total, page, limit }.>"
}
```

**Isi hasil:** { data: [{id,number,date,status (null untuk STT),party{id,name}}], total, page, limit }.

**Error umum**

- 400: kind bukan invoice atau receipt.

**Tool terkait:** [`pret_eligible`](#pret_eligible), [`pret_create`](#pret_create)

### vdep_apply

**Ringkasan:** Mengaplikasikan sebagian/seluruh sisa uang muka Supplier untuk melunasi Invoice Pembelian Supplier yang sama pada tanggal tertentu (tanggal akuntansi, wajib diisi). Mengurangi outstanding Invoice (status menjadi PartiallyPaid/Paid) dan saldo uang muka.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `vendor_deposit` / `edit`)
- **Handler:** `POST /api/vendor-deposits/apply` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `depositPaymentId` | body | `uuid` | ya | ID pembayaran uang muka Supplier (status Submitted). |
| `purchaseInvoiceId` | body | `uuid` | ya | ID invoice pembelian tujuan (belum Paid/Cancelled, Supplier sama). |
| `amount` | body | `number` | ya | Jumlah (Rp) > 0, tidak melebihi sisa uang muka maupun outstanding Invoice. |
| `date` | body | `date` | ya | Tanggal aplikasi YYYY-MM-DD (tanggal jurnal dan appliedAt). Wajib lewat AIRA agar kartu persetujuan dan jurnal memakai tanggal yang sama (bukan hari persetujuan); tanyakan ke pengguna, umumnya hari ini. Tidak boleh sebelum tanggal uang muka, sebelum tanggal Invoice, atau sesudah hari ini. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_apply",
  "args": {
    "depositPaymentId": "00000000-0000-0000-0000-000000000000",
    "purchaseInvoiceId": "00000000-0000-0000-0000-000000000000",
    "amount": 1,
    "date": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Pakai uang muka Supplier 00000000-0000-0000-0000-000000000000 sebesar Rp 1 untuk Invoice Pembelian 00000000-0000-0000-0000-000000000000 pada 31 Jan 2026"
}
```

**Isi hasil:** VendorDepositApplication yang dibuat (id, appliedAmount, journalEntryId). HTTP 201.

**Efek pembukuan/stok:** Jurnal bertanggal date (sumber DEPOSIT_OFFSET): DR Hutang Usaha (2.1.1) / CR Uang Muka Supplier (1.3) sebesar amount, keduanya ber-Supplier. outstanding PI turun (status PartiallyPaid/Paid), depositBalance Supplier turun, VendorDepositApplication dibuat dengan appliedAt = date.

**Teks konfirmasi:** Pakai uang muka Supplier {depositPaymentId}[ sebesar Rp {amount}] untuk Invoice Pembelian {purchaseInvoiceId}[ pada {date}]

**Error umum**

- 400: Uang muka dan invoice harus dari supplier yang sama
- 400: Sisa uang muka tidak cukup
- 400: sisa tagihan Invoice kurang
- 400: Invoice sudah lunas/dibatalkan
- 400 DEPOSIT_APPLY_BEFORE_DEPOSIT: tanggal aplikasi sebelum tanggal uang muka
- 400 DEPOSIT_APPLY_BEFORE_INVOICE: tanggal aplikasi sebelum tanggal Invoice
- 400 DEPOSIT_APPLY_FUTURE_DATE: tanggal aplikasi sesudah hari ini
- 400 INVOICE_OUTSTANDING_RANGE: Invoice Draft/Cancelled atau sisa hutangnya akan keluar dari rentang 0 sampai grand total
- 400 PERIOD_CLOSED: tahun buku tanggal aplikasi tertutup
- 400 PARTY_TYPE_MISMATCH: Supplier uang muka tidak bertipe Supplier
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`vdep_balance`](#vdep_balance), [`vdep_apply_cancel`](#vdep_apply_cancel), [`pi_get`](#pi_get)

### vdep_apply_cancel

**Ringkasan:** Membatalkan satu aplikasi uang muka Supplier ke invoice: jurnal aplikasi dibalik, outstanding Invoice dan saldo uang muka dipulihkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `vendor_deposit` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Butuh capability doc.cancel (bawaan Admin dan Accountant).
- **Handler:** `POST /api/vendor-deposits/apply/:id/cancel` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID VendorDepositApplication (bukan ID uang muka). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal aplikasi. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_apply_cancel",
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
  "confirm": "Batalkan pemakaian uang muka Supplier (<id>). Hutang Invoice-nya kembali"
}
```

**Isi hasil:** Aplikasi uang muka yang dibatalkan.

**Efek pembukuan/stok:** Reverse jurnal aplikasi (DR Hutang Usaha 2.1.1 / CR Uang Muka Supplier 1.3 dibalik): outstanding PI naik kembali, depositBalance Supplier naik, aplikasi ditandai isCancelled. Bila Invoice yang dibuka kembali punya kredit Supplier dari revisi harga turun dan sisa hutangnya akan melebihi grand total, kelebihan itu (sisa hutang + yang dibuka - grand total) saja yang diambil dari kredit yang belum dipakai, terkecil dulu, sebagian bila kreditnya lebih besar (nilai Payment kredit turun), dalam transaksi yang sama: jurnal JV-<noPI>-REV-<n>-REL (lalu -REL-2 dst.) DR Hutang Usaha / CR Uang Muka Pembelian (ber-Supplier, bertanggal hari ini), baris alokasi negatifnya dibatalkan (sebagian: baris positif sebesar yang dilepas), saldo uang muka Supplier turun, dan sisa hutang Invoice naik sebesar yang dibuka dikurangi yang dilepas. Pembatalan yang tidak membuka Invoice melebihi grand total tidak menyentuh kredit.

**Teks konfirmasi:** Batalkan pemakaian uang muka Supplier[ ({id})]. Hutang Invoice-nya kembali

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: Aplikasi uang muka tidak ditemukan
- 400: Aplikasi sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 DEPOSIT_APPLICATION_JOURNAL_CANCELLED: jurnal aplikasi sudah dibatalkan di luar modul Uang Muka (menu Jurnal lama): jurnal dan saldo uang muka mitra sudah dibalik, tetapi sisa tagihan Invoice dan aplikasinya tidak; aplikasi tidak dibatalkan lagi, akuntan mengoreksi sisa tagihan Invoice
- 400 STALE_STATUS: aplikasi dibatalkan permintaan lain pada saat yang sama
- 400 INVOICE_OUTSTANDING_RANGE: sisa hutang Invoice akan melebihi grand total (data Invoice perlu dicek)
- 400 FISCAL_YEAR_MISSING: aplikasi lama tanpa jurnal yang tanggal aplikasinya tidak punya tahun buku
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 PI_REVISION_CREDIT_ACTIVE: Invoice aplikasi ini punya kredit Supplier dari revisi harga turun, pembatalannya akan membuka Invoice melebihi grand total, dan kredit yang belum dipakai tidak cukup menutup kelebihan itu karena sisanya sudah dipakai atau di-refund; batalkan penggunaan/refund kredit itu dulu
- 409 PI_REVISION_CREDIT_RACE: Invoice aplikasi ini baru saja direvisi dan menghasilkan kredit Supplier saat pembatalan berjalan; ulangi pembatalan

**Tool terkait:** [`vdep_apply`](#vdep_apply), [`pi_get`](#pi_get)

### vdep_balance

**Ringkasan:** Saldo uang muka satu Supplier: daftar uang muka aktif beserta sisa yang masih bisa diaplikasikan ke invoice pembelian.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `vendor_deposit` / `view`)
- **Handler:** `GET /api/vendor-deposits/balance/:partyId` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | path | `string` | ya | ID Supplier (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_balance",
  "args": {
    "partyId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [uang muka dengan sisa dan akun], totalBalance }.>"
}
```

**Isi hasil:** { data: [uang muka dengan sisa dan akun], totalBalance }.

**Tool terkait:** [`vdep_apply`](#vdep_apply), [`vdep_list`](#vdep_list)

### vdep_cancel

**Ringkasan:** Membatalkan uang muka Supplier: jurnal pembukuan dibalik. Ditolak bila uang muka sudah diaplikasikan ke Invoice (batalkan aplikasinya dulu) atau sudah pernah di-refund. Kredit Supplier dari Retur Pembelian tidak bisa dibatalkan di sini (batalkan returnya). Uang muka lama tanpa jurnal ditolak (DEPOSIT_LEGACY_NO_JOURNAL; perbaiki lewat saldo awal pihak). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `vendor_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `PATCH /api/vendor-deposits/:id/cancel` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pembayaran uang muka Supplier (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di uang muka dan jurnalnya. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_cancel",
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
  "confirm": "Batalkan uang muka Supplier <id>. Jurnalnya dibalik"
}
```

**Isi hasil:** Uang muka dengan status Cancelled.

**Efek pembukuan/stok:** Reverse jurnal uang muka (asal: DR Uang Muka Supplier 1.3 / CR Kas-Bank): jurnal Cancelled, ledger isCancelled, saldo akun dan depositBalance Supplier dibalik.

**Teks konfirmasi:** Batalkan uang muka Supplier {id}. Jurnalnya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.
- Belum ada refund (refundedAmount = 0).
- Pengguna memiliki capability doc.cancel.
- Bukan uang muka dari kelebihan bayar Pay (yang itu dilepas lewat pembatalan pembayaran asalnya).

**Error umum**

- 400: Uang muka sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400: Uang muka sudah digunakan untuk Invoice - batalkan penggunaan dulu
- 400: Bukan tipe uang muka Supplier
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUNDED: uang muka sudah di-refund sebagian; tidak bisa dibatalkan, sisanya tetap bisa dipakai atau di-refund (atau batalkan refundnya dulu lewat vdep_refund_cancel)
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 DEPOSIT_FROM_PURCHASE_RETURN: uang muka ini adalah kredit Supplier dari Retur Pembelian; batalkan returnya (pret_cancel), kreditnya ikut dilepas
- 400 DEPOSIT_FROM_PAYMENT: uang muka ini berasal dari kelebihan bayar sebuah Receive/Pay. Bila dibuat lewat keputusan sisa pembayaran, batalkan keputusannya (pay_rest_decision_cancel, id dari pay_rests status=decided); selain itu batalkan pembayaran asalnya (pay_cancel), uang mukanya ikut dilepas
- 400 DEPOSIT_FROM_PURCHASE_REVISION: uang muka ini kredit Supplier dari revisi harga turun sebuah Invoice; batalkan pembayaran atau alokasi uang muka Invoice itu (kredit yang belum dipakai ikut dilepas)

**Tool terkait:** [`vdep_apply_cancel`](#vdep_apply_cancel), [`pay_record`](kas-bank.md#pay_record), [`pay_rests`](kas-bank.md#pay_rests)

### vdep_list

**Ringkasan:** Daftar uang muka Supplier (Payment tipe VendorDeposit). Tanpa page: semua uang muka (filter partyId dan status dokumen). Dengan page: paging, status turunan (Active/PartiallyUsed/FullyUsed) atau status dokumen, rentang tanggal, pencarian, dan sort; baris memuat state dan sisa.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `vendor_deposit` / `view`)
- **Handler:** `GET /api/vendor-deposits` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `string` | tidak | ID Supplier. |
| `status` | query | enum: `Active`, `PartiallyUsed`, `FullyUsed`, `Draft`, `Submitted`, `Cancelled` | tidak | Status turunan atau status dokumen (mode paging); mode tanpa page hanya status dokumen. |
| `page` | query | `number` | tidak | Bila diisi aktifkan mode paging (limit bawaan 25, maksimum 200). |
| `limit` | query | `number` | tidak | Per halaman (mode paging). |
| `startDate` | query | `date` | tidak | Tanggal dari (mode paging). |
| `endDate` | query | `date` | tidak | Tanggal sampai (mode paging). |
| `search` | query | `string` | tidak | Pencarian (mode paging). |
| `sort` | query | `string` | tidak | date, paymentNumber, supplier, amount, totalApplied, remaining; awalan - = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_list",
  "args": {
    "partyId": "<id>",
    "status": "Active"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: uang muka (+ sisa, total teraplikasi) } atau { data, total, page, limit } bila mem>"
}
```

**Isi hasil:** { data: uang muka (+ sisa, total teraplikasi) } atau { data, total, page, limit } bila memakai page.

**Tool terkait:** [`vdep_summary`](#vdep_summary), [`vdep_balance`](#vdep_balance), [`vdep_apply`](#vdep_apply)

### vdep_refund

**Ringkasan:** Menyelesaikan sisa uang muka Supplier pada tanggal tertentu lewat offset ke hutang (ke Invoice Pembelian yang dipilih lewat allocations, atau FIFO ke Invoice terbuka Supplier bertanggal sampai tanggal itu, urut jatuh tempo) dan/atau pengembalian kas dari Supplier ke rekening kas/bank. Minimal salah satu offsetAmount atau cashAmount > 0; total tidak boleh melebihi sisa. Offset dibatalkan per aplikasi lewat vdep_apply_cancel; refund kas lewat vdep_refund_payment_cancel (refund lama tanpa dokumen: vdep_refund_cancel). Refund kas dibuat sebagai dokumen Pembayaran bernomor PAY (tipe VendorDepositRefund, induknya uang muka ini) dan butuh izin modul Pembayaran (edit) serta capability deposit.refund; offset saja tidak.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `vendor_deposit` / `edit`)
- **Handler:** `POST /api/vendor-deposits/:id/refund` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pembayaran uang muka Supplier. |
| `date` | body | `date` | ya | Tanggal penyelesaian YYYY-MM-DD: tanggal jurnal offset, appliedAt tiap aplikasi, dan tanggal jurnal refund kas. Wajib; tanyakan ke pengguna, umumnya hari ini. Tidak boleh sebelum tanggal uang muka, sebelum tanggal Invoice yang di-offset, atau sesudah hari ini. |
| `offsetAmount` | body | `number` | tidak | Bagian yang dikompensasi ke hutang usaha (Rp, bawaan 0; ke allocations bila dikirim, selain itu FIFO). |
| `allocations` | body | `array<object>` | tidak | Offset ke Invoice pembelian tertentu: { invoiceId, amount }; total harus sama dengan offsetAmount dan tiap jumlah tidak melebihi sisa tagihan Invoice itu. Kosong/tidak dikirim = FIFO ke Invoice terbuka yang bertanggal pada atau sebelum date, urut jatuh tempo lalu nomor. |
| `allocations[].invoiceId` | body | `uuid` | ya |  |
| `allocations[].amount` | body | `number` | ya |  |
| `cashAmount` | body | `number` | tidak | Bagian yang dikembalikan Supplier sebagai kas (Rp, bawaan 0). |
| `cashAccountId` | body | `uuid` | tidak | Akun kas/bank penerima; wajib bila cashAmount > 0. |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_refund",
  "args": {
    "id": "<id>",
    "date": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Selesaikan uang muka Supplier <id> pada 31 Jan 2026"
}
```

**Isi hasil:** { offsetApplied, cashRefunded, applications (id aplikasi offset), cashJournalId, refundPaymentId, refundPaymentNumber } (tiga terakhir null tanpa refund kas).

**Efek pembukuan/stok:** Offset: satu jurnal per PI bertanggal date (sumber DEPOSIT_OFFSET): DR Hutang Usaha (2.1.1) / CR Uang Muka Supplier (1.3), keduanya ber-Supplier; outstanding PI turun, VendorDepositApplication dibuat dengan appliedAt = date. Refund kas: dokumen Pembayaran PAY-... (VendorDepositRefund, sourcePaymentId = uang muka) dengan jurnal JV-<PAY> bertanggal date (sumber DEPOSIT_REFUND): DR Kas/Bank / CR 1.3 Uang Muka Pembelian (ber-Supplier); refundedAmount uang muka naik dan party.depositBalance turun.

**Teks konfirmasi:** Selesaikan uang muka Supplier {id}[ pada {date}][, dipotongkan ke hutang Rp {offsetAmount}][, diterima kembali Rp {cashAmount}][ di {cashAccountId}]

**Error umum**

- 400: Total melebihi sisa uang muka
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem
- 400: Uang muka sudah dibatalkan
- 400 DEPOSIT_OFFSET_SHORT: hutang ke Supplier pada Invoice terbuka bertanggal sampai date tidak cukup untuk offset FIFO.
- 400 DEPOSIT_APPLY_BEFORE_DEPOSIT: tanggal sebelum tanggal uang muka
- 400 DEPOSIT_APPLY_BEFORE_INVOICE: Invoice yang dipilih bertanggal sesudah tanggal offset
- 400 DEPOSIT_APPLY_FUTURE_DATE: tanggal sesudah hari ini
- 400 DEPOSIT_OFFSET_ALLOCATION_SUM: jumlah per Invoice di allocations tidak sama dengan offsetAmount
- 400 DEPOSIT_OFFSET_ALLOCATION_INVALID: Invoice di allocations tidak ditemukan, milik pihak lain, tidak terbuka, dipilih dua kali, atau sisa tagihannya kurang
- 400 DEPOSIT_OFFSET_EXCEEDS_REMAINING: offset melebihi sisa uang muka
- 400 PERIOD_CLOSED: tahun buku tanggal offset tertutup
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUND_BEFORE_DEPOSIT: tanggal refund kas sebelum tanggal uang muka
- 400 DEPOSIT_REFUND_FUTURE_DATE: tanggal refund kas sesudah hari ini
- 400 DEPOSIT_REFUND_EXCEEDS_REMAINING: refund kas melebihi sisa uang muka
- 403: refund kas (cashAmount > 0) tanpa izin modul Pembayaran (edit) atau tanpa capability deposit.refund

**Tool terkait:** [`vdep_balance`](#vdep_balance), [`vdep_apply`](#vdep_apply), [`vdep_refund_list`](#vdep_refund_list), [`vdep_refund_cancel`](#vdep_refund_cancel), [`vdep_refund_payment_cancel`](#vdep_refund_payment_cancel)

### vdep_refund_cancel

**Ringkasan:** Membatalkan satu refund kas uang muka supplier lewat ID jurnalnya (untuk refund lama yang hanya berupa jurnal; jurnal milik dokumen refund PAY membatalkan dokumen itu): jurnal refund dibatalkan, refundedAmount uang muka turun sebesar refund, saldo uang muka supplier dipulihkan. Pakai journalEntryId dari vdep_refund_list. Setelah semua refund dibatalkan, uang mukanya bisa dibatalkan (vdep_cancel). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `vendor_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/vendor-deposits/:id/refunds/:journalId/cancel` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Payment uang muka. |
| `journalId` | path | `string` | ya | ID jurnal refund (journalEntryId dari vdep_refund_list). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal refund. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_refund_cancel",
  "args": {
    "id": "<id>",
    "journalId": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan refund uang muka Supplier <id>. Jurnalnya dibatalkan dan saldo uang mukanya kembali"
}
```

**Isi hasil:** { message: 'Refund uang muka dibatalkan.', journalEntryId, entryNumber, amount, refundedAmount }.

**Efek pembukuan/stok:** Batalkan jurnal refund (DR Kas/Bank / CR 1.3 Uang Muka Pembelian): jurnal Cancelled, ledger isCancelled, saldo akun dibalik. refundedAmount uang muka berkurang sebesar refund, party.depositBalance bertambah.

**Teks konfirmasi:** Batalkan refund uang muka Supplier {id}. Jurnalnya dibatalkan dan saldo uang mukanya kembali

**Prasyarat**

- Jurnal refund belum dibatalkan dan tahun bukunya masih terbuka.
- Pengguna memiliki capability doc.cancel.

**Error umum**

- 400 DEPOSIT_REFUND_MISMATCH: jurnal bukan refund dari uang muka ini, atau jurnal lama tanpa tanda sumber yang bentuknya bukan jurnal refund modul Uang Muka (mis. jurnal manual bernarasi "Refund UM ..."), atau refund lama yang tidak bisa dicocokkan dengan aman (koreksi lewat jurnal manual)
- 400 STALE_STATUS: refund sudah dibatalkan (juga hasil klik ganda/retry; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku jurnal refund tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUND_OVER_CANCEL: jumlah refund melebihi refundedAmount tercatat; koreksi lewat jurnal manual
- 400: uang muka tidak ditemukan atau bukan tipe uang muka supplier (uang muka berstatus Cancelled tetap boleh: data lama yang dibatalkan saat masih ada refund dikoreksi dengan membatalkan refundnya)
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 DEPOSIT_REFUND_MISMATCH: jurnal milik dokumen refund PAY dari uang muka lain

**Tool terkait:** [`vdep_refund_list`](#vdep_refund_list), [`vdep_cancel`](#vdep_cancel), [`vdep_refund_payment_cancel`](#vdep_refund_payment_cancel)

### vdep_refund_list

**Ringkasan:** Daftar refund kas satu uang muka supplier (dokumen refund PAY dan jurnal refund lama), terbaru dulu, termasuk yang sudah dibatalkan: nomor jurnal, tanggal, jumlah, akun kas/bank, status, dan siapa/alasan pembatalannya. Jurnal lama tanpa tanda sumber hanya tampil bila bentuknya persis jurnal refund modul Uang Muka (jurnal manual bernarasi serupa tidak ikut).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `vendor_deposit` / `view`)
- **Handler:** `GET /api/vendor-deposits/:id/refunds` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Payment uang muka. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_refund_list",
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
  "data": "<{ data: [{ refundPaymentId, paymentNumber, journalEntryId, entryNumber, date, amount, stat>"
}
```

**Isi hasil:** { data: [{ refundPaymentId, paymentNumber, journalEntryId, entryNumber, date, amount, status, narration, cashAccount, cancelledAt, cancelledById, cancelReason }] } (refundPaymentId/paymentNumber null untuk refund lama yang hanya berupa jurnal).

**Error umum**

- 404: uang muka supplier tidak ditemukan

**Tool terkait:** [`vdep_refund`](#vdep_refund), [`vdep_refund_cancel`](#vdep_refund_cancel), [`vdep_refund_payment_cancel`](#vdep_refund_payment_cancel)

### vdep_refund_payment_cancel

**Ringkasan:** Membatalkan satu dokumen refund kas uang muka supplier (Pembayaran PAY tipe VendorDepositRefund): dokumen Cancelled, jurnal JV-<PAY> dibatalkan, refundedAmount uang muka turun sebesar refund, saldo uang muka supplier dipulihkan. Pakai refundPaymentId dari vdep_refund_list (refund lama tanpa dokumen: vdep_refund_cancel). Setelah semua refund dibatalkan, uang mukanya bisa dibatalkan (vdep_cancel). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `vendor_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/vendor-deposits/refunds/:id/cancel` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen refund (refundPaymentId dari vdep_refund_list). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di dokumen dan jurnal refund. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_refund_payment_cancel",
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
  "confirm": "Batalkan refund uang muka Supplier <id>. Jurnalnya dibatalkan dan saldo uang mukanya kembali"
}
```

**Isi hasil:** { message: 'Refund uang muka dibatalkan.', id, paymentNumber, status, journalEntryId, entryNumber, amount, refundedAmount }.

**Efek pembukuan/stok:** Dokumen refund Cancelled; batalkan jurnal JV-<PAY> (DR Kas/Bank / CR 1.3 Uang Muka Pembelian): jurnal Cancelled, ledger isCancelled, saldo akun dibalik. refundedAmount uang muka berkurang sebesar refund, party.depositBalance bertambah.

**Teks konfirmasi:** Batalkan refund uang muka Supplier {id}. Jurnalnya dibatalkan dan saldo uang mukanya kembali

**Prasyarat**

- Dokumen refund belum dibatalkan dan tahun buku jurnalnya masih terbuka.
- Pengguna memiliki capability doc.cancel.

**Error umum**

- 400 DEPOSIT_REFUND_NOT_FOUND: tidak ada dokumen refund uang muka supplier dengan ID itu
- 400 STALE_STATUS: refund sudah dibatalkan (juga hasil klik ganda/retry; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku jurnal refund tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUND_OVER_CANCEL: jumlah refund melebihi refundedAmount tercatat; koreksi lewat jurnal manual
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter

**Tool terkait:** [`vdep_refund_list`](#vdep_refund_list), [`vdep_refund_cancel`](#vdep_refund_cancel), [`vdep_cancel`](#vdep_cancel)

### vdep_summary

**Ringkasan:** Ringkasan KPI uang muka Supplier (total, terpakai, sisa) untuk filter yang sama dengan daftar ber-paging.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `vendor_deposit` / `view`)
- **Handler:** `GET /api/vendor-deposits/summary` (src/routes/vendorDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | `string` | tidak | Active \| PartiallyUsed \| FullyUsed \| Draft \| Submitted \| Cancelled. |
| `partyId` | query | `string` | tidak | ID Supplier. |
| `startDate` | query | `date` | tidak | Tanggal dari. |
| `endDate` | query | `date` | tidak | Tanggal sampai. |
| `search` | query | `string` | tidak | Pencarian. |

**Contoh pemanggilan**

```json
{
  "tool": "vdep_summary",
  "args": {
    "status": "<status>",
    "partyId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Total uang muka, total teraplikasi, total sisa, jumlah dokumen.>"
}
```

**Isi hasil:** Total uang muka, total teraplikasi, total sisa, jumlah dokumen.

**Tool terkait:** [`vdep_list`](#vdep_list)

