Toolset **penjualan** memungkinkan AIRA membaca dan mengoperasikan siklus penjualan Entaris: Pertanyaan Customer (permintaan prospek), Penawaran, Pesanan Penjualan (Sales Order/SO), Surat Jalan (Delivery Order/DO) termasuk Surat Jalan Sementara (SJS), Invoice Penjualan, Retur Penjualan, dan Uang Muka Customer. Hampir semua tool baca (daftar, detail, ringkasan) aman dipanggil otomatis; tool tulis dipisah menurut dampaknya: dokumen non-posting (draft/status) versus tool yang memposting stok atau jurnal (invoice, DO, retur, uang muka), yang berisiko `critical` (menunggu persetujuan di level Standar, langsung di level Langsung). Master item jasa (`svc_*`) tercatat di toolset master-data tetapi dipakai pada baris invoice.

### Alur bisnis

Rantai dokumen (setiap langkah boleh dilewati; Invoice jasa bisa dibuat langsung; Invoice barang selalu dari Surat Jalan):

```
Inquiry (INQ) -> Penawaran (QO) -> [Sales Order (PSN)] -> Surat Jalan (DO) -> Invoice Penjualan (SI) -> Pembayaran (modul Bank & Kas)
                                        \-> SJS (Surat Jalan Sementara) -> ditautkan ke DO resmi
Invoice -> Retur Penjualan (RN)          Uang Muka Customer -> dipakai/di-offset/di-refund ke Invoice
```

Status per dokumen:

- **Pertanyaan Customer**: `Baru`, `Diproses`, `Dikonversi` (terkunci, hanya lewat `inq_link`), `Hilang` (wajib alasan >= 5 karakter), `Ditutup`. Hanya pertanyaan Customer yang belum Dikonversi boleh dihapus.
- **Penawaran**: `Draft` -> `Sent` (`quot_send`, butuh minimal 1 item dan `validUntil` belum lewat) -> `Accepted` (`quot_accept`) atau `Rejected` (`quot_reject`, alasan wajib). Penawaran `Sent` yang melewati `validUntil` otomatis menjadi `Expired` (job harian). `Cancelled` lewat `quot_cancel` (capability `doc.cancel`; tidak bisa bila sudah dikonversi ke invoice). Hanya `Draft` yang bisa diubah/dihapus. Konversi: `quot_convert_payload` (hanya Accepted) -> `si_create` -> `quot_link`. Catatan: konversi penawaran menuju INVOICE, bukan SO (SO hanya menyimpan `quotationId` sebagai rujukan).
- **Sales Order**: `Draft` -> `Submitted` (`so_submit`) -> `PartiallyDelivered` -> `FullyDelivered` (dihitung otomatis dari baris DO yang tertaut) atau `Cancelled`. SO hanya boleh diubah saat Draft. Over-delivery (kirim melebihi sisa) diperbolehkan dan hanya dicatat log.
- **Surat Jalan (DO)**: dibuat `Submitted`, langsung memotong stok dan menjurnal HPP. Jenisnya (`noteType`): `SALES` penjualan, `SAMPLE` sampel, `DONATION` sumbangan, `REPLACEMENT` pengganti barang rusak, `CONSIGNMENT_RETURN` pengembalian barang titipan Customer. Hanya `SALES` yang ditagih. Bila pengguna tidak jelas menyebut barangnya dijual atau diberikan, tanyakan; jenisnya tidak bisa diganti sesudah dibuat. `billingStatus`: `Unbilled`, `Partial` (sebagian ditagih), `Billed`, `Closed` (sisanya ditutup), `NotBillable`. Filter `do_list`: `Submitted` = masih punya sisa yang bisa ditagih, `Invoiced` = ditagih penuh, `NotBillable` = tidak ditagih.
- **Sisa Surat Jalan**: tiap baris = dikirim - ditagih - diretur sebelum ditagih - ditutup. Satu Surat Jalan boleh ditagih lewat beberapa Invoice.
- **SJS**: `Open` (Terbuka) -> `Linked` (ditautkan ke DO resmi) atau `Cancelled`. Hanya dokumen kirim sementara; tidak menyentuh stok/jurnal/HPP rata-rata dan tidak bisa ditagih.
- **Invoice Penjualan**: tidak ada draft pada alur API — `si_create` langsung memposting; status awal `Submitted` (`Paid` bila total Rp 0), lalu `PartiallyPaid`/`Paid`/`Overdue` mengikuti pembayaran, atau `Cancelled`.
- **Retur**: `Submitted` atau `Cancelled` (Draft ada di enum tetapi tidak dipakai alur normal).
- **Uang muka Customer**: dicatat sebagai Payment bertipe `CustomerDeposit` (dibuat lewat modul Pembayaran, bukan toolset ini). Status turunan `Active`, `PartiallyUsed`, `FullyUsed` dihitung dari jumlah terpakai/refund; status dokumen `Submitted`/`Cancelled`.

### Aturan posting

Hanya langkah berikut yang menyentuh stok/jurnal; semuanya dikerjakan dalam satu transaksi database dan harus seimbang:

| Aksi | Stok | Jurnal Buku Besar |
|---|---|---|
| Pertanyaan Customer, Penawaran, SO (semua status), SJS | Tidak ada | Tidak ada |
| `do_create`, `so_generate_do` | Keluar per item/gudang, unitCost = WAC saat kirim (dikunci) | HPP langsung, bertanggal Surat Jalan: penjualan dan pengembalian titipan JV-COGS-<nomor SJ>, DR HPP / CR Persediaan; sampel, sumbangan, pengganti JV-<nomor SJ>, DR beban jenis itu / CR Persediaan, ditambah PPN Keluaran bila perusahaan PKP dan barangnya kena PPN |
| `do_update` | Hanya selisih qty: baris yang tidak berubah tetap, qty turun kembali pada biaya asli, tambahan dan baris baru pada rata-rata saat ini (tambahan qty di baris yang sama ditolak bila sudah ada barang masuk sesudahnya: pakai baris baru) | Jurnal HPP SJ ikut disesuaikan; bila barang sudah keluar sesudah SJ, qty yang dikembalikan dikoreksi nilainya seperti `do_cancel` (DR/CR Persediaan lawan COGS) |
| `do_patch` | Tidak ada (header saja: sopir, no. mobil, penerima, catatan) | Tidak ada |
| `do_cancel` | Stok dikembalikan | Jurnal HPP SJ dan akrual bulan yang masih terbuka dibatalkan |
| `do_set_prices` | Tidak ada | Akrual bulan yang masih terbuka mengikuti harga baru |
| `do_close_remainder` | Tidak ada | `SHORT` (kurang diterima): tidak ada. `NOT_CHARGED` (diterima, tidak ditagih): DR HPP / CR PPN Keluaran sebesar PPN sisanya |
| `do_reopen_remainder` | Tidak ada | Jurnal penutupannya dibatalkan atau dibalik |
| `do_from_invoice` | Tidak ada (hanya Invoice lama yang memotong stoknya sendiri) | Tidak ada |
| `si_create` | Tidak ada: barangnya sudah keluar lewat Surat Jalan | DR 1.2.1 Piutang Usaha (grand total) [+ DR 1.5.4 PPh bila pphPct>0] / CR akun pendapatan per baris (4.1 Penjualan, 4.2 Pendapatan Jasa, atau akun item jasa/kustom) + CR PPN Keluaran. HPP tetap milik Surat Jalan; hanya Surat Jalan lama yang HPP-nya belum dijurnal mendapat JV-COGS-<nomor SJ> saat itu |
| `si_cancel` | Tidak ada (Invoice lama yang memotong stok sendiri: stok dikembalikan) | Jurnal invoice dibalik; HPP tetap di Surat Jalan, yang terbuka lagi untuk ditagih |
| `si_close_remainder` | Tidak ada | JV-ARJ: DR Pembulatan (peran `ROUNDING_ACCOUNT`) / CR Piutang (Customer) sebesar seluruh sisa tagihan; Invoice Paid |
| `si_close_remainder_cancel` | Tidak ada | Jurnal JV-ARJ dibatalkan; sisa tagihan Invoice dibuka lagi |
| `sret_create` atas Surat Jalan yang belum ditagih (`deliveryOrderId`) | Masuk lagi untuk baris `restock=true` | DR Persediaan / CR akun yang dipakai Surat Jalan itu, sebesar nilai keluarnya; tidak menyentuh Piutang, Pendapatan, atau 4.3. PPN Keluaran barang tanpa ditagih ikut dibalik |
| `sret_create` atas Invoice (`salesInvoiceId`) | Masuk lagi untuk baris `restock=true`, ke gudang Surat Jalan asal kecuali di-override | JV-RN: DR 4.3 Retur Penjualan sebesar DPP neto (porsi qty baris Invoice, setelah porsi potongan dan biaya lain) + DR PPN Keluaran (porsi PPN Invoice asal) / CR 1.2.1 Piutang (sebesar yang mengurangi outstanding) + CR 1.5.4 PPh 23 (porsi PPh Invoice asal) dan CR 2.1.2 Uang Muka Customer (kelebihan, jadi kredit Customer, paling banyak uang yang sudah diterima atas Invoice); angkanya bisa dicek dulu dengan `sret_preview`; JV-COGS-RN: DR Persediaan / CR HPP sebesar nilai masuk stok: porsi nilai mutasi Surat Jalan asal (qty retur / qty SJ; total retur satu baris tidak melebihi nilai itu, retur terakhir mengambil sisanya); stok retur ikut rata-rata |
| `cdep_apply` | Tidak ada | DR 2.1.2 Uang Muka Customer / CR 1.2.1 Piutang Usaha, bertanggal `date` (wajib lewat AIRA): tidak sebelum tanggal uang muka maupun Invoice, tidak sesudah hari ini; sisa uang muka sudah dikurangi refund |
| `cdep_refund` | Tidak ada | Offset bertanggal `date`, satu jurnal per Invoice: DR 2.1.2 / CR 1.2.1 (ke Invoice di `allocations`, atau FIFO ke Invoice terbuka bertanggal sampai `date`, urut jatuh tempo); refund kas: dokumen Pembayaran PAY (`CustomerDepositRefund`, induknya uang muka) dengan jurnal `JV-<PAY>`: DR 2.1.2 / CR Kas/Bank (akun CASH); refund kas butuh izin modul Pembayaran (edit) dan capability `deposit.refund` (bawaan Admin dan Accountant), offset saja tidak |
| `cdep_cancel`, `cdep_apply_cancel` | Tidak ada | Jurnal asal dibalik (soft-cancel ledger, bukan jurnal pembalik) |
| `cdep_refund_payment_cancel`, `cdep_refund_cancel` | Tidak ada | Dokumen refund (per ID dokumen) atau refund lama yang hanya berupa jurnal (per ID jurnal) dibatalkan, jurnal refund kas dibatalkan; `refundedAmount` turun dan saldo uang muka Customer pulih. Menu Jurnal (`je_cancel`) menolak jurnal refund (`JOURNAL_USE_DEPOSIT_REFUND_CANCEL`) |

**Akrual akhir bulan.** Bila tanggal mulainya diisi di Pengaturan > Perusahaan, mengunci bulan (`period_lock_set`) atau tutup buku memposting pendapatan dan PPN Keluaran Surat Jalan yang belum ditagih (Piutang Belum Ditagih), dan jurnal pembaliknya di hari pertama bulan berikutnya. Yang menghalangi: harga atau status PPN yang kosong. Lihat `do_unbilled` dan `period_lock_accruals`; harga baris tanpa Sales Order diisi dengan `do_set_prices`, harga baris Sales Order di Sales Order-nya. Jangan menebak harga.

`unitCostLoaded` baris Invoice hanya menampilkan HPP Surat Jalan per satuan. Pembayaran invoice ada di toolset kas-bank (`pay_record`: DR Kas/Bank / CR Piutang).

### Persetujuan

- **Retur Penjualan** (`sret_create`): bila peran pemanggil tidak punya capability `approval.bypass` (bawaan hanya Admin), dokumen TIDAK dibuat; payload masuk antrian `ApprovalRequest` tipe `SalesReturn` (HTTP 202) dan dieksekusi saat disetujui (aktor = pengaju). Admin/peran bypass langsung memposting (201).
- **Surat Jalan** (`do_create`): antrian persetujuan tipe `DeliveryOrder` muncul untuk barang tanpa ditagih (`SAMPLE`, `DONATION`, `REPLACEMENT`) dari peran tanpa `approval.bypass`, dan untuk stok minus: `allowNegativeStock=true` tanpa capability `inventory.negative_stock`. Perhatikan: `so_generate_do` dan `do_update` TIDAK mengantrikan persetujuan — keduanya menolak dengan 403 bila izin stok minus diminta tanpa capability.
- **Tutup atau buka kembali sisa Surat Jalan** (`do_close_remainder`, `do_reopen_remainder`): peran tanpa `approval.bypass` hanya mengajukan (tipe `DeliveryOrderCloseRemainder`, HTTP 202).
- **Pembatalan** memakai capability `doc.cancel` (bawaan Admin dan Accountant): `quot_cancel`, `proforma_cancel`, `do_cancel`, `si_cancel`, `sret_cancel`, `cdep_cancel`, `cdep_apply_cancel`, `cdep_refund_payment_cancel`, `cdep_refund_cancel`, `si_close_remainder_cancel`, `tdn_cancel`, `svc_delete`. `do_update` juga membutuhkannya. `so_cancel` tidak: cukup izin ubah modulnya.
- Keputusan persetujuan dilakukan di toolset persetujuan; tool penjualan hanya mengantrikan.

### Proforma Invoice (tagihan uang muka)

Proforma (`proforma_*`, nomor PRO, modul `proforma_invoice`) menagih uang muka atau seluruh nilai sebelum barang dikirim. Tidak ada efek stok, jurnal, atau piutang; uangnya baru tercatat saat diterima.

1. `proforma_create`: `validUntil` wajib; `requestedAmount` = uang muka yang ditagih (kosong = seluruh total). Tautkan ke `salesOrderId` atau `quotationId` milik Customer yang sama. Selama Draft: `proforma_update` (isi penuh, baris diganti seluruhnya) atau `proforma_delete`.
2. `proforma_send` menandainya terkirim (Draft -> Sent); sesudah itu tidak bisa diubah. Entaris tidak mengirim apa pun ke Customer: ambil PDF-nya dengan `doc_pdf_get` (`docType` proforma_invoice).
3. Uang masuk: `pay_record` jenis `CustomerDeposit` (toolset kas-bank). Status `Paid`, `PartiallyPaid`, dan `Expired` dihitung dari uang muka yang tertaut dan `validUntil`, bukan disimpan. Tautkan dengan `proformaInvoiceId` (Customer-nya harus sama). Tanpa itu uang mukanya tercatat, tetapi proformanya tetap tampil belum dibayar: jangan mencatatnya lagi.
4. Barang ditagih: `proforma_convert_payload` (hanya Sent) memberi isi untuk `si_create`; baris barang tetap harus dari Surat Jalan. Sesudah Invoice jadi, `proforma_link` (`salesInvoiceId`) mengubahnya menjadi Converted. Uang mukanya **tidak** otomatis dipakai: `cdep_apply`.
5. `proforma_cancel` ditolak bila sudah Converted atau masih ada uang muka aktif yang tertaut. Uang muka yang dicatat tanpa `proformaInvoiceId` tidak ikut diperiksa: lihat `cdep_list` dulu.

### Menutup sisa Surat Jalan

Untuk sisa yang tidak akan ditagih. Tanyakan dulu apa yang terjadi, jangan memilih sendiri:

1. Barangnya kembali ke gudang -> bukan penutupan: `sret_create` dengan `deliveryOrderId`.
2. Customer menerima kurang dari Surat Jalan (susut di jalan, salah timbang) -> `do_close_remainder` `kind=SHORT`. Tidak ada PPN terutang.
3. Customer menerima barangnya tetapi tidak ditagih -> `kind=NOT_CHARGED`. PPN-nya tetap terutang dan menjadi biaya.

Sebutkan nilai dan PPN sisanya (`do_get`, `rest`) sebelum menutup. `reason` (10 sampai 500 karakter) dari pengguna. Salah tutup: `do_reopen_remainder` dengan `closureId` dari `rest.closures`.

### Tool pencatatan lain

- Penawaran: `quot_create`, `quot_update` (isi penuh), `quot_delete`, hanya selama Draft. Pesanan Penjualan: `so_create`, `so_update`, hanya selama Draft.
- Pertanyaan Customer: `inq_update` (isi penuh, baris diganti), `inq_set_status` (`Hilang` wajib alasan), `inq_delete` (permanen, tidak untuk yang sudah Dikonversi).
- SJS: `tdn_create`, `tdn_update` (hanya Open), `tdn_link` menautkannya ke Surat Jalan resmi yang sudah ada.
- CRM: `crm_activity_delete` hanya untuk pencatatnya atau pemegang `doc.cancel`. `crm_party_bulk_owner` mengganti PIC sales paling banyak 500 Customer. `crm_settings_update` mengubah pengingat dan radar pesan ulang untuk semua orang (izin Pengaturan).

### CRM: tindak lanjut dan catat lewat chat

Tool `crm_*` (modul `crm`) membantu sales yang sibuk agar tidak ada prospek atau Customer yang terlewat.

- **"Apa yang harus saya follow-up hari ini?"** -> `crm_followup_list` dengan `ownerId=me`. Hasil berisi empat jenis: `inquiry` (follow-up Pertanyaan Customer jatuh tempo), `party` (follow-up Customer dari aktivitas), `quotation` (Penawaran `Sent` tanpa jawaban setelah N hari dan tanpa kontak N hari terakhir), `reorder` (Customer langganan terlambat order). Item tanpa PIC ikut tampil untuk semua sales.
- **Catat dari satu kalimat** (mis. "tadi CV Lumbung telepon minta harga 5 ton, follow-up Kamis"):
  1. Cari Customer dengan `party_search` (parameter `search`). Bila lebih dari satu nama mirip, tanyakan pilihannya; jangan menebak dan jangan membuat Customer baru tanpa diminta.
  2. Ada permintaan barang/harga baru -> `inq_create` (channel sesuai kanal, `followUpDate` dari kalimat). Hanya kabar atau obrolan -> `crm_activity_create` dengan `partyId` (dan `inquiryId` bila menyangkut Pertanyaan Customer yang sudah ada), `type` sesuai kanal, `nextFollowUpDate` bila disebut, `source=aira`.
  3. Ubah hari relatif ("Kamis", "besok", "minggu depan") menjadi tanggal YYYY-MM-DD berdasarkan tanggal hari ini di zona waktu bisnis, lalu sebutkan tanggalnya di konfirmasi.
- **Efek mencatat aktivitas**: pada Pertanyaan Customer, `nextFollowUpDate` menjadi tanggal follow-up Pertanyaan Customer; tanpa tanggal, follow-up Pertanyaan Customer dianggap selesai; Pertanyaan Customer `Baru` menjadi `Diproses`. Pada Customer, follow-up Customer sebelumnya dianggap selesai.
- **Selesai tanpa catatan / tunda**: `crm_followup_settle` (`kind=inquiry` id Pertanyaan Customer, `kind=party` id aktivitas; `snoozeTo` untuk menunda). Item `reorder` ditangani dengan mencatat aktivitas, atau menjeda radar lewat `crm_party_profile_update.reorderSnoozedUntil`.
- **Radar pesan ulang** (`crm_reorder_radar`): siklus = `reorderCycleDays` manual per Customer, atau rata-rata jarak invoice bila invoice minimal `reorderMinInvoices`. Terlambat bila hari sejak order terakhir melewati siklus x `reorderToleranceFactor`.
- **Kontak**: `crm_contact_*`; nomor disimpan 62xxx. Tautan WhatsApp = `https://wa.me/<nomor>`.
- **Ringkasan Customer**: `crm_party_overview` (kontak, aktivitas, Pertanyaan Customer/Penawaran terbuka, pembelian 12 bulan, radar). Nilai piutang dan pembelian `null` bila aktor tidak boleh melihat invoice penjualan.
- AIRA tidak mengirim pesan ke Customer. Semua tindakan CRM hanya mencatat di Entaris.

### Jebakan umum

1. **`inq_convert_payload` bermutasi walau GET**: bila pertanyaan Customer berupa prospek tanpa Customer, endpoint membuat master Customer baru dan mengisi `partyId` pertanyaan Customer. Diklasifikasikan `write`. Sebaliknya `quot_convert_payload` murni baca.
2. **Invoice tidak punya draft**: `si_create` = posting langsung (piutang, pendapatan, PPN). Jangan dipanggil untuk "simpan dulu". `si_update` hanya mengubah catatan/jatuh tempo/syarat; nilai tidak bisa diubah — koreksi = `si_cancel` lalu buat ulang.
3. **Urutan pembatalan**: Pembayaran/aplikasi uang muka -> Retur -> Invoice -> DO -> SO. `si_cancel` ditolak bila ada pembayaran teralokasi, aplikasi uang muka aktif, retur aktif (`INVOICE_HAS_ACTIVE_RETURNS`; batalkan returnya dulu dengan `sret_cancel`), atau penyesuaian piutang aktif (`INVOICE_HAS_AR_ADJUSTMENT`; batalkan dulu dengan `si_close_remainder_cancel`); `do_cancel` dan `do_update` ditolak bila ada barisnya yang sudah ditagih, diretur, atau ditutup sisanya; `so_cancel` ditolak bila masih ada DO aktif; `tdn_cancel` ditolak bila SJS sudah Linked.
4. **Stok minus**: `allowNegativeStock` tidak otomatis diizinkan; butuh capability `inventory.negative_stock`. Pada `do_create` tanpa capability hasilnya 202 (antrian persetujuan), pada `so_generate_do`/`do_update`/invoice hasilnya error. Barang yang keluar melewati 0 dinilai rata-rata saat itu; item yang belum pernah punya harga (rata-rata 0) ditolak 400 `NEGATIVE_STOCK_NO_COST` walau punya capability (catat dulu barang masuk beserta harganya). Saat barang masuk lagi (STT, mutasi masuk, retur, opname, hasil produksi), bagian yang menutup stok minus dinilai ulang pada harga masuk: satu jurnal otomatis HPP lawan Persediaan bertanggal barang masuk dan satu baris Revaluation "Penyelesaian Stok Minus". Membatalkan SJ minus atau barang masuk penyelesai mengembalikan selisih itu lewat koreksi nilai (true-up).
5. **Status invoice mengikuti sisa tagihan**: Paid bila sisa <= Rp 0,01, Submitted bila belum ada yang dilunasi, selain itu PartiallyPaid. Invoice yang diretur penuh berstatus Paid dan tidak menerima alokasi pembayaran. Status `Overdue` tidak pernah disimpan; jatuh tempo dibaca dari `dueDate`.
6. **Retur melebihi sisa**: qty retur dibatasi sisa baris invoice (`remaining` dari `sret_eligible`), atau sisa Surat Jalan yang belum ditagih (`sret_eligible_delivery`). Satu retur punya satu sumber: barang yang sudah ditagih diretur dari Invoice-nya, yang belum ditagih dari Surat Jalannya. Barang yang sudah ditagih dan belum masuk Invoice dalam satu kiriman = dua retur. Retur ke invoice Draft/Cancelled ditolak. Retur dengan kelebihan nilai menjadi kredit Customer (uang muka), paling banyak uang yang sudah diterima atas Invoice; kelebihan di luar itu (hanya data lama) ditolak `SALES_RETURN_EXCEEDS_RECEIVED`. Invoice lama dengan PPN di header (sebelum PPN per baris) membukukan PPN-nya ke pendapatan, jadi returnya membalik porsi itu ke Retur Penjualan, bukan PPN Keluaran; Invoice lain yang grand total-nya tidak cocok dengan baris dan header-nya ditolak `SALES_RETURN_INVOICE_TOTAL_MISMATCH`. Retur penuh menutup Invoice tepat 0 karena retur terakhir tiap baris mengambil sisa nilai, potongan, PPN dan PPh baris itu — jika kredit itu sudah dipakai, `sret_cancel` ditolak. `sret_cancel` juga ditolak (`STOCK_INSUFFICIENT`) bila barang retur sudah keluar lagi dari gudang retur; dengan `allowNegativeStock` + `negativeStockReason` dan capability `inventory.negative_stock` pembatalan tetap jalan, dan karena barang item itu sudah keluar sejak retur, selisih nilai yang ikut keluar dikoreksi otomatis (true-up): satu jurnal bertanggal hari pembatalan, Persediaan lawan COGS. Hal yang sama berlaku untuk `do_cancel` dan `si_cancel`. Ditolak 409 `TRUE_UP_PRE_BASELINE` bila gerakannya dari sebelum nilai awal buku nilai (koreksi lewat jurnal manual akuntan), dan 409 `TRUE_UP_UNEXPLAINED` bila riwayat mutasi stok item tidak menjelaskan stoknya, atau bila tanpa mutasi itu barang akan keluar melewati 0 pada rata-rata 0.
7. **Baris invoice dari DO**: satu baris per `deliveryOrderItemId`, paling banyak `openQty` di `do_pending`; lebih dari itu ditolak `DELIVERY_BILLING_OVER_REST`. Bila pengguna menyebut jumlah, tagih jumlah itu; bila tidak, seluruh sisanya. DO yang Cancelled, bukan penjualan, atau sudah habis ditagih ditolak. `si_create`, `do_update` dan `do_cancel` atas DO yang sama berjalan berurutan: yang menunggu melihat hasil yang lain (dua Invoice atas sisa yang sama: yang kedua ditolak; DO yang sudah diubah: baris lamanya "tidak ditemukan", ambil ulang barisnya). `do_create`/`do_update` menjumlah baris item yang sama per gudang dan menjawab `STOCK_INSUFFICIENT`; `STOCK_BUSY` (409) berarti stok sedang diproses transaksi lain, ulangi sebentar lagi.
8. **`do_list` status**: gunakan `Submitted` untuk "belum atau baru sebagian ditagih", `Invoiced` untuk "ditagih penuh". `do_pending` mewajibkan `partyId`; untuk semua Customer beserta nilainya pakai `do_unbilled`.
9. **Paging opsional**: `cdep_list` dan `svc_list` berperilaku berbeda dengan/tanpa `page` (tanpa page = semua baris `{data}` tanpa total).
10. **Tahun fiskal**: pembuatan dokumen bernomor (QO, PSN, INQ, DO, SI, RN, JV) butuh tahun fiskal terbuka pada tanggal dokumen.
11. **Tutup sisa kecil** (`si_close_remainder`): sisa tagihan yang tidak akan dibayar Customer (selisih transfer, pembulatan) ditutup dengan Penyesuaian Piutang ARJ seluruhnya, paling banyak batas perusahaan (`closeRemainderLimit` di `si_get`, bawaan Rp 10.000); di atas batas ditolak `AR_ADJUSTMENT_ABOVE_LIMIT`. Kirim `amount` = sisa yang dilihat pengguna agar pembayaran yang masuk bersamaan tidak ikut ditutup. Selama penyesuaian aktif, `si_cancel` dan `sret_create` atas Invoice itu ditolak; batalkan penyesuaiannya dulu.
12. **Tarif pajak**: PPN per baris (`taxPct`). Bila tidak dikirim, tarifnya mengikuti dokumen asalnya atau status PPN barang (`vatStatus`) dan tarif bawaan perusahaan; barang tanpa status ditolak di perusahaan PKP. Jangan mengisi 11 atau 12 sendiri: tanyakan bila pengguna meminta tarif lain. Customer WAPU: Invoice memakai tarif yang tertulis di Sales Order atau Surat Jalannya (mis. 11%), sama dengan akrual dan laporan PPN; tanpa tarif tertulis PPN-nya 0; PPh per baris (`pphPct`) ada di penawaran, SO, proforma, dan invoice, jadi bawa dari dokumen ke dokumen (dari SJ: `salesOrderItem.pphPct` di `do_pending`); di invoice didebit ke 1.5.4 bila akun itu ada di COA (jika tidak ada, baris PPh dilewati tanpa error).

### Peta istilah

| Istilah bisnis | Kode / field / status |
|---|---|
| Tindak lanjut, follow-up hari ini | `crm_followup_list` (kind `inquiry/party/quotation/reorder`) |
| Customer terlambat order, radar pesan ulang | `crm_reorder_radar`, `Party.reorderCycleDays`, `reorderSnoozedUntil` |
| Catatan telepon/WA/kunjungan | `CrmActivity` (`crm_activity_create`), `nextFollowUpDate` |
| PIC sales | `salesOwnerId` pada Customer dan Pertanyaan Customer |
| Kontak PIC Customer | `PartyContact` (`crm_contact_*`), `isPrimary` |
| Pertanyaan Customer, permintaan harga, prospek | `Inquiry`, `inquiryNumber` (INQ), `prospectName`, status `Baru/Diproses/Dikonversi/Hilang/Ditutup` |
| Penawaran, Penawaran (QO) | `Quotation`, `quotationNumber`, `validUntil`, `Draft/Sent/Accepted/Rejected/Expired/Cancelled` |
| Pesanan Penjualan, SO (PSN) | `SalesOrder`, `soNumber`, `deliveredQty`, `customerRefNo` (No. PO Customer) |
| Surat Jalan, SJ, DO | `DeliveryOrder`, `doNumber`, `noteType`, `billingStatus`, `nomorMobil`, `driverName` |
| Sampel, sumbangan, pengganti barang rusak, titipan kembali | `noteType` `SAMPLE`, `DONATION`, `REPLACEMENT`, `CONSIGNMENT_RETURN` |
| Sisa Surat Jalan, tutup sisa Surat Jalan | `rest` di `do_get`, `do_close_remainder` (`SHORT`, `NOT_CHARGED`) |
| Pendapatan belum ditagih, akrual | Piutang Belum Ditagih, `do_unbilled`, `period_lock_accruals` |
| Surat Jalan Sementara, SJS | `TemporaryDeliveryNote`, `Open/Linked/Cancelled` |
| Invoice Penjualan, Invoice (SI) | `SalesInvoice`, `invoiceNumber`, `outstanding`, `grandTotal`, `Submitted/PartiallyPaid/Paid/Overdue/Cancelled` |
| Retur Penjualan, RN | `SalesReturn`, `returnNumber`, `restock`, jurnal `JV-RN-...` |
| Tutup sisa, Penyesuaian Piutang, ARJ | `ArAdjustment` (`arAdjustments` di `si_get`), `adjustmentNumber`, kind `SmallBalance`, jurnal `JV-ARJ-...` |
| Uang muka Customer, uang muka | Payment `paymentType=CustomerDeposit`, akun 2.1.2, `refundedAmount`, `CustomerDepositApplication` |
| Piutang usaha | akun 1.2.1 (`AR`) |
| Penjualan / Pendapatan jasa | akun 4.1 / 4.2 |
| HPP, COGS | akun 5.1; dijurnal Surat Jalan sebesar nilai barang yang keluar |
| Retur Penjualan (akun) | akun 4.3 |
| PPN Keluaran / PPh dibayar dimuka | `TAX_OUTPUT` / akun 1.5.4 |
| HPP rata-rata | rata-rata tertimbang biaya item (`averageCost`) |
| Item jasa | `ServiceItem` (kode, tarif bawaan, akun pendapatan) |
| Stok minus | capability `inventory.negative_stock`, flag `allowNegativeStock` |
