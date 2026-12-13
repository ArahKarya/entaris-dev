Toolset **pembelian** memungkinkan AIRA melihat dan menjalankan rantai pengadaan Entaris: Purchase Order (PO), Penerimaan Barang (STT/BPB), Invoice Pembelian (PI), Retur Pembelian (RB), dan Uang Muka Vendor. Tool baca (daftar, detail, ringkasan, pratinjau three-way match) aman dipanggil otomatis. Tool tulis membuat dokumen perencanaan atau posting ke stok dan buku besar, sehingga setiap penulisan melewati konfirmasi/persetujuan; pembatalan dan pembayaran selalu bertingkat kritis.

### Alur bisnis

Rantai dokumen pembelian (Phase 4+). Setiap langkah **independen**: PO boleh dilewati, dan PI boleh dibuat tanpa STT (mode legacy/standalone).

```
PO (perencanaan, tanpa GL/stok)
  -> (opsional, tautan purchaseOrderId)
STT/BPB (stok masuk + accrual hutang belum tagih)
  -> (opsional, tautan goodsReceiptItemId pada baris PI)
PI (harga aktual + selisih harga + hutang usaha riil)
  -> Pembayaran "Pay" (toolset kas-bank, tool pay_record)
STT (belum ditagih) atau PI -> Retur Pembelian (RB)
```

**Purchase Order (PO)**
- Status dokumen: `Draft` -> `Submitted` -> (`Cancelled`). PO bisa **Umum** (`partyId` kosong, boleh dipenuhi pemasok mana pun) atau **Khusus** (terikat satu pemasok).
- `po_create` dengan `saveAs=draft` menyimpan Draft; `saveAs=submit` (default) langsung mengajukan. `po_submit` mengajukan Draft yang sudah ada.
- Jika ada `ApprovalRule` aktif untuk dokumen `PurchaseOrder` dan grand total >= `minAmount`, PO **tetap Draft** dengan `approvalStatus=Pending` + `ApprovalRequest`. Setelah disetujui -> `Submitted`; ditolak -> kembali Draft dengan `approvalNote`. Di daftar, kondisi ini tampil sebagai `displayStatus=PendingApproval` (filter `status=PendingApproval`).
- `po_update` mengganti seluruh item selama PO belum dipakai STT/PI aktif dan tidak menunggu persetujuan. Pada PO Submitted, kenaikan grand total yang melampaui batas ApprovalRule ditolak.
- `po_delete` hanya untuk Draft. PO yang sudah dipesan **dibatalkan** (`po_cancel`), bukan dihapus.
- `po_close` = **short-close**: status tetap `Submitted`, `closedAt` terisi, sisa kuantitas dianggap tidak datang; PO tidak bisa dipakai STT baru. Alasan wajib (min 5 karakter).
- Status penerimaan turunan (`receiptStatus`): `unreceived`, `partial`, `full`, `closed` (dari `qtyReceived` vs `quantity` item). `isOverdue` = PO terbuka dengan tanggal kirim lewat dan belum lengkap diterima.

**Penerimaan Barang (STT/BPB)**
- Nomor `STT-...`. `gr_create` langsung berstatus `Submitted` (tidak ada draft): memposting stok masuk per gudang dan jurnal accrual.
- STT terkait PO dicek terhadap baris PO: setiap baris harus terhubung ke baris PO (`purchaseOrderItemId`, atau otomatis bila barangnya tepat satu kali ada di PO; baris PO tanpa barang selalu dipilih eksplisit), selain itu `GR_PO_LINE_REQUIRED` dan barang di luar PO dicatat dengan STT terpisah tanpa PO; barang harus sama (baris PO tanpa barang menerima barang apa pun, tercatat di jejak audit), satuan harus sama (`GR_PO_UNIT_MISMATCH`; tidak ada konversi satuan, ubah PO ke satuan stok), dan qty per baris PO (baris STT ke baris PO yang sama dijumlah) tidak boleh membuat `qtyReceived` melebihi qty PO x (1 + toleransi `RECEIPT_OVER_TOLERANCE_PCT`, default 0%) (`GR_OVER_RECEIPT`, pesan menyebut sisa). Hanya pemegang `approval.bypass` (default Admin) yang boleh meloloskan dengan `overReceiptReason` minimal 10 karakter; role lain yang mengirim alasan ditolak 403 `GR_OVER_RECEIPT_FORBIDDEN`. Staf yang menerima lebih dari PO meminta PO diubah dulu; jangan mengulang `gr_create` dengan alasan atas nama staf.
- Harga di STT **tidak wajib**. Bila `lockedUnitCost` = 0/kosong, harga provisional = harga bersih baris PO tertaut (`estimatedRate x (1 - diskon/100)`, sebelum PPN; satuan dan item sudah dijamin sama dengan baris PO); STT tanpa PO memakai `averageCost` saat ini. Harga aktual baru muncul di PI.
- Terkait PO: PO harus `Submitted`, belum ditutup, belum dibatalkan. `qtyReceived` item PO bertambah.
- **Barang titipan pelanggan** (`isCustomerOwned=true`, jasa repros): nilai dan GL nol, tidak boleh terkait PO, dan tidak pernah ditagih PI. Ditolak (`GR_CUSTOMER_OWNED_OWN_STOCK`) ke item yang punya stok milik perusahaan, dan STT barang perusahaan ditolak dengan kode yang sama ke item yang berisi barang titipan Customer; pakai item terpisah untuk barang titipan.
- `gr_pending` = STT `Submitted` yang masih punya sisa belum ditagih (status tagihan `Unbilled` atau `Partial`; STT yang baru ditagih sebagian tetap muncul), bukan legacy, bukan titipan, untuk satu pemasok. Dipakai saat menyusun PI. Tiap baris membawa `unbilledQty` (sisa belum ditagih) dan `billingStatus`; baris yang sudah habis ditagih tidak ikut. Qty Invoice per baris paling banyak `unbilledQty`.
- Filter daftar STT (`status`): `Uninvoiced` (masih ada sisa belum ditagih, termasuk yang ditagih sebagian), `Invoiced` (sudah ditagih, penuh atau sebagian), `CustomerOwned`, `Cancelled`, `Draft`, `Submitted`. STT virtual hasil backfill PI lama (`isLegacyBackfill=true`) disembunyikan kecuali `includeLegacy=true`.

**Invoice Pembelian (PI)**
- Status: `Draft`, `Submitted`, `PartiallyPaid`, `Paid`, `Overdue`, `Cancelled`. `outstanding` = sisa hutang ke pemasok.
- Barang persediaan masuk hanya lewat STT: baris berbarang tanpa `goodsReceiptItemId` ditolak. PI **tertaut STT** (baris dengan `goodsReceiptItemId`): stok **tidak** dibuat ulang; PI hanya memposting hutang riil dan selisih harga; `STT.invoiceId` terisi (Invoice aktif pertama, tampilan saja). PI tanpa STT hanya berisi baris jasa/biaya.
- **Tagihan bertahap** (`billingMode` per baris STT): satu baris STT boleh ditagih beberapa Invoice. `partial` = tagihan bertahap: menagih qty fisik (tanpa refaksi, kalau tidak `PI_PARTIAL_REFAKSI`), baris STT tetap punya sisa (kecuali qty-nya tepat sisa). `final` = tagihan penutup: menutup seluruh sisa baris STT, boleh lebih kecil karena refaksi. Tanpa `billingMode` = penutup (perilaku lama). Selalu tanyakan dan kirim pilihan ini; baris yang sudah tidak punya sisa ditolak `PI_RECEIPT_LINE_BILLED`, STT backfill legacy ditolak `PI_RECEIPT_LEGACY_BACKFILL`. Status tagihan STT: `Unbilled`, `Partial`, `Billed`.
- Baris **jasa/biaya** (tanpa `inventoryItemId` dan tanpa `goodsReceiptItemId`, termasuk barang bernama bebas) wajib `accountId`: akun beban atau biaya dibayar dimuka yang aktif dan rinci (daftar: `coa_flat` dengan `rule=purchase_line`). Aset tetap, uang jaminan, uang muka karyawan, akun pajak, akun kontrol, kelompok Persediaan, akun grup dan nonaktif ditolak (`ACCOUNT_*`, `PURCHASE_LINE_INVENTORY`); tanpa akun ditolak `PI_LINE_ACCOUNT_REQUIRED`. Baris jasa tidak pernah masuk Persediaan.
- **Biaya perolehan** (mis. ongkos angkut gabah): tandai baris jasa `isLandedCost=true` (tanpa akun). Bersama `biayaLain` yang tidak diberi `biayaLainAccountId`, nilainya disebar ke baris STT Invoice yang sama menurut DPP (harga x qty setelah diskon − potongan, tanpa PPN/PPh); sisa pembulatan ke baris STT terakhir. Tanpa baris STT keduanya ditolak (`PI_LANDED_COST_NO_RECEIPT`): pilih akun. `biayaLain` dengan `biayaLainAccountId` diposting ke akun itu dan tidak disebar.
- **Voucher biaya perolehan lintas Supplier** (mis. Invoice transporter untuk angkut gabah petani): baris `isLandedCost` memilih `landedTargets` (baris STT Supplier mana pun, cari dengan `gr_landed_targets`) dan `landedBasis` (`DPP` = qty x biaya STT, bawaan; `QTY` = qty fisik). Invoice tidak butuh baris STT sendiri. STT tujuan harus `Submitted`, bukan titipan Customer, bukan legacy, diterima pada atau sebelum tanggal Invoice (`PI_LANDED_TARGET_AFTER_INVOICE`), dan bukan baris yang ditagih Invoice itu sendiri (`PI_LANDED_TARGET_INVALID`). Hutang ke Supplier Invoice ini; Hutang Belum Tagih Supplier STT tidak tersentuh. STT tujuan tidak bisa dibatalkan selama voucher aktif (`GR_LANDED_COST_ACTIVE`); voucher tidak bisa direvisi harganya (`PI_REVISE_LANDED_EXTERNAL`): batalkan lalu buat ulang.
- PPh pada baris jasa mengurangi nilai beban (belum dicatat sebagai hutang PPh).
- `pi_update` hanya mengubah `notes` dan `dueDate` (bukan baris/harga). Koreksi harga setelah posting = `pi_revise_price`.
- Aturan keras baris tertaut STT (dicek saat posting, saat diantrekan untuk persetujuan, dan saat diajukan ulang): barang, gudang dan satuan mengikuti baris STT (boleh dikosongkan; nilai lain ditolak `PI_LINE_STT_MISMATCH`, satuan tidak dikonversi), dan qty (timbanganDiterima bila diisi) tidak boleh melebihi sisa baris STT yang belum ditagih (`PI_QTY_OVER_RECEIPT`). Selisih timbangan Supplier yang lebih besar dicatat lewat STT tambahan.
- Aturan lunak terhadap PO (dicek saat posting): harga bersih baris di atas harga PO bersih + 2%, atau baris PO yang tertagih melebihi qty PO bersama Invoice aktif lain. Role bypass wajib mengisi `matchOverrideReason` (minimal 10 karakter, kalau tidak `PI_MATCH_OVERRIDE_REQUIRED`); role lain masuk antrean dan penyetuju wajib menulis catatan minimal 10 karakter yang menjadi alasan (`PI_MATCH_APPROVAL_NOTE_REQUIRED`). Alasan, pemberi alasan, dan hasil pencocokan disimpan di Invoice. Harga di bawah PO dan qty di bawah STT hanya ditandai.
- `pi_match_preview` memberi three-way match PO-STT-faktur untuk draf baris yang belum disimpan, termasuk qty PO yang sudah ditagih Invoice aktif lain (`otherBilledQty`) dan kelebihannya (`overOrderedQty`); jalankan sebelum `pi_create` untuk tahu apakah alasan dibutuhkan. `pi_get` menyertakan ringkasan `match` yang sama (Invoice itu sendiri tidak dihitung dua kali).
- Pembayaran PI dilakukan lewat toolset **kas-bank** (`pay_record` tipe `Pay`), atau lewat aplikasi uang muka (`vdep_apply`).

**Retur Pembelian (RB)**
- Satu retur merujuk tepat satu sumber: satu Invoice (barang yang sudah ditagih, `purchaseInvoiceId` + `purchaseInvoiceItemId` per baris) atau satu STT (hanya sisa yang belum ditagih, `goodsReceiptId` + `goodsReceiptItemId`). Barang STT yang sudah ditagih diretur dari Invoice-nya (`PURCHASE_RETURN_OVER_UNBILLED`). Qty dalam satuan stok. Selalu jalankan `pret_eligible` (id Invoice atau STT) dulu: `remaining` per baris, `apUnitValue`, `earliestReturnDate`, dan `blockedCode` per baris/dokumen.
- Nilai hutang per qty: nilai baris Invoice / qty fisik yang ditutup baris itu (tagihan bertahap dan refaksi dinilai benar), atau biaya STT untuk retur dari STT. Porsi biaya perolehan tidak dikembalikan.
- Tanggal tidak boleh sebelum Invoice/STT sumbernya (`PURCHASE_RETURN_BEFORE_SOURCE`); barangnya harus ada di gudang (tanpa bypass stok minus). Baris jasa, titipan Customer, dan STT backfill legacy tidak bisa diretur.
- Kelebihan atas sisa hutang Invoice menjadi kredit Supplier (Payment `VendorDeposit`, nomor `referenceNo` = RB) yang muncul di `vdep_list` dan dipakai lewat `vdep_apply` atau direfund lewat `vdep_refund`. Tidak ada refund kas langsung dari retur; kredit itu tidak bisa dibatalkan lewat `vdep_cancel` (`DEPOSIT_FROM_PURCHASE_RETURN`), batalkan returnya.
- Selama ada retur aktif: `pi_cancel` dan `pi_revise_price` ditolak `PI_HAS_ACTIVE_RETURNS`, dan `gr_cancel` atas STT yang barangnya diretur ditolak dengan pesan yang menyebut nomor RB. `pret_cancel` ditolak bila kreditnya sudah dipakai/direfund (`VENDOR_CREDIT_APPLIED` / `VENDOR_CREDIT_REFUNDED`).

**Uang Muka Vendor**
- Uang muka dibuat lewat `pay_record` dengan `paymentType=VendorDeposit` (toolset kas-bank), bukan lewat toolset ini. Toolset ini melihat saldo, mengaplikasikan, membatalkan, dan menyelesaikan (refund/offset).
- `vdep_apply` mengaplikasikan sisa uang muka ke PI pemasok yang sama; `vdep_refund` menyelesaikan sisa lewat offset ke hutang (FIFO PI terlama) dan/atau pengembalian kas.
- `vdep_list` punya dua mode: tanpa `page` (semua uang muka, mode legacy) dan dengan `page` (paging + status turunan `Active`/`PartiallyUsed`/`FullyUsed`).

### Aturan posting

| Langkah | Jurnal / efek |
|---|---|
| PO (buat/ubah/ajukan/tutup/batal) | Tidak ada GL, stok, WAC |
| STT submit (`gr_create`) | DR Persediaan (akun item atau 1.4.0) / CR Hutang Pembelian Belum Ditagih (2.2.3, `ACCRUED_PAYABLE`) sebesar qty x harga. Stok dan nilai persediaan masuk, rata-rata dari nilai. Bila stok item sedang minus, bagian yang menutupnya dinilai ulang pada harga STT: jurnal otomatis terpisah HPP lawan Persediaan (baris Revaluation "Penyelesaian Stok Minus"); biaya batch STT tetap harga STT. Titipan pelanggan: nilai dan GL nol |
| STT batal (`gr_cancel`) | Jurnal `JV-{stt}` dibatalkan (void, tanpa `JV-{stt}-CXL`): ledger-nya batal, saldo 1.4.0 dan Hutang Belum Tagih dibalik per baris; stok dan nilainya dibalik sebesar debit Persediaan jurnal STT; `qtyReceived` PO dikurangi. Ditolak selama ada baris STT yang masih ditagih PI aktif (`GR_LINE_INVOICED`) atau masih menerima biaya perolehan dari PI aktif (`GR_LANDED_COST_ACTIVE`, 409); bila barang item itu sudah keluar sejak STT diterima, selisih nilai yang ikut keluar dikoreksi otomatis (true-up): satu jurnal bertanggal hari pembatalan, Persediaan lawan COGS (409 `TRUE_UP_PRE_BASELINE` untuk gerakan dari sebelum nilai awal buku nilai) |
| PI tanpa STT (`pi_create`, role bypass) | Hanya baris jasa/biaya: DR akun baris (beban atau biaya dibayar dimuka; negatif = CR) dan DR akun `biayaLainAccountId` / CR Hutang Usaha (2.1.1). Baris item inventori wajib tertaut ke baris STT dan ditolak bila tidak; stok (termasuk penyelesaian stok minus, baris "Penyelesaian Stok Minus") masuk lewat STT, bukan invoice |
| PI dari STT | DR Hutang Belum Tagih (`ACCRUED_PAYABLE`) sebesar akrual yang dibalik / CR Hutang Usaha (2.1.1); stok tidak dibuat ulang. Tagihan bertahap membalik round(qty tagih x biaya STT, 2); tagihan penutup membalik sisa akrual baris STT (akrual penuh − yang dibalik Invoice aktif lain − retur STT), jadi Hutang Belum Tagih baris itu habis tanpa sisa sen. Baris jasa yang bukan biaya perolehan: DR akun barisnya. Selisih harga (nilai baris + porsi biaya perolehan) vs akrual yang dibalik dibagi per item atas semua baris STT item itu sekaligus, dengan qty yang ditutup sebagai dasar dan stok item saat itu sebagai batas: porsi barang yang masih di stok = baris Revaluation buku nilai (mutasi STT tidak ditimpa; biaya batch = nilai buku: nilai STT + Revaluation-nya) DR/CR Persediaan; porsi barang yang sudah keluar (dan penurunan melebihi nilai stok, atau stok minus) DR/CR Selisih Harga Pembelian (akun terpetakan, bawaan 5.11), tidak pernah ke HPP |
| Voucher biaya perolehan lintas Supplier (`pi_create`, baris `isLandedCost` + `landedTargets`) | CR Hutang Usaha (Supplier Invoice ini). Per item STT tujuan (semua tujuan item itu sekaligus, dasar qty STT tujuan, batas stok item): porsi barang yang masih di stok = baris Revaluation `PurchaseLandedCost` atas mutasi STT tujuan (mutasi tidak ditimpa; biaya batch = nilai buku) DR Persediaan item; porsi barang yang sudah keluar DR Selisih Harga Pembelian (5.11), tidak pernah ke HPP. Hutang Belum Tagih Supplier STT tidak tersentuh. Batal voucher membalik Revaluation-nya (barang yang keluar sesudahnya: true-up ke HPP) |
| Revisi harga PI (`pi_revise_price`) | Nilai baris yang direvisi dihitung ulang penuh (harga, opsional diskon/PPN %/PPh %/potongan; qty tidak bisa direvisi); delta = nilai baru - nilai lama, dibagi dengan aturan yang sama dengan PI (per item, dasar qty STT yang ditutup baris itu, batas stok item saat ini): porsi masih di stok -> baris Revaluation buku nilai + Persediaan (rata-rata tidak pernah negatif); porsi sudah keluar dan penurunan melebihi nilai stok -> akun Selisih Harga Pembelian terpetakan (bawaan 5.11), tidak pernah ke HPP. Baris jasa: ke akun barisnya bila lolos aturan akun baris, selain itu (baris lama berakun Persediaan) ke Selisih Harga Pembelian. Baris biaya perolehan boleh direvisi: selisih nilainya dibagi ke baris STT menurut DPP sesudah revisi (porsi lama tetap) dan tercatat di alokasi biaya perolehan Invoice per revisi; di Invoice lama yang barangnya tidak semua dari STT ditolak `PI_REVISE_LANDED_NO_RECEIPT`. Revisi baris lain tidak menyebar ulang porsi biaya perolehan. Baris barang Invoice lama tanpa STT menyesuaikan mutasi stok masuk Invoice itu (tanpa mutasi: `PI_REVISE_NO_RECEIPT_MOVEMENT`). Baris yang nilai tersimpannya tidak sama dengan hitungan syaratnya sendiri (sisa revisi versi lama) ditolak `PI_REVISE_AMOUNT_DRIFT`. Lawan selalu Hutang Usaha (akun AP terpetakan, bawaan 2.1.1). Satu jurnal `JV-<noPI>-REV-<n>` bertanggal hari revisi. Revisi turun melebihi sisa hutang: Hutang Usaha didebit sebesar sisa hutang (Invoice menjadi lunas) dan sisanya DR Uang Muka Pembelian (ber-Supplier) di jurnal yang sama sebagai kredit Supplier (Payment `VendorDeposit` tanpa jurnal milik revisi, baris alokasi negatif di Invoice); kredit itu bisa dipakai di Invoice lain atau di-refund, tidak bisa dibatalkan dari menu uang muka (`DEPOSIT_FROM_PURCHASE_REVISION`). Batal Pay atau aplikasi uang muka atas Invoice itu melepas kredit yang belum dipakai sejauh yang dibuka kembali, yang terkecil dulu, sebagian bila kreditnya lebih besar (jurnal `JV-<noPI>-REV-<n>-REL`, lalu `-REL-2` dst., DR Hutang Usaha / CR Uang Muka Pembelian); kredit yang sudah dipakai atau di-refund menolak pembatalan itu dan batal PI dengan `PI_REVISION_CREDIT_ACTIVE`, begitu juga refund Pay (VendorRefund) yang melebihi grand total − sisa hutang Invoice itu. Jurnal dan riwayat revisi ikut dibatalkan bila PI dibatalkan |
| PI batal (`pi_cancel`) | Reverse GL, stok yang dibuat PI dibalik (ditolak `STOCK_INSUFFICIENT` bila gudangnya tidak cukup, kecuali `allowNegativeStock` + alasan dengan capability `inventory.negative_stock`), Revaluation selisih harga milik PI (landed cost dan revisi) dibalik sebesar nilainya dan jurnal revisinya dibatalkan (bila barangnya sudah keluar sejak itu, bagian selisih yang ikut keluar dikoreksi otomatis ke COGS; sisa nilai saat stok 0 disapu ke COGS), qty STT yang ditutupnya kembali menjadi sisa yang bisa ditagih (status tagihan STT dihitung ulang; `invoiceId` STT pindah ke Invoice aktif lain atau dikosongkan; tautan baris Invoice ke STT tetap sebagai riwayat; alokasi biaya perolehannya ditandai batal). Invoice yang masih punya jurnal revisi harga lama tanpa kunci (dari sebelum buku nilai) ditolak `PI_LEGACY_REVISION_ACTIVE` (409); akuntan membuat jurnal koreksi |
| Retur Pembelian (`pret_create`, role bypass) | Stok keluar pada rata-rata item (batch = mutasi STT sumber). JV-RB: sumber Invoice DR Hutang Usaha (ber-Supplier) sampai sisa hutang Invoice + DR Uang Muka Pembelian (1.3, kredit Supplier) untuk kelebihannya; sumber STT DR Hutang Belum Ditagih (2.2.3, ber-Supplier). CR Persediaan sebesar nilai keluar; selisih rata-rata vs nilai hutang ke Selisih Harga Pembelian (5.11). Revaluation Invoice tidak dibalik |
| Batal retur pembelian (`pret_cancel`) | Mutasi keluar dibalik (barang yang keluar lagi sejak retur: true-up ke COGS pada hari pembatalan), JV-RB di-void, sisa hutang Invoice naik lagi, kredit Supplier dilepas (depositBalance turun); retur dari STT mengembalikan qty yang bisa ditagih |
| Aplikasi uang muka (`vdep_apply`) | DR Hutang Usaha (2.1.1) / CR Uang Muka Vendor (1.3); outstanding PI turun |
| Refund/offset uang muka (`vdep_refund`) | Offset: DR 2.1.1 / CR 1.3. Refund kas: DR Kas/Bank / CR 1.3 |
| Batal refund uang muka (`vdep_refund_cancel`) | Jurnal refund kas di-void; `refundedAmount` turun dan saldo uang muka pemasok pulih |
| Batal uang muka (`vdep_cancel`) | Soft-cancel jurnal (DR 1.3 / CR Kas-Bank dibalik) |

PPN, PPh dan potongan item dilebur ke nilai baris. Hanya baris `isLandedCost` dan `biayaLain` tanpa akun yang menjadi biaya perolehan barang (disebar menurut DPP, atau ke `landedTargets` menurut DPP/QTY); baris jasa lain ke akunnya sendiri. Total debit selalu sama dengan total kredit.

### Persetujuan

- **Gate `needsApproval(role)`**: role tanpa capability `approval.bypass` (default hanya Admin yang bypass). Untuk `pi_create` role non-bypass menghasilkan **HTTP 202** `{ pendingApproval: true, request }` dan **tidak ada** dokumen/GL/stok sampai disetujui (`ApprovalRequest` tipe `PurchaseInvoice`; eksekusi memakai pengaju sebagai aktor). Admin langsung memposting.
- `pi_revise_price` non-bypass: antrian `PurchaseInvoiceRevisePrice` (HTTP 202). Satu permintaan Pending per PI (409 bila duplikat). Saat diajukan revisi dihitung sebagai pratinjau (tanpa efek) dan hasilnya disimpan sebagai `previewTotalDelta` dan `previewLines` (syarat lama/baru dan nilai per baris, ditampilkan ke penyetuju) bersama snapshot `_before`; saat disetujui, hasil yang beda lebih dari Rp 0,01 ditolak `REVISION_PREVIEW_CHANGED`, dan pengajuan lama tanpa pratinjau ditolak `REVISION_PREVIEW_MISSING` (ajukan ulang).
- Sebelum `pi_revise_price`, `pi_revise_preview` menghitung revisi yang sama tanpa menyimpan apa pun (transaksi dibatalkan) dan tanpa antrian: selisih total, porsi stok/5.11/akun baris jasa, grand total dan sisa hutang baru. Penolakannya sama dengan revisi sungguhan. Riwayat revisi ada di `revisions` pada `pi_get`.
- `pret_create` non-bypass: antrian `PurchaseReturn` (HTTP 202) sesudah cek yang sama dengan posting kecuali stok; nilai dihitung ulang dari sumbernya saat disetujui (penolakan saat itu membuat pengajuan tetap Pending). Pengajuan yang diminta revisi bisa diajukan ulang dengan payload yang diperbaiki.
- PO: persetujuan berbasis `ApprovalRule` (nilai minimum), bukan role. Hasil: PO Draft + `approvalStatus=Pending`.
- Pembatalan (`po_cancel`, `po_close`, `gr_cancel`, `pi_cancel`, `pret_cancel`, `vdep_apply_cancel`, `vdep_refund_cancel`) butuh capability `doc.cancel` (default hanya Admin). Catatan: `vdep_cancel` (batal uang muka) **tidak** dijaga capability, hanya izin edit modul `vendor_deposit`.
- STT dan `vdep_apply`/`vdep_refund` tidak melewati antrian approval: langsung memposting.

### Jebakan umum

- **STT tidak punya harga wajib.** Jangan menyimpulkan nilai persediaan dari STT; nilai aktual ada di PI. Selisih antara harga provisional STT dan harga PI masuk ke 5.11.
- **Membatalkan STT yang sudah ditagih** ditolak sampai PI-nya dibatalkan; PI yang sudah punya pembayaran teralokasi atau uang muka aktif juga tidak bisa dibatalkan (batalkan pembayaran/aplikasi dulu). Urutan pembatalan: pembayaran/aplikasi uang muka -> Retur Pembelian -> PI -> STT.
- `gr_cancel` menolak bila stok tidak cukup untuk dibalikkan (barang sudah dipakai/dijual). Opsi `allowNegativeStock` + `negativeStockReason` (min 10 karakter) hanya untuk override Admin, dan bila barang item itu sudah keluar, selisih nilainya dikoreksi otomatis (true-up) ke COGS pada hari pembatalan.
- STT titipan pelanggan tidak muncul di `gr_pending` dan tidak bisa ditagih; jangan menaut ke PO.
- PO Draft tidak dibatalkan, tetapi dihapus; PO Submitted tidak dihapus, tetapi dibatalkan atau ditutup.
- `po_close` tidak mengubah `status` (tetap `Submitted`); gunakan `receiptStatus=closed` atau `closedAt` untuk mengenalinya.
- `pi_create` bisa mengembalikan 202 (antrian) alih-alih dokumen. Jangan menganggap PI sudah ada sebelum disetujui.
- `vdep_apply` mensyaratkan pemasok uang muka dan PI sama, serta jumlah tidak melebihi sisa uang muka maupun outstanding PI.
- Format tanggal selalu `YYYY-MM-DD`. ID bertipe UUID kecuali dinyatakan lain.
- Yang **tidak ada** di kode saat ini: tool khusus persetujuan PO tahap lanjut (approval-nya lewat `ApprovalRule` + toolset persetujuan), outstanding PO dan kinerja pemasok ada di toolset **laporan** (`/api/reports/po-outstanding`, `/api/reports/supplier-performance`), bukan di toolset ini.

### Peta istilah

| Istilah bisnis | Padanan di sistem |
|---|---|
| PO / Pesanan Pembelian | `PurchaseOrder`, nomor `PO-...`, status `Draft/Submitted/Cancelled` |
| PO Umum / PO Khusus | `partyId` kosong / terisi |
| Tutup PO (short-close) | `po_close`, `closedAt` |
| STT / BPB / Penerimaan Barang | `GoodsReceipt`, nomor `STT-...`; STT/BPB = Bukti Penerimaan Barang (dokumen yang sama) |
| Hutang Belum Tagih / accrual | akun 2.1.5, dibentuk saat STT, dibalik saat PI |
| PI / Faktur Pembelian | `PurchaseInvoice`, nomor `PI-...`, status `Draft/Submitted/PartiallyPaid/Paid/Overdue/Cancelled` |
| Hutang Usaha / AP | akun 2.1.1, `outstanding` pada PI |
| Selisih Harga Pembelian | akun 5.11 (varian harga STT vs PI, revisi harga) |
| Persediaan | akun 1.4.0 (atau akun persediaan per item) |
| WAC / HPP rata-rata | `averageCost` item (weighted average cost) |
| Retur Pembelian / RB | `PurchaseReturn`, nomor `RB-...`, jurnal `JV-RB-...`; modul izin `purchase_return` |
| Kredit Supplier dari retur | `Payment` `VendorDeposit` dengan `referenceNo` = nomor RB (`vendorDepositId` pada retur) |
| Uang Muka Vendor / DP Vendor | akun 1.3, `Payment` tipe `VendorDeposit` |
| Offset uang muka | `vdep_refund` bagian `offsetAmount` |
| Three-way match | pencocokan PO - STT - PI (`pi_match_preview`, `match` pada `pi_get`) |
| Barang titipan | `isCustomerOwned=true` pada STT |
| Revisi harga | `pi_revise_price` (pratinjau `pi_revise_preview`, riwayat `revisions` pada `pi_get`) |
| Timbangan diterima / refaksi | `timbanganDiterima` / `refaksi` pada baris PI (bahan baku curah) |
