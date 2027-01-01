# Toolset: Penjualan (`penjualan`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

104 tool (read 45, write 39, critical 20)

## Tujuan

Toolset **penjualan** memungkinkan AIRA membaca dan mengoperasikan siklus penjualan Entaris: Pertanyaan Customer (permintaan prospek), Penawaran, Pesanan Penjualan (Sales Order/SO), Surat Jalan (Delivery Order/DO) termasuk Surat Jalan Sementara (SJS), Invoice Penjualan, Retur Penjualan, dan Uang Muka Customer. Hampir semua tool baca (daftar, detail, ringkasan) aman dipanggil otomatis; tool tulis dipisah menurut dampaknya: dokumen non-posting (draft/status) versus tool yang memposting stok atau jurnal (invoice, DO, retur, uang muka), yang berisiko `critical` (menunggu persetujuan di level Standar, langsung di level Langsung). Master item jasa (`svc_*`) tercatat di toolset master-data tetapi dipakai pada baris invoice.

## ALUR BISNIS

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

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`cdep_apply`](#cdep_apply) | critical | tidak | `POST /api/customer-deposits/apply` |
| [`cdep_apply_cancel`](#cdep_apply_cancel) | critical | tidak | `POST /api/customer-deposits/apply/:id/cancel` |
| [`cdep_balance`](#cdep_balance) | read | - | `GET /api/customer-deposits/balance/:partyId` |
| [`cdep_cancel`](#cdep_cancel) | critical | tidak | `PATCH /api/customer-deposits/:id/cancel` |
| [`cdep_list`](#cdep_list) | read | - | `GET /api/customer-deposits` |
| [`cdep_refund`](#cdep_refund) | critical | tidak | `POST /api/customer-deposits/:id/refund` |
| [`cdep_refund_cancel`](#cdep_refund_cancel) | critical | tidak | `POST /api/customer-deposits/:id/refunds/:journalId/cancel` |
| [`cdep_refund_list`](#cdep_refund_list) | read | - | `GET /api/customer-deposits/:id/refunds` |
| [`cdep_refund_payment_cancel`](#cdep_refund_payment_cancel) | critical | tidak | `POST /api/customer-deposits/refunds/:id/cancel` |
| [`cdep_summary`](#cdep_summary) | read | - | `GET /api/customer-deposits/summary` |
| [`crm_activity_create`](#crm_activity_create) | write | ya | `POST /api/crm/activities` |
| [`crm_activity_delete`](#crm_activity_delete) | write | tidak | `DELETE /api/crm/activities/:id` |
| [`crm_activity_get`](#crm_activity_get) | read | - | `GET /api/crm/activities/:id` |
| [`crm_activity_list`](#crm_activity_list) | read | - | `GET /api/crm/activities` |
| [`crm_contact_create`](#crm_contact_create) | write | ya | `POST /api/crm/parties/:id/contacts` |
| [`crm_contact_delete`](#crm_contact_delete) | write | tidak | `DELETE /api/crm/contacts/:id` |
| [`crm_contact_list`](#crm_contact_list) | read | - | `GET /api/crm/parties/:id/contacts` |
| [`crm_contact_update`](#crm_contact_update) | write | ya | `PUT /api/crm/contacts/:id` |
| [`crm_followup_list`](#crm_followup_list) | read | - | `GET /api/crm/followups` |
| [`crm_followup_settle`](#crm_followup_settle) | write | ya | `POST /api/crm/followups/settle` |
| [`crm_party_bulk_owner`](#crm_party_bulk_owner) | write | tidak | `POST /api/crm/parties/bulk-owner` |
| [`crm_party_overview`](#crm_party_overview) | read | - | `GET /api/crm/parties/:id/overview` |
| [`crm_party_profile_update`](#crm_party_profile_update) | write | ya | `PUT /api/crm/parties/:id/profile` |
| [`crm_reorder_radar`](#crm_reorder_radar) | read | - | `GET /api/crm/reorder-radar` |
| [`crm_sales_users`](#crm_sales_users) | read | - | `GET /api/crm/sales-users` |
| [`crm_settings_get`](#crm_settings_get) | read | - | `GET /api/crm/settings` |
| [`crm_settings_update`](#crm_settings_update) | critical | tidak | `PUT /api/crm/settings` |
| [`do_cancel`](#do_cancel) | critical | tidak | `POST /api/delivery-orders/:id/cancel` |
| [`do_close_remainder`](#do_close_remainder) | write | tidak | `POST /api/delivery-orders/:id/close-remainder` |
| [`do_create`](#do_create) | critical | tidak | `POST /api/delivery-orders` |
| [`do_from_invoice`](#do_from_invoice) | write | tidak | `POST /api/delivery-orders/from-invoice/:invoiceId` |
| [`do_get`](#do_get) | read | - | `GET /api/delivery-orders/:id` |
| [`do_list`](#do_list) | read | - | `GET /api/delivery-orders` |
| [`do_patch`](#do_patch) | write | tidak | `PATCH /api/delivery-orders/:id` |
| [`do_pending`](#do_pending) | read | - | `GET /api/delivery-orders/pending` |
| [`do_reopen_remainder`](#do_reopen_remainder) | write | tidak | `POST /api/delivery-orders/:id/reopen-remainder` |
| [`do_set_prices`](#do_set_prices) | write | tidak | `PUT /api/delivery-orders/:id/prices` |
| [`do_unbilled`](#do_unbilled) | read | - | `GET /api/delivery-orders/unbilled` |
| [`do_update`](#do_update) | critical | tidak | `PUT /api/delivery-orders/:id` |
| [`doc_pdf_get`](#doc_pdf_get) | read | - | `POST /api/attachments/pdf-link` |
| [`inq_convert_payload`](#inq_convert_payload) | write | tidak | `GET /api/inquiries/:id/convert-payload` |
| [`inq_create`](#inq_create) | write | ya | `POST /api/inquiries` |
| [`inq_delete`](#inq_delete) | write | tidak | `DELETE /api/inquiries/:id` |
| [`inq_get`](#inq_get) | read | - | `GET /api/inquiries/:id` |
| [`inq_link`](#inq_link) | write | tidak | `POST /api/inquiries/:id/link` |
| [`inq_list`](#inq_list) | read | - | `GET /api/inquiries` |
| [`inq_set_status`](#inq_set_status) | write | tidak | `PATCH /api/inquiries/:id/status` |
| [`inq_stats`](#inq_stats) | read | - | `GET /api/inquiries/stats` |
| [`inq_summary`](#inq_summary) | read | - | `GET /api/inquiries/summary` |
| [`inq_update`](#inq_update) | write | ya | `PUT /api/inquiries/:id` |
| [`proforma_cancel`](#proforma_cancel) | critical | tidak | `PATCH /api/proforma-invoices/:id/cancel` |
| [`proforma_convert_payload`](#proforma_convert_payload) | read | - | `GET /api/proforma-invoices/:id/convert-payload` |
| [`proforma_create`](#proforma_create) | write | ya | `POST /api/proforma-invoices` |
| [`proforma_delete`](#proforma_delete) | write | tidak | `DELETE /api/proforma-invoices/:id` |
| [`proforma_get`](#proforma_get) | read | - | `GET /api/proforma-invoices/:id` |
| [`proforma_link`](#proforma_link) | write | tidak | `POST /api/proforma-invoices/:id/link` |
| [`proforma_list`](#proforma_list) | read | - | `GET /api/proforma-invoices` |
| [`proforma_send`](#proforma_send) | write | tidak | `PATCH /api/proforma-invoices/:id/send` |
| [`proforma_update`](#proforma_update) | write | ya | `PUT /api/proforma-invoices/:id` |
| [`quot_accept`](#quot_accept) | write | tidak | `PATCH /api/quotations/:id/accept` |
| [`quot_cancel`](#quot_cancel) | critical | tidak | `PATCH /api/quotations/:id/cancel` |
| [`quot_convert_payload`](#quot_convert_payload) | read | - | `GET /api/quotations/:id/convert-payload` |
| [`quot_create`](#quot_create) | write | ya | `POST /api/quotations` |
| [`quot_delete`](#quot_delete) | write | tidak | `DELETE /api/quotations/:id` |
| [`quot_get`](#quot_get) | read | - | `GET /api/quotations/:id` |
| [`quot_link`](#quot_link) | write | tidak | `POST /api/quotations/:id/link` |
| [`quot_list`](#quot_list) | read | - | `GET /api/quotations` |
| [`quot_reject`](#quot_reject) | write | tidak | `PATCH /api/quotations/:id/reject` |
| [`quot_send`](#quot_send) | write | tidak | `PATCH /api/quotations/:id/send` |
| [`quot_stats`](#quot_stats) | read | - | `GET /api/quotations/stats` |
| [`quot_summary`](#quot_summary) | read | - | `GET /api/quotations/summary` |
| [`quot_update`](#quot_update) | write | ya | `PUT /api/quotations/:id` |
| [`si_cancel`](#si_cancel) | critical | tidak | `POST /api/sales/invoices/:id/cancel` |
| [`si_close_remainder`](#si_close_remainder) | write | tidak | `POST /api/sales/invoices/:id/close-remainder` |
| [`si_close_remainder_cancel`](#si_close_remainder_cancel) | critical | tidak | `POST /api/sales/invoices/:id/close-remainder/:adjustmentId/cancel` |
| [`si_create`](#si_create) | critical | tidak | `POST /api/sales/invoices` |
| [`si_get`](#si_get) | read | - | `GET /api/sales/invoices/:id` |
| [`si_list`](#si_list) | read | - | `GET /api/sales/invoices` |
| [`si_summary`](#si_summary) | read | - | `GET /api/sales/invoices/summary` |
| [`si_update`](#si_update) | write | tidak | `PUT /api/sales/invoices/:id` |
| [`so_cancel`](#so_cancel) | critical | tidak | `POST /api/sales-orders/:id/cancel` |
| [`so_create`](#so_create) | write | ya | `POST /api/sales-orders` |
| [`so_generate_do`](#so_generate_do) | critical | tidak | `POST /api/sales-orders/:id/generate-do` |
| [`so_get`](#so_get) | read | - | `GET /api/sales-orders/:id` |
| [`so_list`](#so_list) | read | - | `GET /api/sales-orders` |
| [`so_submit`](#so_submit) | write | tidak | `POST /api/sales-orders/:id/submit` |
| [`so_summary`](#so_summary) | read | - | `GET /api/sales-orders/summary` |
| [`so_update`](#so_update) | write | ya | `PUT /api/sales-orders/:id` |
| [`sret_cancel`](#sret_cancel) | critical | tidak | `POST /api/sales-returns/:id/cancel` |
| [`sret_create`](#sret_create) | critical | ya | `POST /api/sales-returns` |
| [`sret_eligible`](#sret_eligible) | read | - | `GET /api/sales-returns/eligible/:invoiceId` |
| [`sret_eligible_delivery`](#sret_eligible_delivery) | read | - | `GET /api/sales-returns/eligible-delivery/:deliveryOrderId` |
| [`sret_get`](#sret_get) | read | - | `GET /api/sales-returns/:id` |
| [`sret_invoices`](#sret_invoices) | read | - | `GET /api/sales-returns/invoices` |
| [`sret_list`](#sret_list) | read | - | `GET /api/sales-returns` |
| [`sret_preview`](#sret_preview) | read | - | `POST /api/sales-returns/preview` |
| [`tdn_cancel`](#tdn_cancel) | critical | tidak | `POST /api/temporary-delivery-notes/:id/cancel` |
| [`tdn_create`](#tdn_create) | write | ya | `POST /api/temporary-delivery-notes` |
| [`tdn_get`](#tdn_get) | read | - | `GET /api/temporary-delivery-notes/:id` |
| [`tdn_link`](#tdn_link) | write | tidak | `POST /api/temporary-delivery-notes/:id/link` |
| [`tdn_linkable`](#tdn_linkable) | read | - | `GET /api/temporary-delivery-notes/linkable` |
| [`tdn_list`](#tdn_list) | read | - | `GET /api/temporary-delivery-notes` |
| [`tdn_summary`](#tdn_summary) | read | - | `GET /api/temporary-delivery-notes/summary` |
| [`tdn_update`](#tdn_update) | write | ya | `PUT /api/temporary-delivery-notes/:id` |

## Rincian tool

### cdep_apply

**Ringkasan:** Memakai uang muka Customer untuk melunasi (sebagian) Invoice Penjualan pada tanggal tertentu (tanggal akuntansi, wajib diisi). Memposting jurnal; outstanding & status invoice diperbarui.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `edit`)
- **Catatan akses:** Risiko direklasifikasi dari write: memposting jurnal.
- **Handler:** `POST /api/customer-deposits/apply` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `depositPaymentId` | body | `uuid` | ya | ID pembayaran uang muka Customer yang dipakai. |
| `salesInvoiceId` | body | `uuid` | ya | ID invoice penjualan tujuan. |
| `amount` | body | `number` | ya | Nominal (Rupiah) > 0, tidak melebihi sisa uang muka (jumlah dikurangi aplikasi aktif dan refund) maupun sisa tagihan Invoice. |
| `date` | body | `date` | ya | Tanggal aplikasi YYYY-MM-DD (tanggal jurnal dan appliedAt). Wajib lewat AIRA agar kartu persetujuan dan jurnal memakai tanggal yang sama (bukan hari persetujuan); tanyakan ke pengguna, umumnya hari ini. Tidak boleh sebelum tanggal uang muka, sebelum tanggal Invoice, atau sesudah hari ini. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_apply",
  "args": {
    "depositPaymentId": "00000000-0000-0000-0000-000000000000",
    "salesInvoiceId": "00000000-0000-0000-0000-000000000000",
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
  "confirm": "Pakai uang muka Customer 00000000-0000-0000-0000-000000000000 sebesar Rp 1 untuk Invoice 00000000-0000-0000-0000-000000000000 pada 31 Jan 2026"
}
```

**Isi hasil:** 201: CustomerDepositApplication yang dibuat (jurnal, jumlah).

**Efek pembukuan/stok:** Jurnal bertanggal date (sumber DEPOSIT_OFFSET): DR 2.1.2 Uang Muka Customer / CR 1.2.1 Piutang Usaha sebesar amount, keduanya ber-Customer. Invoice.outstanding berkurang (status PartiallyPaid/Paid), customerDepositBalance Customer turun, dan dibuat CustomerDepositApplication dengan appliedAt = date.

**Teks konfirmasi:** Pakai uang muka Customer {depositPaymentId}[ sebesar Rp {amount}] untuk Invoice {salesInvoiceId}[ pada {date}]

**Prasyarat**

- Uang Muka Submitted dan Customer sama dengan invoice.
- Invoice belum Cancelled/Paid.

**Error umum**

- 400: sisa uang muka tidak cukup (bagian yang sudah direfund tidak bisa dipakai lagi).
- 400: melebihi sisa tagihan Invoice.
- 400: uang muka dan invoice harus dari Customer yang sama.
- 400: invoice sudah lunas/dibatalkan.
- 400 DEPOSIT_APPLY_BEFORE_DEPOSIT: tanggal aplikasi sebelum tanggal uang muka
- 400 DEPOSIT_APPLY_BEFORE_INVOICE: tanggal aplikasi sebelum tanggal Invoice
- 400 DEPOSIT_APPLY_FUTURE_DATE: tanggal aplikasi sesudah hari ini
- 400 PERIOD_CLOSED: tahun buku tanggal aplikasi tertutup
- 400 PARTY_TYPE_MISMATCH: Customer uang muka tidak bertipe Customer
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)

**Tool terkait:** [`cdep_balance`](#cdep_balance), [`cdep_apply_cancel`](#cdep_apply_cancel), [`si_get`](#si_get)

### cdep_apply_cancel

**Ringkasan:** Membatalkan pemakaian uang muka pada invoice: jurnal aplikasi dibalik, sisa tagihan Invoice dipulihkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/customer-deposits/apply/:id/cancel` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID CustomerDepositApplication. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal aplikasi. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_apply_cancel",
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
  "confirm": "Batalkan pemakaian uang muka Customer (<id>)"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Membalik JV aplikasi (DR Uang Muka / CR Piutang dibalik), outstanding & status invoice dipulihkan, aplikasi ditandai batal.

**Teks konfirmasi:** Batalkan pemakaian uang muka Customer[ ({id})]

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: aplikasi tidak ditemukan.
- 400: aplikasi sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 DEPOSIT_APPLICATION_JOURNAL_CANCELLED: jurnal aplikasi sudah dibatalkan di luar modul Uang Muka (menu Jurnal lama): jurnal dan saldo uang muka mitra sudah dibalik, tetapi sisa tagihan Invoice dan aplikasinya tidak; aplikasi tidak dibatalkan lagi, akuntan mengoreksi sisa tagihan Invoice
- 400 STALE_STATUS: aplikasi dibatalkan permintaan lain pada saat yang sama
- 400 FISCAL_YEAR_MISSING: aplikasi lama tanpa jurnal yang tanggal aplikasinya tidak punya tahun buku
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter

### cdep_balance

**Ringkasan:** Saldo uang muka satu Customer: daftar uang muka Submitted yang masih bersisa (>0) dengan jumlah terpakai/sisa, dan total saldo.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `view`)
- **Handler:** `GET /api/customer-deposits/balance/:partyId` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | path | `string` | ya | ID Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_balance",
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
  "data": "<{ data: [{id,paymentNumber,date,amount,totalApplied,remaining,referenceNo,account}], total>"
}
```

**Isi hasil:** { data: [{id,paymentNumber,date,amount,totalApplied,remaining,referenceNo,account}], totalBalance }.

**Tool terkait:** [`cdep_apply`](#cdep_apply), [`cdep_refund`](#cdep_refund)

### cdep_cancel

**Ringkasan:** Membatalkan uang muka Customer: jurnal penerimaan dibalik, saldo uang muka Customer berkurang, status Cancelled. Ditolak bila sudah dipakai pada Invoice atau sudah pernah di-refund. Uang muka lama tanpa jurnal ditolak (DEPOSIT_LEGACY_NO_JOURNAL; perbaiki lewat saldo awal pihak). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `PATCH /api/customer-deposits/:id/cancel` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Payment uang muka. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di uang muka dan jurnalnya. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_cancel",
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
  "confirm": "Batalkan uang muka Customer <id>. Jurnalnya dibalik"
}
```

**Isi hasil:** { message: 'Uang muka pelanggan berhasil dibatalkan.' }.

**Efek pembukuan/stok:** Membalik jurnal penerimaan uang muka (DR Kas/Bank / CR 2.1.2 Uang Muka Customer dibalik), ledger dibatalkan, party.customerDepositBalance dikurangi.

**Teks konfirmasi:** Batalkan uang muka Customer {id}. Jurnalnya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.
- Belum ada refund (refundedAmount = 0).
- Bukan uang muka hasil Retur Penjualan (yang itu dibatalkan lewat retur).
- Pengguna memiliki capability doc.cancel.
- Bukan uang muka dari kelebihan bayar Receive (yang itu dilepas lewat pembatalan pembayaran asalnya).

**Error umum**

- 400: uang muka sudah digunakan untuk Invoice — batalkan penggunaan dulu.
- 400: bukan tipe uang muka Customer.
- 400: sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUNDED: uang muka sudah di-refund sebagian; tidak bisa dibatalkan, sisanya tetap bisa dipakai atau di-refund (atau batalkan refundnya dulu lewat cdep_refund_cancel)
- 400 DEPOSIT_FROM_SALES_RETURN: uang muka berasal dari Retur Penjualan; batalkan retur tersebut, uang mukanya ikut dibatalkan
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 DEPOSIT_FROM_PAYMENT: uang muka ini berasal dari kelebihan bayar sebuah Receive/Pay. Bila dibuat lewat keputusan sisa pembayaran, batalkan keputusannya (pay_rest_decision_cancel, id dari pay_rests status=decided); selain itu batalkan pembayaran asalnya (pay_cancel), uang mukanya ikut dilepas

**Tool terkait:** [`pay_rests`](kas-bank.md#pay_rests)

### cdep_list

**Ringkasan:** Daftar uang muka Customer (Payment tipe CustomerDeposit) beserta angka terpakai/refund/sisa. Tanpa page: semua baris { data }; dengan page: paging + status turunan (Active/PartiallyUsed/FullyUsed).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `view`)
- **Handler:** `GET /api/customer-deposits` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `status` | query | enum: `Active`, `PartiallyUsed`, `FullyUsed`, `Draft`, `Submitted`, `Cancelled` | tidak | Status turunan atau status dokumen. |
| `page` | query | `number` | tidak | Aktifkan mode paging bila diisi. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200; mode paging). |
| `startDate` | query | `date` | tidak | Tanggal awal (mode paging). |
| `endDate` | query | `date` | tidak | Tanggal akhir (mode paging). |
| `search` | query | `string` | tidak | Cari nomor/Customer (mode paging). |
| `sort` | query | `string` | tidak | date \| paymentNumber \| customer \| amount \| totalApplied \| remaining; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_list",
  "args": {
    "partyId": "00000000-0000-0000-0000-000000000000",
    "status": "Active"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: Deposit[] (amount, refundedAmount, totalApplied, remaining, state), total?, page?,>"
}
```

**Isi hasil:** { data: Deposit[] (amount, refundedAmount, totalApplied, remaining, state), total?, page?, limit? }.

**Tool terkait:** [`cdep_balance`](#cdep_balance), [`cdep_summary`](#cdep_summary)

### cdep_refund

**Ringkasan:** Menyelesaikan sisa uang muka Customer pada tanggal tertentu: offset ke piutang (ke Invoice yang dipilih lewat allocations, atau FIFO ke Invoice terbuka bertanggal sampai tanggal itu, urut jatuh tempo) dan/atau refund tunai ke kas/bank. Total offset+refund tidak boleh melebihi sisa uang muka. Offset dibatalkan per aplikasi lewat cdep_apply_cancel; refund kas lewat cdep_refund_payment_cancel (refund lama tanpa dokumen: cdep_refund_cancel). Refund kas dibuat sebagai dokumen Pembayaran bernomor PAY (tipe CustomerDepositRefund, induknya uang muka ini) dan butuh izin modul Pembayaran (edit) serta capability deposit.refund; offset saja tidak.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `edit`)
- **Handler:** `POST /api/customer-deposits/:id/refund` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Payment uang muka. |
| `date` | body | `date` | ya | Tanggal penyelesaian YYYY-MM-DD: tanggal jurnal offset, appliedAt tiap aplikasi, dan tanggal jurnal refund kas. Wajib; tanyakan ke pengguna, umumnya hari ini. Tidak boleh sebelum tanggal uang muka, sebelum tanggal Invoice yang di-offset, atau sesudah hari ini. |
| `offsetAmount` | body | `number` | tidak | Jumlah yang dikompensasikan ke piutang Customer (ke allocations bila dikirim, selain itu FIFO). |
| `allocations` | body | `array<object>` | tidak | Offset ke Invoice penjualan tertentu: { invoiceId, amount }; total harus sama dengan offsetAmount dan tiap jumlah tidak melebihi sisa tagihan Invoice itu. Kosong/tidak dikirim = FIFO ke Invoice terbuka yang bertanggal pada atau sebelum date, urut jatuh tempo lalu nomor. |
| `allocations[].invoiceId` | body | `uuid` | ya |  |
| `allocations[].amount` | body | `number` | ya |  |
| `cashAmount` | body | `number` | tidak | Jumlah yang dikembalikan tunai. |
| `cashAccountId` | body | `uuid` | tidak | Akun kas/bank sumber refund; wajib bila cashAmount > 0. |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_refund",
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
  "confirm": "Selesaikan uang muka Customer <id> pada 31 Jan 2026"
}
```

**Isi hasil:** { offsetApplied, cashRefunded, applications (id aplikasi offset), cashJournalId, refundPaymentId, refundPaymentNumber } (tiga terakhir null tanpa refund kas).

**Efek pembukuan/stok:** Offset: satu jurnal per Invoice bertanggal date (sumber DEPOSIT_OFFSET): DR 2.1.2 Uang Muka Customer / CR 1.2.1 Piutang Usaha, keduanya ber-Customer; sisa tagihan Invoice turun (status diperbarui), CustomerDepositApplication dibuat dengan appliedAt = date. Refund kas: dokumen Pembayaran PAY-... (CustomerDepositRefund, sourcePaymentId = uang muka) dengan jurnal JV-<PAY> bertanggal date (sumber DEPOSIT_REFUND): DR 2.1.2 Uang Muka Customer (ber-Customer) / CR Kas/Bank; refundedAmount uang muka naik dan party.customerDepositBalance turun.

**Teks konfirmasi:** Selesaikan uang muka Customer {id}[ pada {date}][, dipotongkan ke piutang Rp {offsetAmount}][, dikembalikan tunai Rp {cashAmount}]

**Prasyarat**

- Uang muka Submitted dan masih ada sisa.
- Piutang Customer cukup untuk offset.

**Error umum**

- 400: total melebihi sisa uang muka.
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem.
- 400 DEPOSIT_OFFSET_SHORT: piutang Customer pada Invoice terbuka bertanggal sampai date tidak cukup untuk offset FIFO.
- 400 DEPOSIT_APPLY_BEFORE_DEPOSIT: tanggal sebelum tanggal uang muka
- 400 DEPOSIT_APPLY_BEFORE_INVOICE: Invoice yang dipilih bertanggal sesudah tanggal offset
- 400 DEPOSIT_APPLY_FUTURE_DATE: tanggal sesudah hari ini
- 400 DEPOSIT_OFFSET_ALLOCATION_SUM: jumlah per Invoice di allocations tidak sama dengan offsetAmount
- 400 DEPOSIT_OFFSET_ALLOCATION_INVALID: Invoice di allocations tidak ditemukan, milik pihak lain, tidak terbuka, dipilih dua kali, atau sisa tagihannya kurang
- 400 DEPOSIT_OFFSET_EXCEEDS_REMAINING: offset melebihi sisa uang muka
- 400 PERIOD_CLOSED: tahun buku tanggal offset tertutup
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)
- 400 DEPOSIT_REFUND_BEFORE_DEPOSIT: tanggal refund kas sebelum tanggal uang muka
- 400 DEPOSIT_REFUND_FUTURE_DATE: tanggal refund kas sesudah hari ini
- 400 DEPOSIT_REFUND_EXCEEDS_REMAINING: refund kas melebihi sisa uang muka
- 403: refund kas (cashAmount > 0) tanpa izin modul Pembayaran (edit) atau tanpa capability deposit.refund

**Tool terkait:** [`cdep_balance`](#cdep_balance), [`cdep_refund_list`](#cdep_refund_list), [`cdep_refund_cancel`](#cdep_refund_cancel), [`cdep_refund_payment_cancel`](#cdep_refund_payment_cancel)

### cdep_refund_cancel

**Ringkasan:** Membatalkan satu refund kas uang muka Customer lewat ID jurnalnya (untuk refund lama yang hanya berupa jurnal; jurnal milik dokumen refund PAY membatalkan dokumen itu): jurnal refund dibatalkan, refundedAmount uang muka turun sebesar refund, saldo uang muka Customer dipulihkan. Pakai journalEntryId dari cdep_refund_list. Setelah semua refund dibatalkan, uang mukanya bisa dibatalkan (cdep_cancel). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/customer-deposits/:id/refunds/:journalId/cancel` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Payment uang muka. |
| `journalId` | path | `string` | ya | ID jurnal refund (journalEntryId dari cdep_refund_list). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal refund. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_refund_cancel",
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
  "confirm": "Batalkan refund uang muka Customer <id>. Jurnalnya dibatalkan dan saldo uang mukanya kembali"
}
```

**Isi hasil:** { message: 'Refund uang muka dibatalkan.', journalEntryId, entryNumber, amount, refundedAmount }.

**Efek pembukuan/stok:** Batalkan jurnal refund (DR 2.1.2 Uang Muka Customer / CR Kas/Bank): jurnal Cancelled, ledger isCancelled, saldo akun dibalik. refundedAmount uang muka berkurang sebesar refund, party.customerDepositBalance bertambah.

**Teks konfirmasi:** Batalkan refund uang muka Customer {id}. Jurnalnya dibatalkan dan saldo uang mukanya kembali

**Prasyarat**

- Jurnal refund belum dibatalkan dan tahun bukunya masih terbuka.
- Pengguna memiliki capability doc.cancel.

**Error umum**

- 400 DEPOSIT_REFUND_MISMATCH: jurnal bukan refund dari uang muka ini, atau jurnal lama tanpa tanda sumber yang bentuknya bukan jurnal refund modul Uang Muka (mis. jurnal manual bernarasi "Refund UM ..."), atau refund lama yang tidak bisa dicocokkan dengan aman (koreksi lewat jurnal manual)
- 400 STALE_STATUS: refund sudah dibatalkan (juga hasil klik ganda/retry; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku jurnal refund tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUND_OVER_CANCEL: jumlah refund melebihi refundedAmount tercatat; koreksi lewat jurnal manual
- 400: uang muka tidak ditemukan atau bukan tipe uang muka Customer (uang muka berstatus Cancelled tetap boleh: data lama yang dibatalkan saat masih ada refund dikoreksi dengan membatalkan refundnya)
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 DEPOSIT_REFUND_MISMATCH: jurnal milik dokumen refund PAY dari uang muka lain
- 400 DEPOSIT_REFUND_PROFORMA_CANCELLED: uang muka tertaut ke Proforma Invoice yang sudah dibatalkan; refund-nya tetap (bila uangnya kembali diterima, catat uang muka baru)

**Tool terkait:** [`cdep_refund_list`](#cdep_refund_list), [`cdep_cancel`](#cdep_cancel), [`cdep_refund_payment_cancel`](#cdep_refund_payment_cancel)

### cdep_refund_list

**Ringkasan:** Daftar refund kas satu uang muka Customer (dokumen refund PAY dan jurnal refund lama), terbaru dulu, termasuk yang sudah dibatalkan: nomor jurnal, tanggal, jumlah, akun kas/bank, status, dan siapa/alasan pembatalannya. Jurnal lama tanpa tanda sumber hanya tampil bila bentuknya persis jurnal refund modul Uang Muka (jurnal manual bernarasi serupa tidak ikut).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `view`)
- **Handler:** `GET /api/customer-deposits/:id/refunds` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Payment uang muka. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_refund_list",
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

- 404: uang muka Customer tidak ditemukan

**Tool terkait:** [`cdep_refund`](#cdep_refund), [`cdep_refund_cancel`](#cdep_refund_cancel), [`cdep_refund_payment_cancel`](#cdep_refund_payment_cancel)

### cdep_refund_payment_cancel

**Ringkasan:** Membatalkan satu dokumen refund kas uang muka Customer (Pembayaran PAY tipe CustomerDepositRefund): dokumen Cancelled, jurnal JV-<PAY> dibatalkan, refundedAmount uang muka turun sebesar refund, saldo uang muka Customer dipulihkan. Pakai refundPaymentId dari cdep_refund_list (refund lama tanpa dokumen: cdep_refund_cancel). Setelah semua refund dibatalkan, uang mukanya bisa dibatalkan (cdep_cancel). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/customer-deposits/refunds/:id/cancel` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen refund (refundPaymentId dari cdep_refund_list). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di dokumen dan jurnal refund. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_refund_payment_cancel",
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
  "confirm": "Batalkan refund uang muka Customer <id>. Jurnalnya dibatalkan dan saldo uang mukanya kembali"
}
```

**Isi hasil:** { message: 'Refund uang muka dibatalkan.', id, paymentNumber, status, journalEntryId, entryNumber, amount, refundedAmount }.

**Efek pembukuan/stok:** Dokumen refund Cancelled; batalkan jurnal JV-<PAY> (DR 2.1.2 Uang Muka Customer / CR Kas/Bank): jurnal Cancelled, ledger isCancelled, saldo akun dibalik. refundedAmount uang muka berkurang sebesar refund, party.customerDepositBalance bertambah.

**Teks konfirmasi:** Batalkan refund uang muka Customer {id}. Jurnalnya dibatalkan dan saldo uang mukanya kembali

**Prasyarat**

- Dokumen refund belum dibatalkan dan tahun buku jurnalnya masih terbuka.
- Pengguna memiliki capability doc.cancel.

**Error umum**

- 400 DEPOSIT_REFUND_NOT_FOUND: tidak ada dokumen refund uang muka Customer dengan ID itu
- 400 STALE_STATUS: refund sudah dibatalkan (juga hasil klik ganda/retry; tidak ada yang dibalik dua kali)
- 400 PERIOD_CLOSED: tahun buku jurnal refund tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DEPOSIT_REFUND_OVER_CANCEL: jumlah refund melebihi refundedAmount tercatat; koreksi lewat jurnal manual
- 403: tanpa capability doc.cancel
- 400: alasan pembatalan maksimal 500 karakter
- 400 DEPOSIT_REFUND_PROFORMA_CANCELLED: uang muka tertaut ke Proforma Invoice yang sudah dibatalkan; refund-nya tetap (bila uangnya kembali diterima, catat uang muka baru)

**Tool terkait:** [`cdep_refund_list`](#cdep_refund_list), [`cdep_refund_cancel`](#cdep_refund_cancel), [`cdep_cancel`](#cdep_cancel)

### cdep_summary

**Ringkasan:** Ringkasan KPI uang muka Customer (total, terpakai, sisa, jumlah per status turunan) untuk filter yang sama dengan mode paging cdep_list.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `customer_deposit` / `view`)
- **Handler:** `GET /api/customer-deposits/summary` (src/routes/customerDeposits.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Active`, `PartiallyUsed`, `FullyUsed`, `Draft`, `Submitted`, `Cancelled` | tidak | Status turunan atau status dokumen. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor/Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "cdep_summary",
  "args": {
    "status": "Active",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Total uang muka, terpakai, refund, sisa, dan hitungan per state.>"
}
```

**Isi hasil:** Total uang muka, terpakai, refund, sisa, dan hitungan per state.

**Tool terkait:** [`cdep_list`](#cdep_list)

### crm_activity_create

**Ringkasan:** Mencatat aktivitas sales (telepon, WA, kunjungan, email, catatan) pada Customer dan/atau Pertanyaan Customer, opsional dengan tanggal follow-up berikutnya. Pada Pertanyaan Customer: tanggal berikutnya menjadi follow-up Pertanyaan Customer; tanpa tanggal, follow-up Pertanyaan Customer dianggap selesai; Pertanyaan Customer Baru menjadi Diproses. Pada Customer: follow-up Customer sebelumnya dianggap selesai.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `POST /api/crm/activities` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | body | `uuid` | tidak | Id Customer. Wajib bila inquiryId kosong. |
| `inquiryId` | body | `uuid` | tidak | Id Pertanyaan Customer terkait. |
| `contactId` | body | `uuid` | tidak | Id kontak PIC yang dihubungi. |
| `type` | body | enum: `Telepon`, `WhatsApp`, `Kunjungan`, `Email`, `Catatan` | ya | Jenis aktivitas. |
| `summary` | body | `string` | ya | Ringkasan percakapan (mis. minta harga 5 ton, kirim minggu depan). |
| `outcome` | body | `string` | tidak | Hasil atau kesepakatan. |
| `occurredAt` | body | `date` | tidak | Tanggal kejadian (YYYY-MM-DD); kosong = sekarang. |
| `nextFollowUpDate` | body | `date` | tidak | Tanggal follow-up berikutnya (YYYY-MM-DD). |
| `source` | body | enum: `form`, `aira` | tidak | Isi 'aira' bila dicatat lewat AIRA. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_activity_create",
  "args": {
    "type": "Telepon",
    "summary": "<summary>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Aktivitas yang dibuat (id, type, summary, nextFollowUpDate, party, inquiry, contact).>"
}
```

**Isi hasil:** Aktivitas yang dibuat (id, type, summary, nextFollowUpDate, party, inquiry, contact).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Catat aktivitas Customer[: {type}][, tindak lanjut berikutnya {nextFollowUpDate}]

**Error umum**

- 400: aktivitas harus tertaut ke Customer atau Pertanyaan Customer.
- 400: kontak bukan milik Customer ini.

**Tool terkait:** [`crm_followup_list`](#crm_followup_list), [`crm_party_overview`](#crm_party_overview), [`inq_create`](#inq_create)

### crm_activity_delete

**Ringkasan:** Menghapus aktivitas sales. Hanya pencatatnya, atau pemegang capability doc.cancel.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `DELETE /api/crm/activities/:id` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id aktivitas. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_activity_delete",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Hapus aktivitas Customer 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** { success: true }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Hapus aktivitas Customer[ {id}]

### crm_activity_get

**Ringkasan:** Detail satu aktivitas sales: jenis, ringkasan, hasil, tanggal follow-up, Customer, Pertanyaan Customer, kontak, dan pencatat.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/activities/:id` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id aktivitas. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_activity_get",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Aktivitas dengan party, inquiry, contact, creator.>"
}
```

**Isi hasil:** Aktivitas dengan party, inquiry, contact, creator.

### crm_activity_list

**Ringkasan:** Riwayat aktivitas sales (telepon, WA, kunjungan, email, catatan) untuk satu Customer atau satu Pertanyaan Customer, terbaru di atas.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/activities` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | tidak | Id Customer (wajib salah satu dengan inquiryId). |
| `inquiryId` | query | `uuid` | tidak | Id Pertanyaan Customer. |
| `page` | query | `number` | tidak | Nomor halaman (mulai 1). |
| `limit` | query | `number` | tidak | Jumlah per halaman (maks 100). |

**Contoh pemanggilan**

```json
{
  "tool": "crm_activity_list",
  "args": {
    "partyId": "00000000-0000-0000-0000-000000000000",
    "inquiryId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{id, type, summary, outcome, occurredAt, nextFollowUpDate, followUpDoneAt, source>"
}
```

**Isi hasil:** { data: [{id, type, summary, outcome, occurredAt, nextFollowUpDate, followUpDoneAt, source, party, inquiry, contact, creator}], total, page, limit }

**Tool terkait:** [`crm_activity_create`](#crm_activity_create)

### crm_contact_create

**Ringkasan:** Menambah kontak PIC pada Customer. Nomor telepon dinormalkan ke 62xxx; hasil memuat peringatan bila nomor sama sudah dipakai Customer lain. Kontak pertama otomatis menjadi kontak utama.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `POST /api/crm/parties/:id/contacts` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id Customer (Party). |
| `name` | body | `string` | ya | Nama kontak. |
| `position` | body | `string` | tidak | Jabatan. |
| `phone` | body | `string` | tidak | Nomor telepon/WA. |
| `email` | body | `email` | tidak | Email. |
| `isPrimary` | body | `boolean` | tidak | Jadikan kontak utama. |
| `notes` | body | `string` | tidak | Catatan. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_contact_create",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000",
    "name": "<name>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ contact, warning{ phoneUsedBy[] } }>"
}
```

**Isi hasil:** { contact, warning{ phoneUsedBy[] } }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Tambah kontak ke Customer {id}

**Tool terkait:** [`crm_contact_list`](#crm_contact_list)

### crm_contact_delete

**Ringkasan:** Menghapus kontak PIC Customer. Aktivitas yang menyebut kontak ini tetap ada, tautan kontaknya dikosongkan.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `DELETE /api/crm/contacts/:id` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id kontak. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_contact_delete",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Hapus kontak Customer 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** { success: true }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Hapus kontak Customer[ {id}]

### crm_contact_list

**Ringkasan:** Daftar kontak PIC milik satu Customer (kontak utama di atas). Nomor telepon dalam format 62xxx.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/parties/:id/contacts` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id Customer (Party). |

**Contoh pemanggilan**

```json
{
  "tool": "crm_contact_list",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<[{ id, name, position, phone, email, isPrimary, notes }]>"
}
```

**Isi hasil:** [{ id, name, position, phone, email, isPrimary, notes }]

**Tool terkait:** [`crm_contact_create`](#crm_contact_create), [`crm_contact_update`](#crm_contact_update)

### crm_contact_update

**Ringkasan:** Mengubah kontak PIC Customer (nama, jabatan, telepon, email, kontak utama, catatan). Kirim semua field yang ingin dipertahankan.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `PUT /api/crm/contacts/:id` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id kontak. |
| `name` | body | `string` | ya | Nama kontak. |
| `position` | body | `string` | tidak | Jabatan. |
| `phone` | body | `string` | tidak | Nomor telepon/WA. |
| `email` | body | `email` | tidak | Email. |
| `isPrimary` | body | `boolean` | tidak | Jadikan kontak utama. |
| `notes` | body | `string` | tidak | Catatan. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_contact_update",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000",
    "name": "<name>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ contact, warning{ phoneUsedBy[] } }>"
}
```

**Isi hasil:** { contact, warning{ phoneUsedBy[] } }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Ubah kontak Customer[ {id}]

**Tool terkait:** [`crm_contact_list`](#crm_contact_list)

### crm_followup_list

**Ringkasan:** Daftar yang perlu ditindaklanjuti hari ini: pertanyaan Customer jatuh tempo follow-up, follow-up Customer, Penawaran terkirim tanpa jawaban, dan Customer langganan yang terlambat order.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/followups` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `ownerId` | query | `string` | tidak | PIC sales: 'me' (aktor), UUID pengguna, atau 'unassigned'. Tanpa filter = semua. Dengan UUID/me, item tanpa PIC ikut tampil. |
| `kinds` | query | `string` | tidak | Daftar jenis dipisah koma: inquiry, party, quotation, reorder. Kosong = semua. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_followup_list",
  "args": {
    "ownerId": "<id>",
    "kinds": "<kinds>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ today, items: [{kind, id, partyId, partyName, title, documentNumber, dueOn, overdueDays,>"
}
```

**Isi hasil:** { today, items: [{kind, id, partyId, partyName, title, documentNumber, dueOn, overdueDays, ownerId, ownerName, phone, note}], counts{inquiry,party,quotation,reorder} }. kind=inquiry -> id Pertanyaan Customer; party -> id aktivitas; quotation -> id Penawaran; reorder -> id Customer.

**Tool terkait:** [`crm_followup_settle`](#crm_followup_settle), [`crm_activity_create`](#crm_activity_create), [`crm_reorder_radar`](#crm_reorder_radar)

### crm_followup_settle

**Ringkasan:** Menandai follow-up selesai atau menundanya ke tanggal lain. kind=inquiry untuk follow-up Pertanyaan Customer, kind=party untuk follow-up Customer (id aktivitas dari crm_followup_list).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `POST /api/crm/followups/settle` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `kind` | body | enum: `inquiry`, `party` | ya | inquiry atau party. |
| `id` | body | `uuid` | ya | Id Pertanyaan Customer (kind=inquiry) atau id aktivitas (kind=party). |
| `snoozeTo` | body | `date` | tidak | Isi untuk menunda ke tanggal ini (YYYY-MM-DD); kosong = tandai selesai. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_followup_settle",
  "args": {
    "kind": "inquiry",
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ success: true }>"
}
```

**Isi hasil:** { success: true }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Perbarui tindak lanjut[ {kind}][ ({id})][, tunda sampai {snoozeTo}]

**Tool terkait:** [`crm_followup_list`](#crm_followup_list)

### crm_party_bulk_owner

**Ringkasan:** Mengganti PIC sales banyak Customer sekaligus (maksimal 500).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `POST /api/crm/parties/bulk-owner` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyIds` | body | `array<uuid>` | ya | Daftar id Customer. |
| `salesOwnerId` | body | `uuid` | ya | Id pengguna PIC sales baru; untuk melepas PIC: kosongkan: ["salesOwnerId"]. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["salesOwnerId"]`): `salesOwnerId`

**Contoh pemanggilan**

```json
{
  "tool": "crm_party_bulk_owner",
  "args": {
    "partyIds": [],
    "salesOwnerId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ganti PIC penjualan beberapa Customer menjadi 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** { updated: jumlah Customer diubah }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Ganti PIC penjualan beberapa Customer[ menjadi {salesOwnerId}]

### crm_party_overview

**Ringkasan:** Ringkasan 360 derajat satu Customer: kontak, 10 aktivitas terakhir, Pertanyaan Customer dan Penawaran terbuka, pembelian 12 bulan, invoice terakhir, piutang (bila boleh melihat invoice), dan status radar pesan ulang.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/parties/:id/overview` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id Customer (Party). |

**Contoh pemanggilan**

```json
{
  "tool": "crm_party_overview",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ party, contacts[], activities[], activityTotal, inquiries[], quotations[], purchases{las>"
}
```

**Isi hasil:** { party, contacts[], activities[], activityTotal, inquiries[], quotations[], purchases{last12MonthsTotal,last12MonthsCount,lastInvoice}, reorder }

**Tool terkait:** [`crm_activity_create`](#crm_activity_create), [`crm_contact_create`](#crm_contact_create)

### crm_party_profile_update

**Ringkasan:** Mengubah profil sales Customer: PIC sales, siklus order manual (hari) untuk radar pesan ulang, atau jeda radar sampai tanggal tertentu. Field yang tidak dikirim tidak berubah; argumen kosongkan mengosongkannya.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `crm` / `edit`)
- **Handler:** `PUT /api/crm/parties/:id/profile` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | Id Customer (Party). |
| `salesOwnerId` | body | `uuid` | tidak | Id pengguna PIC sales (lihat crm_sales_users); dikosongkan = tanpa PIC. |
| `reorderCycleDays` | body | `number` | tidak | Siklus order dalam hari; dikosongkan = pakai rata-rata riwayat invoice. |
| `reorderSnoozedUntil` | body | `date` | tidak | Sembunyikan dari radar sampai tanggal ini; dikosongkan = aktif lagi. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["salesOwnerId"]`): `salesOwnerId`, `reorderCycleDays`, `reorderSnoozedUntil`

**Contoh pemanggilan**

```json
{
  "tool": "crm_party_profile_update",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ id, salesOwnerId, reorderCycleDays, reorderSnoozedUntil }>"
}
```

**Isi hasil:** { id, salesOwnerId, reorderCycleDays, reorderSnoozedUntil }

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya data CRM (kontak, aktivitas, tindak lanjut).

**Teks konfirmasi:** Ubah profil penjualan Customer {id}

**Tool terkait:** [`crm_party_overview`](#crm_party_overview), [`crm_reorder_radar`](#crm_reorder_radar)

### crm_reorder_radar

**Ringkasan:** Radar pesan ulang: Customer langganan dengan siklus order (manual per Customer atau rata-rata jarak invoice) beserta status terlambat, tanggal order terakhir, dan nilai order rata-rata.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/reorder-radar` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `ownerId` | query | `string` | tidak | PIC sales: 'me' (aktor), UUID pengguna, atau 'unassigned'. Tanpa filter = semua. Dengan UUID/me, item tanpa PIC ikut tampil. |
| `state` | query | enum: `late`, `ok`, `snoozed`, `insufficient` | tidak | Saring status radar. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_reorder_radar",
  "args": {
    "ownerId": "<id>",
    "state": "late"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{partyId, partyName, state, orderCount, lastOrderOn, avgIntervalDays, cycleDays, >"
}
```

**Isi hasil:** { data: [{partyId, partyName, state, orderCount, lastOrderOn, avgIntervalDays, cycleDays, cycleSource, daysSinceLastOrder, lateAfter, overdueDays, contactedSinceLate, avgOrderValue, salesOwnerName, phone}], settings }

**Tool terkait:** [`crm_party_profile_update`](#crm_party_profile_update), [`crm_followup_list`](#crm_followup_list)

### crm_sales_users

**Ringkasan:** Daftar pengguna aktif (id dan nama) untuk memilih PIC sales Customer atau Pertanyaan Customer.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/sales-users` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "crm_sales_users",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<[{ id, fullName }]>"
}
```

**Isi hasil:** [{ id, fullName }]

### crm_settings_get

**Ringkasan:** Pengaturan CRM: jam dan hari pengingat pagi, batas hari Penawaran tanpa jawaban, faktor toleransi dan minimal invoice radar pesan ulang.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `crm` / `view`)
- **Handler:** `GET /api/crm/settings` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "crm_settings_get",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ reminderEnabled, reminderTime, reminderDays[], quotationNoReplyDays, reorderToleranceFac>"
}
```

**Isi hasil:** { reminderEnabled, reminderTime, reminderDays[], quotationNoReplyDays, reorderToleranceFactor, reorderMinInvoices, lastReminderOn }

### crm_settings_update

**Ringkasan:** Mengubah pengaturan CRM: jam dan hari pengingat pagi, batas hari Penawaran tanpa jawaban, faktor toleransi dan minimal invoice radar pesan ulang. Butuh izin ubah Pengaturan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `crm` / `edit`)
- **Handler:** `PUT /api/crm/settings` (src/routes/crm.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `reminderEnabled` | body | `boolean` | ya | Aktifkan pengingat pagi. |
| `reminderTime` | body | `string` | ya | Jam kirim HH:MM (zona waktu bisnis). |
| `reminderDays` | body | `array<number>` | ya | Hari kirim, 1 = Senin sampai 7 = Minggu. |
| `quotationNoReplyDays` | body | `number` | ya | Penawaran terkirim dianggap tanpa jawaban setelah sekian hari. |
| `reorderToleranceFactor` | body | `number` | ya | Faktor toleransi siklus order (mis. 1.5). |
| `reorderMinInvoices` | body | `number` | ya | Minimal invoice agar rata-rata siklus dihitung. |

**Contoh pemanggilan**

```json
{
  "tool": "crm_settings_update",
  "args": {
    "reminderEnabled": true,
    "reminderTime": "<reminderTime>",
    "reminderDays": [],
    "quotationNoReplyDays": 1,
    "reorderToleranceFactor": 1,
    "reorderMinInvoices": 1
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah pengaturan CRM (pengingat pagi aktif: ya)"
}
```

**Isi hasil:** Pengaturan CRM setelah disimpan.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Mengubah jadwal pengingat dan ambang daftar tindak lanjut untuk semua pengguna.

**Teks konfirmasi:** Ubah pengaturan CRM[ (pengingat pagi aktif: {reminderEnabled})]

**Tool terkait:** [`crm_settings_get`](#crm_settings_get)

### do_cancel

**Ringkasan:** Membatalkan Surat Jalan: stok dikembalikan (per gudang), jurnal HPP-nya dibatalkan, mutasi stok ditandai batal, status Cancelled. Ditolak bila ada barisnya yang sudah ditagih, diretur, atau ditutup sisanya.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `delivery_order` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/delivery-orders/:id/cancel` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |

**Contoh pemanggilan**

```json
{
  "tool": "do_cancel",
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
  "confirm": "Batalkan Surat Jalan <id>. Stok kembali dan jurnal HPP-nya dibatalkan"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Stok: mengembalikan stok & mutasi keluar dibatalkan (nilai persediaan kembali sebesar nilai keluarnya). Jurnal HPP SJ (JV-COGS-<nomor SJ>, atau JV-<nomor SJ> untuk barang tanpa ditagih, beserta PPN Keluarannya) dibatalkan; akrual pendapatan bulan yang masih terbuka ikut dicabut. Bila barang item itu sudah keluar sesudah surat jalan ini, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay mutasi stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN per mutasi yang dibalik, bertanggal hari pembatalan, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation di dokumen ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama.

**Teks konfirmasi:** Batalkan Surat Jalan {id}. Stok kembali dan jurnal HPP-nya dibatalkan

**Prasyarat**

- Tahun buku tanggal SJ masih terbuka.

**Error umum**

- 400 DO_IN_USE: ada baris yang sudah ditagih, diretur, atau ditutup sisanya; batalkan dulu Invoice, retur, atau penutupannya
- 400: surat jalan sudah dibatalkan.
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan dokumen ini lebih dulu; tidak ada yang dibalik dua kali. Muat ulang lalu periksa statusnya.
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 409 TRUE_UP_PRE_BASELINE: mutasi stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai

### do_close_remainder

**Ringkasan:** Menutup sisa Surat Jalan penjualan yang tidak akan ditagih. kind wajib dari pengguna: tanyakan apakah Customer menerima barangnya. SHORT = kurang diterima (tidak ada PPN terutang); NOT_CHARGED = diterima tetapi tidak ditagih (PPN-nya tetap terutang). Sebelum menutup, sebutkan nilai dan PPN sisanya dari do_get rest. Tanpa lines seluruh sisa ditutup. Barang yang kembali ke gudang bukan penutupan: pakai sret_create. Peran tanpa approval.bypass hanya mengajukan: 202 pendingApproval (DeliveryOrderCloseRemainder).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `POST /api/delivery-orders/:id/close-remainder` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |
| `kind` | body | enum: `SHORT`, `NOT_CHARGED` | ya | SHORT = kurang diterima Customer; NOT_CHARGED = diterima, tidak ditagih. Tanyakan, jangan dipilih sendiri. |
| `reason` | body | `string` | ya | Alasan dari pengguna, 10 sampai 500 karakter. |
| `date` | body | `date` | tidak | Tanggal penutupan YYYY-MM-DD; bawaan hari ini, atau hari disetujui. |
| `lines` | body | `array<object>` | tidak | Hanya bila sebagian sisa yang ditutup; kosong = seluruh sisa semua baris. |
| `lines[].deliveryOrderItemId` | body | `uuid` | ya | ID baris Surat Jalan (do_get items[].id). |
| `lines[].quantity` | body | `number` | ya | Jumlah yang ditutup, paling banyak sisa barisnya. |

**Contoh pemanggilan**

```json
{
  "tool": "do_close_remainder",
  "args": {
    "id": "<id>",
    "kind": "SHORT",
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
  "confirm": "Tutup sisa Surat Jalan <id>, jenis kurang diterima. Sisanya tidak ditagih lagi"
}
```

**Isi hasil:** 201: { closureId, journalId (null bila tanpa jurnal), rest (seperti do_get) }. 202 (peran tanpa approval.bypass): { pendingApproval: true, request, message }.

**Efek pembukuan/stok:** SHORT: tidak ada jurnal; sisanya tidak bisa ditagih lagi. NOT_CHARGED: DR HPP / CR PPN Keluaran sebesar PPN sisanya; HPP barangnya tetap. Akrual pendapatan bulan yang masih terbuka disesuaikan. Tidak ada efek stok.

**Teks konfirmasi:** Tutup sisa Surat Jalan {id}, jenis {kind}. Sisanya tidak ditagih lagi

**Prasyarat**

- Surat Jalan penjualan yang sudah diposting dan masih punya sisa belum ditagih.

**Error umum**

- 400 DO_REST_REASON_REQUIRED: alasan kurang dari 10 karakter; tanyakan ke pengguna
- 400 DO_REST_NOTHING_OPEN: tidak ada sisa yang terbuka, atau jumlahnya melebihi sisa
- 400 DO_REST_DATE_RANGE: tanggal sebelum pengiriman, sebelum penutupan, atau sesudah hari ini
- 400 DO_RELEASED / DELIVERY_BILLING_OLD_REST: Surat Jalan lama yang perlu Jurnal Peralihan dulu
- 400 PERIOD_CLOSED / PERIOD_LOCKED: tanggalnya di tahun buku tertutup atau bulan terkunci
- 409: sudah ada pengajuan tutup atau buka sisa yang menunggu persetujuan untuk Surat Jalan ini (appr_pending)
- 400 DO_REST_AMOUNT_CHANGED: PPN sisanya berubah sejak diajukan (saat menyetujui); ajukan ulang
- 400 DO_PRICE_MISSING / DO_VAT_MISSING: NOT_CHARGED butuh harga dan status PPN; isi dulu lewat do_set_prices

**Tool terkait:** [`do_get`](#do_get), [`do_reopen_remainder`](#do_reopen_remainder), [`sret_create`](#sret_create), [`si_create`](#si_create)

### do_create

**Ringkasan:** Membuat Surat Jalan tanpa Sales Order: stok barang langsung keluar dan HPP-nya langsung dijurnal. noteType menentukan jenisnya: SALES = penjualan (bawaan bila tidak dikirim), SAMPLE = sampel, DONATION = sumbangan, REPLACEMENT = pengganti barang rusak, CONSIGNMENT_RETURN = pengembalian barang titipan Customer. Bila pengguna tidak jelas menyebut barangnya dijual atau diberikan, tanyakan jenisnya; jangan memilih sendiri. Barang tanpa ditagih (SAMPLE, DONATION, REPLACEMENT) oleh peran tanpa approval.bypass juga menunggu persetujuan (HTTP 202). Bila allowNegativeStock=true tanpa capability inventory.negative_stock, SJ juga masuk antrian persetujuan (HTTP 202). Pindah barang antar gudang bukan Surat Jalan: pakai stf_create.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** hanya untuk barang tanpa ditagih (sampel, sumbangan, pengganti) oleh peran tanpa `approval.bypass`, dan untuk stok minus (`allowNegativeStock`) oleh peran tanpa `inventory.negative_stock`, juga bila ia memegang `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Catatan akses:** Risiko direklasifikasi dari write (menggerakkan stok).
- **Handler:** `POST /api/delivery-orders` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `noteType` | body | enum: `SALES`, `SAMPLE`, `DONATION`, `REPLACEMENT`, `CONSIGNMENT_RETURN` | tidak | Jenis Surat Jalan: SALES = penjualan (bawaan bila tidak dikirim), SAMPLE = sampel, DONATION = sumbangan, REPLACEMENT = pengganti barang rusak, CONSIGNMENT_RETURN = pengembalian barang titipan Customer. Tanyakan bila tidak jelas. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `partyId` | body | `uuid` | ya | ID Customer/Supplier (Party). |
| `nomorMobil` | body | `string` | tidak |  |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `items` | body | `array<object>` | ya | Baris SJ: inventoryItemId, warehouseId, itemName, quantity, unit, description, dan untuk penjualan price, priceDiscount, priceTaxPct. salesOrderItemId tidak dipakai di sini (SJ dari Sales Order dibuat lewat so_generate_do). |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].description` | body | `string` | tidak |  |
| `items[].salesOrderItemId` | body | `uuid` | tidak |  |
| `items[].price` | body | `number` | tidak | Harga satuan sebelum PPN, hanya untuk SALES tanpa Sales Order; tidak boleh Rp 0 untuk barang stok (DO_ZERO_PRICE). Dari pengguna, jangan ditebak. Dipakai untuk isian Invoice dan akrual pendapatan akhir bulan. |
| `items[].priceDiscount` | body | `number` | tidak | Diskon % atas price. |
| `items[].priceTaxPct` | body | `number` | tidak | PPN % atas price; kosong = menurut status PPN barang, 0 = tanpa PPN. |
| `allowNegativeStock` | body | `boolean` | tidak | Izinkan stok minus (diantrikan persetujuan bila tanpa capability). |
| `negativeStockReason` | body | `string` | tidak | Alasan stok minus (ikut ke notifikasi persetujuan). |
| `temporaryNoteIds` | body | `array<string>` | tidak | Surat Jalan Sementara (Open) Customer yang ditautkan. |

**Contoh pemanggilan**

```json
{
  "tool": "do_create",
  "args": {
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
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

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat Surat Jalan untuk 00000000-0000-0000-0000-000000000000 tanggal 31 Jan 2026. Stok keluar dan HPP-nya dijurnal"
}
```

**Isi hasil:** 201: DeliveryOrder Submitted (items, stockMovement). 202: { pendingApproval, request, message } untuk stok minus atau barang tanpa ditagih yang menunggu persetujuan.

**Efek pembukuan/stok:** Stok: mutasi Keluar per item (stok turun, per gudang) dengan unitCost HPP rata-rata terkunci saat kirim. Jurnal HPP langsung bertanggal Surat Jalan sebesar nilai barang yang keluar: SALES dan CONSIGNMENT_RETURN JV-COGS-<nomor SJ>, DR akun peran COGS / CR Persediaan; SAMPLE, DONATION, dan REPLACEMENT JV-<nomor SJ>, DR beban sampel, sumbangan, atau pengganti barang (peran SAMPLE_EXPENSE, DONATION_EXPENSE, REPLACEMENT_EXPENSE) / CR Persediaan, ditambah PPN Keluaran atas nilai barangnya bila perusahaan PKP dan barangnya kena PPN. Yang menunggu persetujuan: hanya ApprovalRequest DeliveryOrder, belum ada efek stok atau jurnal sampai disetujui.

**Teks konfirmasi:** Buat Surat Jalan[ jenis {noteType}] untuk {partyId}[ tanggal {date}]. Stok keluar dan HPP-nya dijurnal

**Prasyarat**

- Tahun fiskal terbuka.
- Customer aktif bertipe Customer.
- Stok cukup di gudang sumber.

**Error umum**

- 400 STOCK_INSUFFICIENT: stok gudang sumber tidak cukup (baris item yang sama dijumlah per gudang; pesan menyebut tersedia dan dibutuhkan)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400: item perlu gudang sumber.
- 400: Customer tidak aktif.
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DO_SO_LINE_INVALID: baris membawa salesOrderItemId padahal SJ standalone tidak berasal dari Sales Order; buat SJ dari Sales Order lewat so_generate_do
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 DO_ZERO_PRICE: harga barang stok Rp 0; barang gratis memakai jenis SAMPLE, DONATION, atau REPLACEMENT (tanyakan yang mana)
- 400 DO_PRICE_NOT_ALLOWED: harga diisi di jenis selain SALES atau di baris Sales Order
- 400 DO_NEGATIVE_STOCK_SALES_ONLY: stok minus hanya untuk SALES
- 400 ITEM_CONSIGNED: CONSIGNMENT_RETURN hanya untuk barang titipan Customer itu; jenis lain tidak boleh memuat barang titipan
- 400 ACCOUNT_MAPPING_MISSING: peran akun jenis Surat Jalan itu (COGS, SAMPLE_EXPENSE, DONATION_EXPENSE, REPLACEMENT_EXPENSE) belum dipetakan di Akun Sistem

**Tool terkait:** [`do_pending`](#do_pending), [`si_create`](#si_create), [`tdn_linkable`](#tdn_linkable), [`do_set_prices`](#do_set_prices), [`stf_create`](persediaan.md#stf_create)

### do_from_invoice

**Ringkasan:** Membuat Surat Jalan retroaktif dari Invoice Penjualan lama yang dijual langsung (invoice itu sendiri punya mutasi stok keluar aktif; SJ menyusul). Tidak menggerakkan stok lagi dan langsung tertaut ke invoice. Invoice yang ditagih dari Surat Jalan ditolak.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `POST /api/delivery-orders/from-invoice/:invoiceId` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `invoiceId` | path | `string` | ya | ID Invoice Penjualan sumber. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `nomorMobil` | body | `string` | tidak |  |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "do_from_invoice",
  "args": {
    "invoiceId": "<id>",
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
  "confirm": "Buat Surat Jalan susulan dari Invoice <id> tanggal 31 Jan 2026"
}
```

**Isi hasil:** DeliveryOrder yang dibuat (tertaut invoice).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata (stok dan HPP sudah dicatat Invoice lama itu). Hanya membuat dokumen SJ Submitted tertaut invoice.

**Teks konfirmasi:** Buat Surat Jalan susulan dari Invoice[ {invoiceId}][ tanggal {date}]

**Prasyarat**

- Invoice belum dibatalkan dan belum punya SJ.
- Invoice penjualan langsung lama: punya mutasi stok keluar aktif sendiri dan tidak ada baris yang ditagih dari Surat Jalan.

**Error umum**

- 400: invoice sudah dibatalkan.
- 400: invoice sudah punya Surat Jalan.
- 400 DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE: invoice tidak punya mutasi stok keluar aktif sendiri, atau barisnya ditagih dari Surat Jalan; buat Surat Jalan biasa lalu tagih dari situ
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`si_create`](#si_create)

### do_get

**Ringkasan:** Detail satu Surat Jalan: jenis (noteType), baris, gudang, mutasi stok, Customer, semua Invoice aktif yang menagihnya, dan sisa yang belum ditagih beserta nilainya, penutupan sisa, dan akrual akhir bulannya.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/delivery-orders/:id` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |

**Contoh pemanggilan**

```json
{
  "tool": "do_get",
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
  "data": "<DeliveryOrder lengkap: noteType, billingStatus, items (inventoryItem, warehouse, stockMove>"
}
```

**Isi hasil:** DeliveryOrder lengkap: noteType, billingStatus, items (inventoryItem, warehouse, stockMovement, quantity, qtyInvoiced, qtyReturnedUnbilled, qtyClosed, price, priceDiscount, priceTaxPct), customer, invoice (yang pertama), invoices[] {id, invoiceNumber, status, date}, rest {lines[] {deliveryOrderItemId, open, price, priceSource SALES_ORDER|NOTE, net, vatPct, vat, problem}, net, vat, closures[] {id, kind, reason, closedDay, vat, reopenedDay}, accruals[] {month, net, vat}}.

**Error umum**

- 404: surat jalan tidak ditemukan.

**Tool terkait:** [`do_set_prices`](#do_set_prices), [`do_close_remainder`](#do_close_remainder), [`do_reopen_remainder`](#do_reopen_remainder)

### do_list

**Ringkasan:** Daftar Surat Jalan (Delivery Order/pengiriman) dengan paging. Filter: status, Customer, rentang tanggal, pencarian nomor DO / nama Customer / no. mobil. status Submitted = terposting dan masih punya sisa yang bisa ditagih (belum atau baru sebagian ditagih), Invoiced = ditagih penuh, NotBillable = tidak ada yang ditagih (sampel, sumbangan, pengganti, pengembalian titipan, sisa yang sudah ditutup atau diretur).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/delivery-orders` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200). |
| `status` | query | enum: `Submitted`, `Invoiced`, `NotBillable`, `Cancelled`, `Draft` | tidak | Submitted = masih ada sisa yang bisa ditagih; Invoiced = ditagih penuh; NotBillable = tidak ada yang ditagih. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor DO / nama Customer / no. mobil. |
| `sort` | query | `string` | tidak | date \| doNumber \| customer; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "do_list",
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
  "data": "<{ data: DeliveryOrder[], total, page, limit }: doNumber, Customer, tanggal, noteType, bill>"
}
```

**Isi hasil:** { data: DeliveryOrder[], total, page, limit }: doNumber, Customer, tanggal, noteType, billingStatus (Unbilled, Partial, Billed, NotBillable, Closed), Invoice pertama, jumlah item.

**Tool terkait:** [`do_get`](#do_get), [`do_pending`](#do_pending), [`do_unbilled`](#do_unbilled)

### do_patch

**Ringkasan:** Mengubah field header Surat Jalan saja (catatan, no. mobil, sopir, penerima). Tidak mengubah item/qty, mutasi stok, maupun biayanya. Hanya SJ berstatus Submitted di periode terbuka.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `PATCH /api/delivery-orders/:id` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |
| `notes` | body | `string` | tidak | Catatan. |
| `nomorMobil` | body | `string` | tidak | Nomor kendaraan. |
| `driverName` | body | `string` | tidak | Nama sopir. |
| `recipientName` | body | `string` | tidak | Nama penerima. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["notes"]`): `notes`, `nomorMobil`, `driverName`, `recipientName`

**Contoh pemanggilan**

```json
{
  "tool": "do_patch",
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
  "confirm": "Ubah data pengiriman Surat Jalan <id>"
}
```

**Isi hasil:** DeliveryOrder setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Ubah data pengiriman Surat Jalan {id}

**Error umum**

- 404: SJ tidak ditemukan.
- 400: hanya SJ Submitted yang bisa diubah.
- 400 STALE_STATUS: SJ dibatalkan atau ditagih oleh permintaan lain saat diubah; muat ulang lalu periksa statusnya
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`do_update`](#do_update)

### do_pending

**Ringkasan:** Daftar Surat Jalan penjualan milik satu Customer yang masih punya sisa yang bisa ditagih (tiap baris persediaan punya mutasi keluar aktif milik SJ itu sendiri), dengan sisa per baris (openQty) dan harga: dasar untuk membuat invoice dari SJ. Satu Surat Jalan boleh ditagih sebagian dan lewat beberapa Invoice; qty per baris paling banyak openQty. Bila pengguna tidak menyebut qty, tagih seluruh sisanya. Teruskan billingShare: potongan dan biayaLain ke header invoice (dihitung untuk seluruh sisa; bila hanya sebagian yang ditagih, tanyakan bagiannya). PPN: biarkan taxPct kosong supaya mengikuti SO atau barangnya. PPh per baris: teruskan salesOrderItem.pphPct ke pphPct baris invoice.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/delivery-orders/pending` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | ya | ID Customer (wajib). |

**Contoh pemanggilan**

```json
{
  "tool": "do_pending",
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
  "data": "<Array DeliveryOrder (items + openQty (yang masih bisa ditagih), price/priceDiscount/priceT>"
}
```

**Isi hasil:** Array DeliveryOrder (items + openQty (yang masih bisa ditagih), price/priceDiscount/priceTaxPct (SJ tanpa SO), inventoryItem, salesOrderItem{rate,discount,pphPct,taxPct,vatStatus}, customer, salesOrder{id,soNumber,customerRefNo,subtotal,taxPct,potongan,biayaLain,grandTotal,billedAmount,billedPotongan,billedBiayaLain} atau null, billingShare{taxPct,potongan,biayaLain} = PPN SO serta bagian potongan dan biaya lain SO untuk nilai sisa SJ itu).

**Error umum**

- 400: partyId wajib diisi.

**Tool terkait:** [`si_create`](#si_create), [`do_unbilled`](#do_unbilled), [`do_close_remainder`](#do_close_remainder)

### do_reopen_remainder

**Ringkasan:** Membuka kembali sisa Surat Jalan yang pernah ditutup dengan do_close_remainder, supaya bisa ditagih lagi. Alasan dari pengguna. Peran tanpa approval.bypass hanya mengajukan: 202 pendingApproval (DeliveryOrderCloseRemainder).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `POST /api/delivery-orders/:id/reopen-remainder` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |
| `closureId` | body | `uuid` | ya | ID penutupan (do_get rest.closures[].id). |
| `reason` | body | `string` | ya | Alasan dari pengguna, 10 sampai 500 karakter. |
| `date` | body | `date` | tidak | Tanggal buka kembali YYYY-MM-DD; bawaan hari ini, atau hari disetujui. |

**Contoh pemanggilan**

```json
{
  "tool": "do_reopen_remainder",
  "args": {
    "id": "<id>",
    "closureId": "00000000-0000-0000-0000-000000000000",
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
  "confirm": "Buka kembali sisa Surat Jalan <id> yang sudah ditutup. Sisanya bisa ditagih lagi"
}
```

**Isi hasil:** 201: { closureId, journalId (null bila tanpa jurnal), rest (seperti do_get) }. 202 (peran tanpa approval.bypass): { pendingApproval: true, request, message }.

**Efek pembukuan/stok:** Penutupan NOT_CHARGED: jurnal PPN-nya dibatalkan bila penutupan dan pembukaannya di bulan yang sama dan masih terbuka; selain itu jurnal kebalikannya bertanggal hari pembukaan. SHORT: tidak ada jurnal. Akrual pendapatan bulan yang masih terbuka disesuaikan. Tidak ada efek stok.

**Teks konfirmasi:** Buka kembali sisa Surat Jalan {id} yang sudah ditutup. Sisanya bisa ditagih lagi

**Error umum**

- 400 DO_REST_REASON_REQUIRED: alasan kurang dari 10 karakter; tanyakan ke pengguna
- 400 DO_REST_NOTHING_OPEN: tidak ada sisa yang terbuka, atau jumlahnya melebihi sisa
- 400 DO_REST_DATE_RANGE: tanggal sebelum pengiriman, sebelum penutupan, atau sesudah hari ini
- 400 DO_RELEASED / DELIVERY_BILLING_OLD_REST: Surat Jalan lama yang perlu Jurnal Peralihan dulu
- 400 PERIOD_CLOSED / PERIOD_LOCKED: tanggalnya di tahun buku tertutup atau bulan terkunci
- 409: sudah ada pengajuan tutup atau buka sisa yang menunggu persetujuan untuk Surat Jalan ini (appr_pending)
- 400 DO_REST_REOPENED: penutupan ini sudah dibuka kembali

**Tool terkait:** [`do_get`](#do_get), [`do_close_remainder`](#do_close_remainder), [`si_create`](#si_create)

### do_set_prices

**Ringkasan:** Mengisi atau mengubah harga baris Surat Jalan penjualan yang tidak berasal dari Sales Order, supaya pendapatannya bisa diakrual di akhir bulan dan Invoice-nya terisi. Baris yang tidak dikirim tetap. Harga dari pengguna: jangan menebaknya atau mengambil harga lama tanpa ditegaskan. Baris Sales Order memakai harga SO-nya (so_update).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `PUT /api/delivery-orders/:id/prices` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |
| `items` | body | `array<object>` | ya | Baris yang diisi harganya. |
| `items[].deliveryOrderItemId` | body | `uuid` | ya | ID baris Surat Jalan (do_get items[].id). |
| `items[].price` | body | `number` | ya | Harga satuan sebelum PPN; null menghapus harga yang tersimpan. Rp 0 ditolak untuk barang stok. |
| `items[].discountPct` | body | `number` | tidak | Diskon %, 0 sampai 100. |
| `items[].taxPct` | body | `number` | tidak | PPN %; kosong = menurut status PPN barang, 0 = tanpa PPN. |

**Contoh pemanggilan**

```json
{
  "tool": "do_set_prices",
  "args": {
    "id": "<id>",
    "items": [
      {
        "deliveryOrderItemId": "00000000-0000-0000-0000-000000000000",
        "price": 1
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
  "confirm": "Isi harga 1 baris Surat Jalan <id>"
}
```

**Isi hasil:** { id, items[] {id, itemName, quantity, unit, price, priceDiscount, priceTaxPct, priceSetBy, priceSetAt} }.

**Efek pembukuan/stok:** Tidak ada efek stok. Bila akhir bulan yang masih terbuka sudah diakrual, akrual pendapatan dan PPN Keluaran Surat Jalan ini disesuaikan dengan harga baru; bulan yang terkunci tidak berubah.

**Teks konfirmasi:** Isi harga {items} baris Surat Jalan {id}

**Prasyarat**

- Surat Jalan penjualan yang sudah diposting, baris tanpa Sales Order.

**Error umum**

- 400 DO_PRICE_NOT_ALLOWED: bukan Surat Jalan penjualan, belum diposting, atau baris milik Sales Order (ubah harganya di SO)
- 400 DO_ZERO_PRICE: harga bersih barang stok Rp 0; barang gratis memakai jenis Surat Jalan lain
- 400 DO_PRICE_INVALID: harga negatif, diskon di luar 0 sampai 100, atau baris bukan milik Surat Jalan ini
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status pajak perusahaan atau barang; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

**Tool terkait:** [`do_get`](#do_get), [`do_unbilled`](#do_unbilled), [`period_lock_accruals`](akuntansi.md#period_lock_accruals)

### do_unbilled

**Ringkasan:** Semua Surat Jalan penjualan yang masih punya sisa belum ditagih, dari pengiriman tertua, dengan nilai sisanya (sebelum PPN dan PPN-nya) seperti yang akan diakrual di akhir bulan. problem menyebut yang belum bisa diakrual: DO_PRICE_MISSING = harga belum diisi (do_set_prices, atau harga di Sales Order), DO_VAT_MISSING = status PPN barang belum diisi. Pakai do_pending untuk menyusun Invoice satu Customer.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/delivery-orders/unbilled` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | tidak | Hanya Customer ini. Kosong = semua Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "do_unbilled",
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
  "data": "<{ data[] {id, doNumber, deliveryDay, customer{id,name}, billingStatus (Unbilled|Partial), >"
}
```

**Isi hasil:** { data[] {id, doNumber, deliveryDay, customer{id,name}, billingStatus (Unbilled|Partial), net, vat, problem (DO_PRICE_MISSING|DO_VAT_MISSING|null)}, net, vat }; net dan vat di atas = jumlah semuanya.

**Tool terkait:** [`do_pending`](#do_pending), [`do_set_prices`](#do_set_prices), [`do_close_remainder`](#do_close_remainder), [`period_lock_accruals`](akuntansi.md#period_lock_accruals)

### do_update

**Ringkasan:** Mengedit penuh Surat Jalan dengan biaya asli dipertahankan (nomor DO tetap): baris lama dan baru dipasangkan per item dan gudang. Baris yang tidak berubah tetap memakai mutasi stoknya; qty turun dikembalikan pada nilai satuan asli baris itu; qty naik hanya tambahannya dinilai rata-rata saat ini (ditolak bila sudah ada barang masuk item itu sesudah baris dicatat: tambahkan selisihnya sebagai baris baru); baris dihapus dibalik sebesar nilainya; baris baru dinilai rata-rata saat ini. Untuk mengubah header saja (sopir, no. mobil, penerima, catatan) pakai do_patch. Hanya SJ Submitted yang belum ada barisnya yang ditagih, diretur, atau ditutup sisanya. Jenisnya (noteType) tidak bisa diganti: batalkan lalu buat yang baru. Harga yang tidak dikirim tetap; untuk mengisi harga saja pakai do_set_prices. Customer SJ dari Sales Order atau yang tertaut Surat Jalan Sementara tidak bisa diganti. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `delivery_order` / `edit`, capability `doc.cancel`)
- **Catatan akses:** Risiko direklasifikasi dari write (membalik dan menerapkan ulang mutasi stok).
- **Handler:** `PUT /api/delivery-orders/:id` (src/routes/deliveryOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Surat Jalan. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `partyId` | body | `uuid` | ya | ID Customer/Supplier (Party). |
| `nomorMobil` | body | `string` | tidak |  |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `items` | body | `array<object>` | ya | Seluruh baris baru (menggantikan baris lama). Untuk SJ dari Sales Order kirim salesOrderItemId tiap baris (lihat detail SJ, items[].salesOrderItemId): baris tanpa salesOrderItemId hanya ditautkan bila Sales Order punya tepat satu baris barang itu; delivered qty SO dihitung ulang dari tautan ini. |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].description` | body | `string` | tidak |  |
| `items[].salesOrderItemId` | body | `uuid` | tidak |  |
| `items[].price` | body | `number` | tidak | Harga satuan sebelum PPN, hanya untuk SALES tanpa Sales Order; tidak boleh Rp 0 untuk barang stok (DO_ZERO_PRICE). Dari pengguna, jangan ditebak. Dipakai untuk isian Invoice dan akrual pendapatan akhir bulan. |
| `items[].priceDiscount` | body | `number` | tidak | Diskon % atas price. |
| `items[].priceTaxPct` | body | `number` | tidak | PPN % atas price; kosong = menurut status PPN barang, 0 = tanpa PPN. |
| `allowNegativeStock` | body | `boolean` | tidak | ADMIN ONLY bypass — wajib isi negativeStockReason. Enforced di route handler. |
| `negativeStockReason` | body | `string` | tidak |  |
| `temporaryNoteIds` | body | `array<string>` | tidak | Surat Jalan Sementara yang ditautkan ke DO resmi ini (opsional) |
| `noteType` | body | enum: `SALES`, `SAMPLE`, `DONATION`, `REPLACEMENT`, `CONSIGNMENT_RETURN` | tidak | Jenis yang sudah tersimpan; tidak perlu dikirim. Jenis lain ditolak DO_TYPE_LOCKED. |

**Contoh pemanggilan**

```json
{
  "tool": "do_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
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

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah isi Surat Jalan <id>. Stoknya ikut berubah"
}
```

**Isi hasil:** DeliveryOrder setelah diubah.

**Efek pembukuan/stok:** Stok: hanya selisih qty yang bergerak; mutasi baris yang qty-nya berubah (atau tanggalnya pindah dalam bulan yang sama) dibatalkan dan diganti satu mutasi baru bernilai biaya asli + tambahan pada rata-rata saat ini (nilai persediaan dan rata-rata hanya berubah sebesar selisih itu). Jurnal HPP SJ ini (JV-COGS-<nomor SJ>, atau JV-<nomor SJ> untuk barang tanpa ditagih) ikut disesuaikan dengan nilai barangnya yang baru. Bila barang item itu sudah keluar sesudah SJ ini, qty yang dikembalikan (baris dihapus atau qty turun) dikoreksi nilainya seperti do_cancel (true-up): satu jurnal JV-YYYYMM-NNNN per baris, bertanggal hari perubahan, Persediaan lawan COGS, plus baris Revaluation di SJ ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS. Izin stok minus butuh capability inventory.negative_stock (tanpa itu 403, tidak diantrikan).

**Teks konfirmasi:** Ubah isi Surat Jalan {id}. Stoknya ikut berubah

**Prasyarat**

- Tahun buku tanggal lama dan tanggal baru masih terbuka.
- Tanggal baru di bulan yang sama dengan tanggal lama.
- Pengguna memiliki capability doc.cancel.

**Error umum**

- 400 DO_IN_USE: ada baris yang sudah ditagih, diretur, atau ditutup sisanya; batalkan dulu Invoice, retur, atau penutupannya, atau buat retur (sret_create)
- 400: SJ sudah dibatalkan.
- 403: izin stok minus butuh capability.
- 400 STOCK_INSUFFICIENT: stok gudang sumber tidak cukup untuk tambahan qty dan baris baru, sesudah qty yang dikembalikan perubahan ini (dijumlah per item per gudang; pesan menghitung qty SJ ini di kedua sisi)
- 409 OUTBOUND_INCREASE_AFTER_INBOUND: qty baris dinaikkan padahal sudah ada barang masuk atau koreksi nilai item itu sesudah baris dicatat; biarkan qty baris itu dan tambahkan selisihnya sebagai baris baru (dinilai rata-rata saat ini)
- 409 TRUE_UP_PRE_BASELINE: baris yang dikembalikan dicatat sebelum buku nilai dirilis dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini; koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 FISCAL_YEAR_MISSING: tanggal baru tidak punya tahun buku
- 400 ACCOUNT_MAPPING_MISSING: peran COGS, atau PRODUCTION_CONVERSION saat nilai output melebihi input, belum dipetakan di Akun Sistem
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 DO_MONTH_CHANGE: tanggal SJ tidak boleh pindah bulan; batalkan lalu buat SJ baru di bulan tujuan
- 400 DO_CUSTOMER_LOCKED: Customer SJ dari Sales Order atau yang tertaut Surat Jalan Sementara tidak bisa diganti; batalkan SJ lalu buat yang baru
- 400 DO_SO_LINE_AMBIGUOUS: baris tanpa salesOrderItemId sementara Sales Order punya lebih dari satu baris barang itu; kirim salesOrderItemId baris itu
- 400 DO_SO_LINE_INVALID: salesOrderItemId bukan baris Sales Order SJ ini, barangnya beda, atau SJ tidak berasal dari Sales Order
- 403: tanpa capability doc.cancel
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya; atau Sales Order asal SJ ini memakai satuan lain (pesan menyebut nomor SO): jangan ubah quantity, batalkan SJ (do_cancel), buat Sales Order baru dengan satuan stok, lalu kirim dari sana.
- 400 DO_TYPE_LOCKED: jenis Surat Jalan tidak bisa diganti; batalkan lalu buat yang baru
- 400 DO_RELEASED: barangnya sudah kembali ke stok saat Invoice lamanya dibatalkan; SJ ini hanya bisa dibatalkan
- 400 DO_APPROVED: isi SJ barang tanpa ditagih sudah disetujui; peran tanpa approval.bypass membatalkannya lalu mengajukan yang baru
- 400 DO_ZERO_PRICE: harga barang stok Rp 0; barang gratis memakai jenis SAMPLE, DONATION, atau REPLACEMENT (tanyakan yang mana)
- 400 DO_PRICE_NOT_ALLOWED: harga diisi di jenis selain SALES atau di baris Sales Order
- 400 DO_NEGATIVE_STOCK_SALES_ONLY: stok minus hanya untuk SALES
- 400 ITEM_CONSIGNED: CONSIGNMENT_RETURN hanya untuk barang titipan Customer itu; jenis lain tidak boleh memuat barang titipan

**Tool terkait:** [`do_patch`](#do_patch), [`do_cancel`](#do_cancel), [`do_set_prices`](#do_set_prices)

### doc_pdf_get

**Ringkasan:** Buat TAUTAN UNDUH PDF resmi sebuah dokumen atau laporan (dirender server dengan template yang sama dengan tombol PDF di aplikasi). Dokumen transaksi (docId = ID/UUID): quotation, proforma_invoice, sales_order, sales_return (nota retur penjualan), purchase_order, delivery_order (Surat Jalan), goods_receipt (STT), stock_transfer, stock_opname, production_run, sales_invoice (Invoice Penjualan), purchase_invoice (Invoice Pembelian), payment_request (Pengajuan Pembayaran), payment_request_settlement (Pertanggungjawaban uang muka/perjalanan dinas). Laporan (docId = parameter, bukan ID; butuh izin modul Laporan): report_profit_loss, report_trial_balance, report_cash_flow → docId 'YYYY-MM-DD..YYYY-MM-DD' (mulai..akhir); report_balance_sheet, report_daily → docId 'YYYY-MM-DD' (tanggal); report_aging → docId 'Customer' (umur piutang) atau 'Supplier' (umur hutang), posisi hari ini, atau 'Customer@YYYY-MM-DD' / 'Supplier@YYYY-MM-DD' untuk posisi akhir tanggal itu. Mengembalikan url bertanda tangan (berlaku 5 menit, sekali pakai). Agen mengunduh url itu dengan HTTP GET biasa tanpa header otorisasi. Izin = lihat dokumen/laporan tersebut.

- **Risk:** `read`, dijalankan langsung (POST murni baca)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `view`)
- **Catatan akses:** Mengikuti hak atas dokumennya: izin lihat modul dokumen itu (laporan: modul Laporan). Pengajuan pembayaran juga bagi pengaju, atasannya, dan penyetujunya. Dicek ulang atas nama pengguna saat PDF dirender.
- **Handler:** `POST /api/attachments/pdf-link` (src/routes/attachmentLinks.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `docType` | body | enum: `quotation`, `proforma_invoice`, `sales_order`, `sales_return`, `purchase_order`, `delivery_order`, `goods_receipt`, `stock_transfer`, `stock_opname`, `production_run`, `sales_invoice`, `purchase_invoice`, `payment_request`, `payment_request_settlement`, `report_profit_loss`, `report_balance_sheet`, `report_trial_balance`, `report_cash_flow`, `report_aging`, `report_daily` | ya | Jenis dokumen/laporan: quotation, proforma_invoice, sales_order, sales_return, purchase_order, delivery_order, goods_receipt, stock_transfer, stock_opname, production_run, sales_invoice, purchase_invoice, payment_request, payment_request_settlement, report_profit_loss, report_balance_sheet, report_trial_balance, report_cash_flow, report_aging, report_daily. |
| `docId` | body | `string` | ya | Dokumen transaksi: ID (UUID). Laporan: periode 'YYYY-MM-DD..YYYY-MM-DD' (laba rugi, neraca saldo, arus kas), tanggal 'YYYY-MM-DD' (neraca, laporan harian), atau 'Customer'/'Supplier' (aging hari ini), 'Customer@YYYY-MM-DD'/'Supplier@YYYY-MM-DD' (aging per tanggal). |

**Contoh pemanggilan**

```json
{
  "tool": "doc_pdf_get",
  "args": {
    "docType": "quotation",
    "docId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{url, docType, docId, mimeType:application/pdf, expiresInSeconds, oneTimeUse, warning?}.>"
}
```

**Isi hasil:** {url, docType, docId, mimeType:application/pdf, expiresInSeconds, oneTimeUse, warning?}.

**Tool terkait:** [`att_download_link`](sistem.md#att_download_link), [`att_upload`](sistem.md#att_upload), [`att_list`](sistem.md#att_list)

### inq_convert_payload

**Ringkasan:** Menyiapkan data awal pembuatan penawaran dari pertanyaan Customer. PERHATIAN: walau metode GET, endpoint ini MEMUTASI data — bila pertanyaan Customer berupa prospek tanpa partyId, otomatis dibuat master Customer baru (Party Customer) dan pertanyaan Customer ditautkan ke Customer itu. Dengan createCustomer=false tidak ada yang dibuat atau diubah: partyId bisa null, lalu isi inquiryId di quot_create.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Catatan akses:** Risiko direklasifikasi dari read (GET yang bermutasi).
- **Handler:** `GET /api/inquiries/:id/convert-payload` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pertanyaan Customer. |
| `createCustomer` | query | enum: `true`, `false` | tidak | 'false' = hanya membaca, tanpa membuat Customer. Bawaan: Customer dibuat bila prospek belum terdaftar. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_convert_payload",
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
  "confirm": "Siapkan Penawaran dari pertanyaan Customer <id>. Customer baru dapat dibuat dari calon Customer"
}
```

**Isi hasil:** { inquiryId, inquiryNumber, partyId, partyName, items[] (mode structured), itemsText, notes } untuk diisi ke quot_create.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Efek samping: membuat master Customer baru dan mengisi inquiry.partyId bila prospek belum terdaftar.

**Teks konfirmasi:** Siapkan Penawaran dari pertanyaan Customer {id}. Customer baru dapat dibuat dari calon Customer

**Error umum**

- 400: pertanyaan Customer sudah dikonversi.
- 400: pertanyaan Customer berstatus Hilang/Ditutup tidak bisa dikonversi.

**Tool terkait:** [`quot_create`](#quot_create), [`inq_link`](#inq_link)

### inq_create

**Ringkasan:** Mencatat pertanyaan Customer baru dari calon Customer atau Customer (nomor INQ otomatis, status awal Baru). Barang minat boleh teks bebas (itemsMode=freetext) atau terstruktur (items[]).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `POST /api/inquiries` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `channel` | body | enum: `WhatsApp`, `Telepon`, `Email`, `WalkIn`, `Referral`, `Lainnya` | tidak |  |
| `partyId` | body | `string` | tidak | ID Customer terdaftar bila sudah ada; kosongkan untuk prospek baru. |
| `prospectName` | body | `string` | ya | Nama calon Customer / kontak (wajib walau partyId diisi). |
| `prospectPhone` | body | `string` | tidak |  |
| `prospectEmail` | body | `email` | tidak |  |
| `itemsMode` | body | enum: `freetext`, `structured` | tidak | freetext = isi itemsText; structured = isi items[]. |
| `itemsText` | body | `string` | tidak |  |
| `items` | body | `array<object>` | tidak | Baris dokumen (item). |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | tidak |  |
| `items[].unit` | body | `string` | tidak |  |
| `items[].estimatedPrice` | body | `number` | tidak |  |
| `items[].description` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `followUpDate` | body | `date` | tidak | Tanggal rencana tindak lanjut. |
| `salesOwnerId` | body | `uuid` | tidak | PIC sales (lihat crm_sales_users). Saat membuat, kosong = pembuat, atau tanpa PIC bila dibuat jadwal (AIRA Otomatis); saat mengubah, kosong = tidak berubah. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_create",
  "args": {
    "date": "2026-01-31",
    "prospectName": "<prospectName>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek Pertanyaan Customer yang dibuat (id, inquiryNumber, status Baru, items).>"
}
```

**Isi hasil:** Objek Pertanyaan Customer yang dibuat (id, inquiryNumber, status Baru, items).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya membuat dokumen Pertanyaan Customer (status Baru).

**Teks konfirmasi:** Catat pertanyaan Customer baru[ lewat {channel}][ tanggal {date}]

**Prasyarat**

- Tahun fiskal terbuka pada tanggal pertanyaan Customer.

**Error umum**

- 400: validasi body (tanggal/prospectName wajib).

**Tool terkait:** [`inq_set_status`](#inq_set_status), [`inq_convert_payload`](#inq_convert_payload), [`quot_create`](#quot_create)

### inq_delete

**Ringkasan:** Menghapus permanen sebuah pertanyaan Customer (hard delete) yang belum dikonversi menjadi penawaran. Pertanyaan Customer berstatus Dikonversi tidak dapat dihapus.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `DELETE /api/inquiries/:id` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pertanyaan Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_delete",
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
  "confirm": "Hapus permanen pertanyaan Customer <id>"
}
```

**Isi hasil:** { success: true }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Data pertanyaan Customer dihapus permanen (tidak ada undo).

**Teks konfirmasi:** Hapus permanen pertanyaan Customer {id}

**Error umum**

- 404: pertanyaan Customer tidak ditemukan.
- 400: pertanyaan Customer sudah dikonversi.

### inq_get

**Ringkasan:** Detail satu pertanyaan Customer beserta baris barang, Customer, dan tautan penawaran bila sudah dikonversi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/inquiries/:id` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pertanyaan Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_get",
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
  "data": "<Objek Pertanyaan Customer lengkap (items, party, quotation).>"
}
```

**Isi hasil:** Objek Pertanyaan Customer lengkap (items, party, quotation).

**Error umum**

- 404: pertanyaan Customer tidak ditemukan.

**Tool terkait:** [`inq_list`](#inq_list)

### inq_link

**Ringkasan:** Menautkan pertanyaan Customer ke penawaran yang baru dibuat; status pertanyaan Customer otomatis menjadi Dikonversi dan terkunci.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `POST /api/inquiries/:id/link` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pertanyaan Customer. |
| `quotationId` | body | `uuid` | ya | ID penawaran yang baru dibuat dari pertanyaan Customer ini. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_link",
  "args": {
    "id": "<id>",
    "quotationId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tautkan pertanyaan Customer <id> ke Penawaran 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** Pertanyaan Customer dengan quotation {id, quotationNumber}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Inquiry.status=Dikonversi, convertedAt terisi.

**Teks konfirmasi:** Tautkan pertanyaan Customer {id} ke Penawaran {quotationId}

**Prasyarat**

- Penawaran sudah dibuat (quot_create).

**Error umum**

- 400: quotationId wajib.
- Pertanyaan Customer sudah tertaut ke penawaran lain.
- Penawaran tidak ditemukan.

**Tool terkait:** [`inq_convert_payload`](#inq_convert_payload), [`quot_create`](#quot_create)

### inq_list

**Ringkasan:** Daftar pertanyaan Customer (permintaan harga/prospek masuk) dengan paging. Filter: status, channel, Customer, rentang tanggal, dan pencarian nomor/prospek/Customer.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/inquiries` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman (mulai 1). |
| `limit` | query | `number` | tidak | Baris per halaman (maks 500). |
| `status` | query | enum: `Baru`, `Diproses`, `Dikonversi`, `Hilang`, `Ditutup` | tidak | Status pertanyaan Customer. |
| `channel` | query | enum: `WhatsApp`, `Telepon`, `Email`, `WalkIn`, `Referral`, `Lainnya` | tidak | Saluran masuknya pertanyaan Customer. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor pertanyaan Customer / nama prospek / nama Customer. |
| `sort` | query | `string` | tidak | Kolom urut: date \| inquiryNumber \| prospectName; awalan '-' = menurun (bawaan -date). |

**Contoh pemanggilan**

```json
{
  "tool": "inq_list",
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
  "data": "<{ data: Inquiry[], total, page, limit } — tiap baris memuat nomor INQ, prospek/Customer, c>"
}
```

**Isi hasil:** { data: Inquiry[], total, page, limit } — tiap baris memuat nomor INQ, prospek/Customer, channel, status, tanggal follow-up.

**Tool terkait:** [`inq_get`](#inq_get), [`inq_summary`](#inq_summary), [`inq_stats`](#inq_stats)

### inq_set_status

**Ringkasan:** Mengubah status pertanyaan Customer (Baru, Diproses, Hilang, Ditutup). Status Dikonversi tidak bisa diset di sini (hanya lewat inq_link) dan Hilang wajib alasan minimal 5 karakter.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `PATCH /api/inquiries/:id/status` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pertanyaan Customer. |
| `status` | body | enum: `Baru`, `Diproses`, `Dikonversi`, `Hilang`, `Ditutup` | ya | Filter status dokumen. |
| `lossReason` | body | `string` | tidak | Wajib (min 5 karakter) bila status=Hilang. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_set_status",
  "args": {
    "id": "<id>",
    "status": "Baru"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah status pertanyaan Customer <id> menjadi Baru"
}
```

**Isi hasil:** Pertanyaan Customer dengan status baru.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Ubah status pertanyaan Customer {id}[ menjadi {status}]

**Error umum**

- 400: status Dikonversi harus lewat konversi.
- 400: pertanyaan Customer sudah Dikonversi, status terkunci.
- 400: alasan hilang minimal 5 karakter.

### inq_stats

**Ringkasan:** Statistik pertanyaan Customer per status dan tingkat konversi (%) pada rentang tanggal opsional.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/inquiries/stats` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `from` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `to` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |

**Contoh pemanggilan**

```json
{
  "tool": "inq_stats",
  "args": {
    "from": "2026-01-31",
    "to": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ counts: {Baru,Diproses,Dikonversi,Hilang,Ditutup}, total, conversionRate }.>"
}
```

**Isi hasil:** { counts: {Baru,Diproses,Dikonversi,Hilang,Ditutup}, total, conversionRate }.

**Tool terkait:** [`inq_summary`](#inq_summary)

### inq_summary

**Ringkasan:** Ringkasan KPI pertanyaan Customer (jumlah per status) dengan filter yang sama seperti inq_list.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/inquiries/summary` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Baru`, `Diproses`, `Dikonversi`, `Hilang`, `Ditutup` | tidak | Status pertanyaan Customer. |
| `channel` | query | `string` | tidak | Saluran pertanyaan Customer. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor/prospek/Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "inq_summary",
  "args": {
    "status": "Baru",
    "channel": "<channel>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Hitungan inquiry per status untuk filter yang diberikan.>"
}
```

**Isi hasil:** Hitungan inquiry per status untuk filter yang diberikan.

**Tool terkait:** [`inq_list`](#inq_list), [`inq_stats`](#inq_stats)

### inq_update

**Ringkasan:** Mengubah isi pertanyaan Customer (penuh, bukan parsial): tanggal, kontak, channel, barang minat, catatan, follow-up. Baris items diganti seluruhnya.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `PUT /api/inquiries/:id` (src/routes/inquiries.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pertanyaan Customer. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `channel` | body | enum: `WhatsApp`, `Telepon`, `Email`, `WalkIn`, `Referral`, `Lainnya` | tidak |  |
| `partyId` | body | `string` | tidak | ID Customer/Supplier (Party). |
| `prospectName` | body | `string` | ya | Nama calon Customer (prospek). |
| `prospectPhone` | body | `string` | tidak |  |
| `prospectEmail` | body | `email` | tidak |  |
| `itemsMode` | body | enum: `freetext`, `structured` | tidak |  |
| `itemsText` | body | `string` | tidak |  |
| `items` | body | `array<object>` | tidak | Baris dokumen (item). |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | tidak |  |
| `items[].unit` | body | `string` | tidak |  |
| `items[].estimatedPrice` | body | `number` | tidak |  |
| `items[].description` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `followUpDate` | body | `date` | tidak |  |
| `salesOwnerId` | body | `uuid` | tidak | PIC sales (lihat crm_sales_users). Saat membuat, kosong = pembuat; saat mengubah, tidak dikirim = tidak berubah, dikosongkan = tanpa PIC. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["salesOwnerId"]`): `salesOwnerId`

**Contoh pemanggilan**

```json
{
  "tool": "inq_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "prospectName": "<prospectName>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek Pertanyaan Customer setelah diubah.>"
}
```

**Isi hasil:** Objek Pertanyaan Customer setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata.

**Teks konfirmasi:** Ubah pertanyaan Customer {id}

**Error umum**

- 404: pertanyaan Customer tidak ditemukan.
- 400: validasi body.

**Tool terkait:** [`inq_get`](#inq_get), [`inq_set_status`](#inq_set_status)

### proforma_cancel

**Ringkasan:** Membatalkan proforma invoice. Ditolak bila sudah dikonversi ke Sales Invoice atau masih ada uang muka aktif tertaut yang belum direfund penuh (batalkan uang mukanya dulu dengan cdep_cancel); uang muka yang sudah direfund penuh tidak menghalangi, dan refund-nya tidak bisa dibatalkan lagi sesudah proforma dibatalkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `proforma_invoice` / `edit`, capability `doc.cancel`)
- **Handler:** `PATCH /api/proforma-invoices/:id/cancel` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_cancel",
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
  "confirm": "Batalkan Proforma Invoice <id>"
}
```

**Isi hasil:** Proforma berstatus Cancelled.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Status menjadi Cancelled (tidak bisa diaktifkan lagi).

**Teks konfirmasi:** Batalkan Proforma Invoice {id}

**Error umum**

- 400: sudah dikonversi ke Sales Invoice.
- 400: masih ada uang muka aktif tertaut yang belum direfund penuh.

### proforma_convert_payload

**Ringkasan:** Data prefill untuk membuat Sales Invoice dari proforma (hanya status Sent). Menyertakan Uang Muka yang sudah dibayar; Uang muka TIDAK otomatis diterapkan, pakai cdep_apply setelah Invoice terbit.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `proforma_invoice` / `view`)
- **Handler:** `GET /api/proforma-invoices/:id/convert-payload` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_convert_payload",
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
  "data": "<{ proformaId, proformaNumber, partyId, partyName, customerRefNo, potongan, biayaLain, labe>"
}
```

**Isi hasil:** { proformaId, proformaNumber, partyId, partyName, customerRefNo, potongan, biayaLain, labelPotongan, labelBiaya, terms, notes, depositPaid, depositPaymentNumbers[], items[] } untuk mengisi si_create.

**Error umum**

- 400: hanya proforma Sent yang bisa dikonversi.

**Tool terkait:** [`si_create`](#si_create), [`proforma_link`](#proforma_link)

### proforma_create

**Ringkasan:** Membuat Proforma Invoice (nomor PRO otomatis, status Draft): tagihan awal / permintaan uang muka kepada Customer, bisa tertaut penawaran (quotationId) atau Sales Order (salesOrderId). TIDAK ada efek stok/jurnal/piutang.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `proforma_invoice` / `edit`)
- **Handler:** `POST /api/proforma-invoices` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `validUntil` | body | `string` | ya | Tanggal berlaku-sampai (YYYY-MM-DD); proforma Sent yang lewat tanggal ini tampil sebagai Expired. |
| `partyId` | body | `string` | ya | ID Customer/Supplier (Party). |
| `items` | body | `array<object>` | ya | Baris proforma: itemType product\|service, inventoryItemId/serviceItemId, itemName, quantity, unit, rate, discount, taxPct, pphPct. Dari Sales Order: PPN per baris SO terbawa bila taxPct dikosongkan; pphPct dari tiap baris SO. |
| `items[].itemName` | body | `string` | ya |  |
| `items[].itemType` | body | enum: `product`, `service` | tidak |  |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak | Tidak dipakai di proforma (tanpa stok). |
| `items[].serviceItemId` | body | `uuid` | tidak |  |
| `items[].accountId` | body | `uuid` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. Boleh kosong: diisi satuan stok item. |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak | persen diskon per baris |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris; kosong = menurut sumbernya atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris |
| `items[].description` | body | `string` | tidak |  |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | Tidak dipakai di proforma (tanpa stok). |
| `items[].sourceMovementId` | body | `uuid` | tidak | Tidak dipakai di proforma (tanpa stok). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `potongan` | body | `number` | tidak | Potongan nominal tingkat dokumen. |
| `biayaLain` | body | `number` | tidak | Biaya tambahan (boleh negatif). |
| `labelPotongan` | body | `string` | tidak |  |
| `labelBiaya` | body | `string` | tidak |  |
| `terms` | body | `string` | tidak |  |
| `customerRefNo` | body | `string` | tidak | No. PO / referensi Customer. |
| `quotationId` | body | `uuid` | tidak | Penawaran asal (opsional). Customer harus sama. |
| `salesOrderId` | body | `uuid` | tidak | Sales Order asal (opsional). Customer harus sama. |
| `requestedAmount` | body | `number` | tidak | Jumlah Uang Muka yang ditagih. Kosong = tagih penuh total proforma. Tidak boleh melebihi total. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_create",
  "args": {
    "date": "2026-01-31",
    "validUntil": "<validUntil>",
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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Proforma yang dibuat (id, proformaNumber, status Draft, items, subtotal, grandTotal, reque>"
}
```

**Isi hasil:** Proforma yang dibuat (id, proformaNumber, status Draft, items, subtotal, grandTotal, requestedAmount).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/piutang. Hanya dokumen Proforma Invoice berstatus Draft.

**Teks konfirmasi:** Buat draft Proforma Invoice[ untuk {partyId}][, berlaku sampai {validUntil}]

**Prasyarat**

- Tahun buku terbuka pada tanggal proforma (kunci periode bulanan tidak berlaku).
- Customer terdaftar; sama dengan Customer penawaran atau Sales Order asalnya.

**Error umum**

- 400: format tanggal tidak valid.
- 400: validasi body (minimal satu item).
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400: requestedAmount melebihi total proforma, validUntil sebelum date, penawaran asal Rejected/Cancelled, atau Sales Order asal Cancelled
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status perusahaan atau barangnya, atau tarif umum belum diisi; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

**Tool terkait:** [`proforma_send`](#proforma_send), [`proforma_update`](#proforma_update)

### proforma_delete

**Ringkasan:** Menghapus permanen proforma invoice berstatus Draft. Yang sudah diterbitkan harus memakai proforma_cancel.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `proforma_invoice` / `edit`)
- **Handler:** `DELETE /api/proforma-invoices/:id` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_delete",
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
  "confirm": "Hapus permanen draft Proforma Invoice <id>"
}
```

**Isi hasil:** { success: true }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Draft dihapus permanen.

**Teks konfirmasi:** Hapus permanen draft Proforma Invoice {id}

**Error umum**

- 404: tidak ditemukan.
- 400: hanya Draft yang bisa dihapus.

**Tool terkait:** [`proforma_cancel`](#proforma_cancel)

### proforma_get

**Ringkasan:** Detail proforma invoice: baris, Customer, penawaran/SO asal, uang muka tertaut, status tampilan (Paid/PartiallyPaid/Expired dihitung) dan ringkasan pembayaran (uang muka dihitung neto refund-nya; Uang muka yang sudah dipakai di Invoice tetap terhitung).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `proforma_invoice` / `view`)
- **Handler:** `GET /api/proforma-invoices/:id` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_get",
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
  "data": "<Proforma lengkap (items, customer, quotation, salesOrder, salesInvoice, deposits) + paymen>"
}
```

**Isi hasil:** Proforma lengkap (items, customer, quotation, salesOrder, salesInvoice, deposits) + payment {target, paid, remaining, paidPct} + displayStatus.

**Error umum**

- 400: proforma invoice tidak ditemukan.

### proforma_link

**Ringkasan:** Menautkan Sales Invoice yang baru dibuat ke proforma (proforma menjadi Converted). Dipanggil setelah si_create berhasil.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `proforma_invoice` / `edit`)
- **Handler:** `POST /api/proforma-invoices/:id/link` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |
| `salesInvoiceId` | body | `uuid` | ya | ID Invoice Penjualan hasil konversi. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_link",
  "args": {
    "id": "<id>",
    "salesInvoiceId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tautkan Invoice 00000000-0000-0000-0000-000000000000 ke Proforma Invoice <id>"
}
```

**Isi hasil:** Proforma berstatus Converted dengan salesInvoice {id, invoiceNumber}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok baru (invoice sudah diposting oleh si_create). Hanya mengisi salesInvoiceId/convertedAt dan status Converted pada proforma.

**Teks konfirmasi:** Tautkan Invoice {salesInvoiceId} ke Proforma Invoice {id}

**Prasyarat**

- Proforma berstatus Sent.
- Invoice sudah dibuat (si_create) untuk Customer yang sama dan tidak dibatalkan.

**Error umum**

- 400: hanya proforma Sent yang bisa ditautkan.
- 400: proforma sudah tertaut ke invoice lain, atau invoice sudah tertaut ke proforma lain.
- 400: Customer invoice tidak sama dengan proforma.

### proforma_list

**Ringkasan:** Daftar proforma invoice dengan paging. Filter: status (Draft/Sent/Converted/Cancelled atau turunan Paid/PartiallyPaid/Expired), Customer, pencarian nomor/Customer.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `proforma_invoice` / `view`)
- **Handler:** `GET /api/proforma-invoices` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 500). |
| `status` | query | enum: `Draft`, `Sent`, `Converted`, `Cancelled`, `PartiallyPaid`, `Paid`, `Expired` | tidak | Filter status. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `search` | query | `string` | tidak | Cari nomor proforma / nama Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_list",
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
  "data": "<{ data: proforma[] (proformaNumber, customer, status, displayStatus, payment, validUntil, >"
}
```

**Isi hasil:** { data: proforma[] (proformaNumber, customer, status, displayStatus, payment, validUntil, grandTotal), total, page, limit }.

**Tool terkait:** [`proforma_get`](#proforma_get)

### proforma_send

**Ringkasan:** Menandai proforma invoice terkirim ke Customer (Draft -> Sent). Setelah itu tidak bisa diubah. Aplikasi tidak mengirim apa pun: PDF-nya dikirim sendiri (doc_pdf_get).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `proforma_invoice` / `edit`)
- **Handler:** `PATCH /api/proforma-invoices/:id/send` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_send",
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
  "data": "<Proforma berstatus Sent.>"
}
```

**Isi hasil:** Proforma berstatus Sent.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/piutang. Status Draft -> Sent (sentAt terisi); setelah itu tidak bisa diubah.

**Teks konfirmasi:** Tandai Proforma Invoice {id} sudah terkirim ke Customer

**Error umum**

- 400: hanya Draft yang bisa dikirim.
- 400: validUntil sudah lewat.
- 400: minimal satu item.

### proforma_update

**Ringkasan:** Mengubah proforma invoice berstatus Draft (ganti baris, total, jumlah tagihan, syarat). Total dihitung ulang server.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `proforma_invoice` / `edit`)
- **Handler:** `PUT /api/proforma-invoices/:id` (src/routes/proformaInvoices.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID proforma. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `validUntil` | body | `string` | ya | Berlaku sampai (YYYY-MM-DD). |
| `partyId` | body | `string` | ya | ID Customer/Supplier (Party). |
| `items` | body | `array<object>` | ya | Baris proforma: itemType product\|service, inventoryItemId/serviceItemId, itemName, quantity, unit, rate, discount, taxPct, pphPct. |
| `items[].itemName` | body | `string` | ya |  |
| `items[].itemType` | body | enum: `product`, `service` | tidak |  |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak | Tidak dipakai di proforma (tanpa stok). |
| `items[].serviceItemId` | body | `uuid` | tidak |  |
| `items[].accountId` | body | `uuid` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. Boleh kosong: diisi satuan stok item. |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak | persen diskon per baris |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris; kosong = menurut sumbernya atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris |
| `items[].description` | body | `string` | tidak |  |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | Tidak dipakai di proforma (tanpa stok). |
| `items[].sourceMovementId` | body | `uuid` | tidak | Tidak dipakai di proforma (tanpa stok). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `potongan` | body | `number` | tidak |  |
| `biayaLain` | body | `number` | tidak |  |
| `labelPotongan` | body | `string` | tidak |  |
| `labelBiaya` | body | `string` | tidak |  |
| `terms` | body | `string` | tidak |  |
| `customerRefNo` | body | `string` | tidak | No. PO / referensi Customer. |
| `requestedAmount` | body | `number` | tidak | Jumlah Uang Muka yang ditagih. Kosong = tagih penuh. |

**Contoh pemanggilan**

```json
{
  "tool": "proforma_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "validUntil": "<validUntil>",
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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Proforma setelah diubah (total dihitung ulang).>"
}
```

**Isi hasil:** Proforma setelah diubah (total dihitung ulang).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata.

**Teks konfirmasi:** Ubah Proforma Invoice {id}[ untuk {partyId}]

**Error umum**

- 400: hanya Draft yang dapat diubah.
- 400: proforma invoice tidak ditemukan.
- 400: Customer proforma yang berasal dari penawaran atau Sales Order tidak bisa diganti.
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status perusahaan atau barangnya, atau tarif umum belum diisi; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

**Tool terkait:** [`proforma_get`](#proforma_get)

### quot_accept

**Ringkasan:** Menandai penawaran Sent sebagai Accepted (disetujui Customer). Gagal bila sudah lewat validUntil.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `PATCH /api/quotations/:id/accept` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_accept",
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
  "data": "<Penawaran berstatus Accepted.>"
}
```

**Isi hasil:** Penawaran berstatus Accepted.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Status Sent -> Accepted (acceptedAt terisi); syarat untuk konversi ke invoice.

**Teks konfirmasi:** Tandai Penawaran {id} diterima Customer

**Error umum**

- 400: hanya status Sent yang bisa di-Accept.
- 400: penawaran sudah kedaluwarsa.

**Tool terkait:** [`quot_send`](#quot_send), [`quot_convert_payload`](#quot_convert_payload)

### quot_cancel

**Ringkasan:** Membatalkan penawaran dari status apa pun (kecuali sudah dikonversi ke invoice). Butuh capability doc.cancel (bawaan Admin dan Accountant).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`, capability `doc.cancel`)
- **Handler:** `PATCH /api/quotations/:id/cancel` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_cancel",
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
  "confirm": "Batalkan Penawaran <id>"
}
```

**Isi hasil:** Penawaran berstatus Cancelled.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Status menjadi Cancelled (tidak bisa diaktifkan lagi).

**Teks konfirmasi:** Batalkan Penawaran {id}

**Error umum**

- 400: sudah dikonversi ke Sales Invoice — batalkan invoice dulu.
- 400: sudah dibatalkan.

### quot_convert_payload

**Ringkasan:** Mengambil data awal untuk membuat Invoice Penjualan dari penawaran (Customer, baris, potongan, syarat). Murni baca; hanya penawaran Accepted yang belum dikonversi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/quotations/:id/convert-payload` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_convert_payload",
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
  "data": "<{ quotationId, quotationNumber, partyId, partyName, potongan, biayaLain, terms, notes, ite>"
}
```

**Isi hasil:** { quotationId, quotationNumber, partyId, partyName, potongan, biayaLain, terms, notes, items[] } siap dipakai untuk si_create.

**Error umum**

- 400: hanya penawaran Accepted yang bisa dikonversi.
- 400: penawaran sudah dikonversi.

**Tool terkait:** [`si_create`](#si_create), [`quot_link`](#quot_link)

### quot_create

**Ringkasan:** Membuat penawaran harga (nomor QO otomatis, status Draft, non-binding). Memuat baris barang/jasa, potongan, biaya lain, syarat; total dihitung server. Dari pertanyaan Customer: isi inquiryId; pertanyaan Customer langsung ditautkan dan berstatus Dikonversi, dan prospek yang belum terdaftar dibuat jadi Customer saat penawaran disimpan.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `POST /api/quotations` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `validUntil` | body | `string` | ya | Tanggal berlaku-sampai (YYYY-MM-DD), hari itu masih berlaku; penawaran Sent otomatis Expired sejak hari berikutnya. |
| `partyId` | body | `string` | tidak | ID Customer (Party). Wajib, kecuali inquiryId diisi: kosong = Customer pertanyaan Customer itu, atau Customer baru dari data prospeknya. |
| `inquiryId` | body | `string` | tidak | ID pertanyaan Customer yang dijadikan penawaran. Jangan panggil inq_link lagi sesudahnya. |
| `items` | body | `array<object>` | ya | Baris penawaran: itemType product\|service, inventoryItemId/serviceItemId, itemName, quantity, unit, rate, discount, taxPct, pphPct. |
| `items[].itemName` | body | `string` | ya |  |
| `items[].itemType` | body | enum: `product`, `service` | tidak |  |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak | multi-warehouse: source for SI, destination for PI |
| `items[].serviceItemId` | body | `uuid` | tidak |  |
| `items[].accountId` | body | `uuid` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. Boleh kosong: diisi satuan stok item. |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak | persen diskon per baris |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris; kosong = menurut sumbernya atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris |
| `items[].description` | body | `string` | tidak |  |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | From-DO line: skip stock-out (DO already did); COGS is the value of the DO movement. |
| `items[].sourceMovementId` | body | `uuid` | tidak | the sales line for Phase 6 "loaded margin" reports. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `potongan` | body | `number` | tidak | Potongan nominal tingkat dokumen. |
| `biayaLain` | body | `number` | tidak | Biaya tambahan (boleh negatif). |
| `labelPotongan` | body | `string` | tidak |  |
| `labelBiaya` | body | `string` | tidak |  |
| `terms` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "quot_create",
  "args": {
    "date": "2026-01-31",
    "validUntil": "<validUntil>",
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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Penawaran yang dibuat (id, quotationNumber, status Draft, items, subtotal, grandTotal).>"
}
```

**Isi hasil:** Penawaran yang dibuat (id, quotationNumber, status Draft, items, subtotal, grandTotal).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya dokumen Penawaran berstatus Draft; dengan inquiryId juga tautan pertanyaan Customer dan, bila perlu, master Customer baru.

**Teks konfirmasi:** Buat Penawaran[ untuk {partyId}][, berlaku sampai {validUntil}]

**Prasyarat**

- Tahun fiskal terbuka pada tanggal penawaran.
- Customer terdaftar, atau inquiryId diisi.

**Error umum**

- 400: format tanggal tidak valid.
- 400: validasi body (minimal satu item).
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 INQUIRY_NOT_CONVERTIBLE: pertanyaan Customer sudah dikonversi, Hilang atau Ditutup; muat ulang pertanyaan Customer itu.
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status perusahaan atau barangnya, atau tarif umum belum diisi; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

**Tool terkait:** [`quot_send`](#quot_send), [`quot_update`](#quot_update)

### quot_delete

**Ringkasan:** Menghapus permanen penawaran berstatus Draft (hard delete). Penawaran yang sudah diterbitkan harus memakai quot_cancel.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `DELETE /api/quotations/:id` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_delete",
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
  "confirm": "Hapus permanen draft Penawaran <id>"
}
```

**Isi hasil:** { success: true }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Draft dihapus permanen.

**Teks konfirmasi:** Hapus permanen draft Penawaran {id}

**Error umum**

- 404: tidak ditemukan.
- 400: hanya Draft yang bisa dihapus.

**Tool terkait:** [`quot_cancel`](#quot_cancel)

### quot_get

**Ringkasan:** Detail satu penawaran: baris barang/jasa, Customer, total, status siklus (Draft/Sent/Accepted/...), dan tautan invoice bila sudah dikonversi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/quotations/:id` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_get",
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
  "data": "<Objek Penawaran lengkap.>"
}
```

**Isi hasil:** Objek Penawaran lengkap.

**Error umum**

- 404: penawaran tidak ditemukan.

### quot_link

**Ringkasan:** Menautkan Invoice Penjualan yang baru dibuat ke penawaran Accepted (convertedAt terisi). Customer invoice harus sama dengan penawaran.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `POST /api/quotations/:id/link` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |
| `salesInvoiceId` | body | `uuid` | ya | ID Invoice Penjualan hasil konversi. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_link",
  "args": {
    "id": "<id>",
    "salesInvoiceId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tautkan Penawaran <id> ke Invoice 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** Penawaran dengan salesInvoice {id, invoiceNumber}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok baru (invoice sudah diposting oleh si_create). Hanya mengisi salesInvoiceId/convertedAt pada penawaran.

**Teks konfirmasi:** Tautkan Penawaran {id} ke Invoice {salesInvoiceId}

**Prasyarat**

- Penawaran Accepted.
- Invoice sudah dibuat (si_create).

**Error umum**

- 400: hanya Accepted yang bisa di-link.
- 400: sudah tertaut ke invoice lain.
- 400: customer invoice tidak sama dengan penawaran.

### quot_list

**Ringkasan:** Daftar penawaran (penawaran) dengan paging. Filter: status, Customer, rentang tanggal, pencarian nomor/Customer, urutan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/quotations` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 500). |
| `status` | query | enum: `Draft`, `Sent`, `Accepted`, `Rejected`, `Expired`, `Cancelled` | tidak | Status penawaran. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor penawaran / nama Customer. |
| `sort` | query | `string` | tidak | date \| quotationNumber \| customer \| validUntil \| grandTotal; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_list",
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
  "data": "<{ data: Quotation[], total, page, limit } — nomor QO, Customer, status, validUntil, grandT>"
}
```

**Isi hasil:** { data: Quotation[], total, page, limit } — nomor QO, Customer, status, validUntil, grandTotal.

**Tool terkait:** [`quot_get`](#quot_get), [`quot_summary`](#quot_summary), [`quot_stats`](#quot_stats)

### quot_reject

**Ringkasan:** Menandai penawaran Sent sebagai Rejected (ditolak Customer) dengan alasan wajib.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `PATCH /api/quotations/:id/reject` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |
| `reason` | body | `string` | ya | Alasan penolakan oleh Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_reject",
  "args": {
    "id": "<id>",
    "reason": "<reason>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Penawaran berstatus Rejected.>"
}
```

**Isi hasil:** Penawaran berstatus Rejected.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Status Sent -> Rejected, rejectReason tersimpan.

**Teks konfirmasi:** Tandai Penawaran {id} ditolak Customer

**Error umum**

- 400: hanya status Sent yang bisa di-Reject.

### quot_send

**Ringkasan:** Menandai penawaran Draft sebagai Sent (terkirim ke Customer). Harus memuat minimal satu item dan validUntil belum lewat. Aplikasi tidak mengirim apa pun: PDF-nya dikirim sendiri (doc_pdf_get).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `PATCH /api/quotations/:id/send` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_send",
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
  "data": "<Penawaran berstatus Sent.>"
}
```

**Isi hasil:** Penawaran berstatus Sent.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Status Draft -> Sent (sentAt terisi); setelah itu tidak bisa diubah.

**Teks konfirmasi:** Tandai Penawaran {id} sudah terkirim ke Customer

**Error umum**

- 400: hanya Draft yang bisa dikirim.
- 400: validUntil sudah lewat (hari terakhirnya sendiri masih boleh).
- 400: minimal satu item.

### quot_stats

**Ringkasan:** Statistik penawaran: jumlah dan nilai (grand total) per status pada rentang tanggal opsional.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/quotations/stats` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `from` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `to` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |

**Contoh pemanggilan**

```json
{
  "tool": "quot_stats",
  "args": {
    "from": "2026-01-31",
    "to": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ counts: per status, values: per status, ... }.>"
}
```

**Isi hasil:** { counts: per status, values: per status, ... }.

**Tool terkait:** [`quot_summary`](#quot_summary)

### quot_summary

**Ringkasan:** Ringkasan KPI penawaran (jumlah/nilai per status, yang akan kedaluwarsa) untuk filter yang sama dengan quot_list.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `quotation` / `view`)
- **Handler:** `GET /api/quotations/summary` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Sent`, `Accepted`, `Rejected`, `Expired`, `Cancelled` | tidak | Status penawaran. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor/Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "quot_summary",
  "args": {
    "status": "Draft",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Total jumlah dan nilai per status serta penawaran Sent yang segera berakhir.>"
}
```

**Isi hasil:** Total jumlah dan nilai per status serta penawaran Sent yang segera berakhir.

**Tool terkait:** [`quot_list`](#quot_list), [`quot_stats`](#quot_stats)

### quot_update

**Ringkasan:** Mengubah penawaran (penuh; baris items diganti seluruhnya). Hanya penawaran berstatus Draft yang boleh diubah.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant (modul `quotation` / `edit`)
- **Handler:** `PUT /api/quotations/:id` (src/routes/quotations.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID penawaran. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `validUntil` | body | `string` | ya | Berlaku sampai (YYYY-MM-DD). |
| `partyId` | body | `string` | ya | ID Customer/Supplier (Party). |
| `items` | body | `array<object>` | ya | Baris dokumen (item). |
| `items[].itemName` | body | `string` | ya |  |
| `items[].itemType` | body | enum: `product`, `service` | tidak |  |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak | multi-warehouse: source for SI, destination for PI |
| `items[].serviceItemId` | body | `uuid` | tidak |  |
| `items[].accountId` | body | `uuid` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. Boleh kosong: diisi satuan stok item. |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak | persen diskon per baris |
| `items[].taxPct` | body | `number` | tidak | PPN % per baris; kosong = menurut sumbernya atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris |
| `items[].description` | body | `string` | tidak |  |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | From-DO line: skip stock-out (DO already did); COGS is the value of the DO movement. |
| `items[].sourceMovementId` | body | `uuid` | tidak | the sales line for Phase 6 "loaded margin" reports. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `potongan` | body | `number` | tidak |  |
| `biayaLain` | body | `number` | tidak |  |
| `labelPotongan` | body | `string` | tidak |  |
| `labelBiaya` | body | `string` | tidak |  |
| `terms` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "quot_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "validUntil": "<validUntil>",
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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Penawaran setelah diubah (total dihitung ulang).>"
}
```

**Isi hasil:** Penawaran setelah diubah (total dihitung ulang).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata.

**Teks konfirmasi:** Ubah Penawaran {id}[ untuk {partyId}]

**Error umum**

- 400: hanya Draft yang dapat diubah.
- 404: tidak ditemukan.
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status perusahaan atau barangnya, atau tarif umum belum diisi; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

**Tool terkait:** [`quot_get`](#quot_get)

### si_cancel

**Ringkasan:** Membatalkan Invoice Penjualan: jurnal penjualannya dibalik dan Surat Jalannya terbuka untuk ditagih lagi. HPP tetap di Surat Jalan; stok tidak bergerak, kecuali Invoice penjualan langsung lama yang mengeluarkan stoknya sendiri, kecuali Surat Jalan yang dibuat dari invoice itu (/from-invoice) yang ikut dibatalkan. Ditolak bila masih punya retur aktif (batalkan returnya dulu), sudah lunas (kecuali Rp 0), punya alokasi pembayaran, alokasi uang muka aktif, atau penyesuaian piutang (tutup sisa) aktif.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/sales/invoices/:id/cancel` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal invoice. |

**Contoh pemanggilan**

```json
{
  "tool": "si_cancel",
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
  "confirm": "Batalkan Invoice Penjualan <id>. Jurnalnya dibalik dan Surat Jalannya bisa ditagih lagi"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Membalik jurnal invoice (piutang/pendapatan/PPN/PPh). HPP Surat Jalan tetap. Invoice lama yang memegang HPP-nya sendiri (JV-COGS-<nomor Invoice>): jurnal itu dibatalkan dan tiap Surat Jalan langsung mendapat jurnal HPP sendiri. Invoice penjualan langsung lama: stok keluarnya dibalik (stok & mutasi dikembalikan beserta nilainya; Bila barang item itu sudah keluar sesudah invoice ini, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay mutasi stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN per mutasi yang dibalik, bertanggal hari pembatalan, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation di dokumen ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama); outstanding=0, status Cancelled. Antrian COGS backfill terkait dibalik.

**Teks konfirmasi:** Batalkan Invoice Penjualan {id}. Jurnalnya dibalik dan Surat Jalannya bisa ditagih lagi

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: invoice sudah lunas.
- 400: ada pembayaran teralokasi — batalkan pembayaran dulu.
- 400: ada alokasi uang muka aktif — batalkan alokasi dulu.
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 INVOICE_HAS_AR_ADJUSTMENT: Invoice punya penyesuaian piutang (tutup sisa, ARJ) aktif. Batalkan penyesuaiannya dulu (si_close_remainder_cancel), lalu ulangi si_cancel
- 400 INVOICE_HAS_ACTIVE_RETURNS: Invoice masih punya retur yang belum dibatalkan (termasuk Invoice yang diretur penuh, yang berstatus Paid). Batalkan returnya dulu (sret_cancel), lalu ulangi si_cancel
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan dokumen ini lebih dulu; tidak ada yang dibalik dua kali. Muat ulang lalu periksa statusnya.
- 400: alasan pembatalan maksimal 500 karakter
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 409 REVERSAL_NEEDS_TRUE_UP: penyelesaian HPP menyusul lama (antrean COGS backfill) invoice ini tidak bisa dibalik karena barang item itu sudah keluar sesudahnya; nilai persediaan perlu dikoreksi akuntan (koreksi otomatis belum tersedia)
- 409 TRUE_UP_PRE_BASELINE: mutasi stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai

### si_close_remainder

**Ringkasan:** Menutup sisa kecil Invoice Penjualan yang tidak akan dibayar Customer (selisih transfer, pembulatan) dengan dokumen Penyesuaian Piutang ARJ-YYYYMM-NNNN. Jumlahnya selalu seluruh sisa tagihan (outstanding) saat diproses, paling banyak batas tutup sisa perusahaan (bawaan Rp 10.000, closeRemainderLimit di si_get). Invoice menjadi Paid. Selama penyesuaian aktif, Invoice tidak bisa dibatalkan atau diretur. Peran tanpa approval.bypass hanya mengajukan: 202 pendingApproval (SalesInvoiceCloseRemainder), dieksekusi saat disetujui sebesar sisa tagihan yang dilihat saat pengajuan.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`)
- **Handler:** `POST /api/sales/invoices/:id/close-remainder` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice penjualan. |
| `date` | body | `date` | tidak | Tanggal penyesuaian YYYY-MM-DD; bawaan hari ini. Tidak boleh sebelum tanggal Invoice, sebelum pelunasan terakhirnya, atau sesudah hari ini. |
| `amount` | body | `number` | tidak | Sisa tagihan yang dilihat pengguna; bila dikirim harus sama dengan outstanding saat diproses (bila tidak, ditolak AR_ADJUSTMENT_AMOUNT_CHANGED). |
| `reason` | body | `string` | tidak | Alasan opsional (maks. 500 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "si_close_remainder",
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
  "confirm": "Tutup sisa tagihan Invoice Penjualan <id>. Sisanya dicatat ke akun Pembulatan"
}
```

**Isi hasil:** 201: { adjustment {id, adjustmentNumber, amount, date, status}, journalEntryNumber, invoice {id, invoiceNumber, outstanding: '0.00', status: 'Paid'} }. 202 (peran tanpa approval.bypass): { pendingApproval: true, request, message }.

**Efek pembukuan/stok:** Jurnal JV-ARJ-YYYYMM-NNNN (SYSTEM_DOC) sebesar seluruh sisa tagihan: DR akun terpetakan ROUNDING_ACCOUNT (Pembulatan) / CR Piutang (peran AR, dengan Customer). sisa tagihan Invoice menjadi 0 dan status Paid; saldo piutang Customer dihitung ulang.

**Teks konfirmasi:** Tutup sisa tagihan Invoice Penjualan {id}. Sisanya dicatat ke akun Pembulatan

**Prasyarat**

- Sisa tagihan > 0 dan <= batas tutup sisa.
- Peran ROUNDING_ACCOUNT terpetakan ke akun rinci yang bukan akun Selisih Persediaan.

**Error umum**

- 400 AR_ADJUSTMENT_NOTHING_OPEN: Invoice Draft/Cancelled atau tidak punya sisa tagihan
- 400 AR_ADJUSTMENT_ABOVE_LIMIT: sisa tagihan melebihi batas tutup sisa perusahaan (Pengaturan Perusahaan); tagih atau terima pembayarannya dengan pay_record
- 400 AR_ADJUSTMENT_AMOUNT_CHANGED: amount tidak sama dengan sisa tagihan saat ini (ada pembayaran lain); baca ulang si_get
- 400 AR_ADJUSTMENT_DATE_RANGE: tanggal sebelum tanggal Invoice, sebelum pelunasan terakhir Invoice (pembayaran, retur, aplikasi uang muka), atau sesudah hari ini
- 400 AR_ADJUSTMENT_ROUNDING_SHARED: akun Pembulatan sama dengan akun Selisih Persediaan; minta akuntan memetakan akun Pembulatan tersendiri
- 400 ACCOUNT_MAPPING_MISSING: peran ROUNDING_ACCOUNT atau AR belum dipetakan di Akun Sistem
- 400 PERIOD_CLOSED / PERIOD_LOCKED: tanggal penyesuaian di tahun buku tertutup atau periode terkunci
- 409: sudah ada pengajuan tutup sisa yang menunggu persetujuan untuk Invoice ini (appr_pending)

**Tool terkait:** [`si_get`](#si_get), [`si_close_remainder_cancel`](#si_close_remainder_cancel), [`pay_record`](kas-bank.md#pay_record), [`si_cancel`](#si_cancel)

### si_close_remainder_cancel

**Ringkasan:** Membatalkan Penyesuaian Piutang (tutup sisa) sebuah Invoice Penjualan: jurnalnya dibatalkan dan sisa tagihan Invoice naik lagi sebesar jumlahnya. Dipakai sebelum membatalkan atau meretur Invoice itu.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/sales/invoices/:id/close-remainder/:adjustmentId/cancel` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice penjualan. |
| `adjustmentId` | path | `string` | ya | ID penyesuaian piutang (arAdjustments[].id di si_get). |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan di penyesuaian dan jurnalnya. |

**Contoh pemanggilan**

```json
{
  "tool": "si_close_remainder_cancel",
  "args": {
    "id": "<id>",
    "adjustmentId": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan penutupan sisa tagihan Invoice Penjualan <id>. Sisa tagihannya terbuka lagi"
}
```

**Isi hasil:** { id, status: 'Cancelled', invoice {id, outstanding, status} }.

**Efek pembukuan/stok:** Jurnal JV-ARJ penyesuaian dibatalkan (status Cancelled, baris buku besar dibatalkan, saldo akun Pembulatan dan Piutang dibalik). sisa tagihan Invoice naik sebesar jumlah penyesuaian dan statusnya diturunkan dari outstanding (PartiallyPaid/Submitted).

**Teks konfirmasi:** Batalkan penutupan sisa tagihan Invoice Penjualan {id}. Sisa tagihannya terbuka lagi

**Prasyarat**

- Tahun buku jurnal penyesuaian masih terbuka.

**Error umum**

- 400 AR_ADJUSTMENT_NOT_FOUND: penyesuaian tidak ada atau milik Invoice lain
- 400 STALE_STATUS: penyesuaian sudah dibatalkan (klik ganda/retry); tidak ada yang dibalik dua kali
- 400 PERIOD_CLOSED / PERIOD_LOCKED: tanggal jurnal penyesuaian di tahun buku tertutup atau periode terkunci
- 400: alasan pembatalan maksimal 500 karakter

**Tool terkait:** [`si_close_remainder`](#si_close_remainder), [`si_get`](#si_get), [`si_cancel`](#si_cancel), [`sret_create`](#sret_create)

### si_create

**Ringkasan:** Membuat dan LANGSUNG memposting Invoice Penjualan (nomor SI otomatis) dari Surat Jalan: jurnal piutang/pendapatan/PPN/PPh. HPP sudah dijurnal Surat Jalannya. Baris barang wajib dari Surat Jalan penjualan; satu Surat Jalan boleh ditagih sebagian dan lewat beberapa Invoice, paling banyak sisa tiap baris (openQty di do_pending). Tidak ada status draft.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`)
- **Catatan akses:** Risiko direklasifikasi dari write: endpoint ini langsung memposting buku besar.
- **Handler:** `POST /api/sales/invoices` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `partyId` | body | `string` | ya | ID Customer/Supplier (Party). |
| `items` | body | `array<object>` | ya | Baris invoice: itemType product\|service, inventoryItemId, serviceItemId, accountId (pendapatan kustom, aturan sales_line; akun tak dikenal ditolak, tidak diganti 4.1), warehouseId, quantity, unit, rate, discount %, taxPct (PPN %, kosong = menurut sumber atau barang), pphPct, deliveryOrderItemId (baris Surat Jalan; boleh sebagian dari sisanya), sourceMovementId (batch). Dari SJ ber-SO: pphPct = salesOrderItem.pphPct di do_pending. |
| `items[].itemName` | body | `string` | ya |  |
| `items[].itemType` | body | enum: `product`, `service` | tidak |  |
| `items[].inventoryItemId` | body | `uuid` | tidak |  |
| `items[].warehouseId` | body | `uuid` | tidak | multi-warehouse: source for SI, destination for PI |
| `items[].serviceItemId` | body | `uuid` | tidak |  |
| `items[].accountId` | body | `uuid` | tidak | Akun pendapatan baris (aturan sales_line: akun REVENUE detail aktif, bukan akun kontrol atau pajak; daftar: GET /api/coa/flat?rule=sales_line). Kosong: akun item jasa, lalu 4.2 Pendapatan Jasa (jasa) atau 4.1 Penjualan. |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak |  |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak | persen diskon per baris |
| `items[].taxPct` | body | `number` | tidak | PPN % baris; kosong = tarif sumbernya (SO atau Surat Jalan) atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris |
| `items[].description` | body | `string` | tidak |  |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | Baris Surat Jalan yang ditagih (do_pending items[].id); qty paling banyak openQty. |
| `items[].sourceMovementId` | body | `uuid` | tidak | the sales line for Phase 6 "loaded margin" reports. |
| `dueDate` | body | `date` | tidak | Tanggal jatuh tempo (YYYY-MM-DD); sebelum tanggal Invoice ditolak DATE_ORDER_INVALID. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `customerRefNo` | body | `string` | tidak | No. PO / Penawaran Customer |
| `consignmentReturnId` | body | `uuid` | tidak | Invoice jasa maklon: ID Surat Jalan Pengembalian Titipan Customer ini yang jasanya ditagih. |
| `taxPct` | body | `number` | tidak | PPN % untuk semua baris tanpa tarif sendiri; biasanya dikosongkan. |
| `potongan` | body | `number` | tidak | Potongan nominal dokumen. Dari SJ ber-SO: billingShare.potongan di do_pending. Beberapa SJ dari satu SO dalam satu invoice: jumlah bagiannya; bila SO habis ditagih, sisanya (salesOrder.potongan - billedPotongan). |
| `biayaLain` | body | `number` | tidak | Biaya tambahan (boleh negatif = potongan). Dari SJ ber-SO: billingShare.biayaLain di do_pending, dengan aturan yang sama seperti potongan. |
| `labelPotongan` | body | `string` | tidak |  |
| `labelBiaya` | body | `string` | tidak |  |
| `terms` | body | `string` | tidak |  |
| `allowNegativeStock` | body | `boolean` | tidak | Izinkan stok minus (butuh capability inventory.negative_stock). |

**Contoh pemanggilan**

```json
{
  "tool": "si_create",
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
  "confirm": "Terbitkan Invoice Penjualan untuk <id> tanggal 31 Jan 2026. Jurnalnya langsung diposting"
}
```

**Isi hasil:** SalesInvoice yang dibuat (invoiceNumber, status, items, customer, grandTotal).

**Efek pembukuan/stok:** Buku besar: DR 1.2.1 Piutang Usaha (grand total) [+ DR 1.5.4 PPh dibayar dimuka bila pphPct>0; akun 1.5.4 hilang = 400, tidak dilewati] / CR akun pendapatan per baris (4.1 Penjualan, 4.2 Pendapatan Jasa, atau akun item jasa/kustom; setiap akun baris, termasuk akun item jasa, dicek aturan sales_line saat invoice dibuat) + CR PPN Keluaran. Tidak ada jurnal HPP dan tidak ada stok keluar di Invoice: keduanya sudah dicatat Surat Jalan; unitCostLoaded baris = HPP Surat Jalan / qty. Pengecualian: Surat Jalan lama yang HPP-nya belum dijurnal mendapat JV-COGS-<nomor SJ> saat itu, bertanggal hari kirimnya (atau hari terbuka pertama tahun itu). Status Submitted (Paid bila grand total 0). Surat Jalan yang habis ditagih ditandai Billed, yang bersisa Partial; akrual pendapatannya di bulan yang masih terbuka disesuaikan.

**Teks konfirmasi:** Terbitkan Invoice Penjualan untuk {partyId}[ tanggal {date}]. Jurnalnya langsung diposting

**Prasyarat**

- Tahun fiskal terbuka.
- Customer aktif.
- Baris Surat Jalan memakai barang, gudang, dan satuan yang sama dengan Surat Jalannya, dan qty paling banyak openQty. Barang Surat Jalan tidak ditagih Rp 0.
- Surat Jalan milik Customer invoice dan bertanggal <= tanggal invoice.

**Error umum**

- 400: Customer tidak ditemukan/tidak aktif.
- 400 ACCOUNT_NOT_FOUND / ACCOUNT_GROUP / ACCOUNT_INACTIVE / ACCOUNT_ROOT_TYPE / ACCOUNT_CONTROL: akun pendapatan baris (accountId, akun item jasa, atau akun Penjualan/Pendapatan Jasa di Akun Sistem) tidak lolos aturan sales_line: harus akun REVENUE detail aktif, bukan akun kontrol atau pajak. Pesan menyebut nomor baris; pilih akun dari GET /api/coa/flat?rule=sales_line atau perbaiki akun item jasa
- 400 SALES_LINE_SERVICE_NOT_FOUND: serviceItemId baris tidak ditemukan, atau layanan sudah dihapus/nonaktif (juga dari payload konversi Proforma/Penawaran); aktifkan lagi layanan atau ganti baris
- 400: Surat Jalan sudah dibatalkan, atau barisnya sudah diganti lewat perubahan SJ (dicek saat SJ dikunci)
- 400 DELIVERY_BILLING_OVER_REST: qty melebihi sisa baris Surat Jalan yang belum ditagih (openQty)
- 400 DELIVERY_BILLING_LINE_MISMATCH: barang, gudang, atau satuan baris berbeda dari Surat Jalan, atau satu baris SJ dimuat dua kali
- 400 DELIVERY_BILLING_CUSTOMER_MISMATCH: Surat Jalan milik Customer lain
- 400 DELIVERY_BILLING_DATE_BEFORE_NOTE: tanggal invoice sebelum tanggal Surat Jalan
- 400 DELIVERY_BILLING_NO_MOVEMENT: baris persediaan Surat Jalan tanpa mutasi stok keluar aktif dari Surat Jalan itu (HPP tidak diketahui); hubungi akuntan
- 409 STOCK_BUSY: surat jalan yang ditagih sedang dikunci transaksi lain (batal/ubah SJ atau invoice lain) dan terjadi deadlock; coba lagi sebentar lagi
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 ACCOUNT_MAPPING_MISSING: peran COGS belum dipetakan (hanya untuk Surat Jalan lama yang HPP-nya belum dijurnal), atau akun 1.5.4 hilang bila pphPct>0
- 400 PARTY_TYPE_MISMATCH: mitra bertipe Supplier tidak punya sisi Piutang; Invoice penjualan hanya untuk Customer atau Both
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400 DELIVERY_BILLING_NOT_BILLABLE: Surat Jalan sampel, sumbangan, pengganti, atau pengembalian titipan tidak ditagih
- 400 DELIVERY_BILLING_OLD_REST: sisa Surat Jalan yang ditagih sebagian sebelum pembaruan; Super Admin menjalankan Jurnal Peralihan dulu
- 400 DO_COST_PENDING: Surat Jalan lama yang HPP-nya belum dijurnal dan tahunnya sudah tertutup atau terkunci; Super Admin menjalankan Jurnal Peralihan dulu
- 400 DO_ZERO_PRICE: barang Surat Jalan ditagih Rp 0; barang gratis memakai jenis Surat Jalan sendiri
- 400 VAT_NOT_PKP: perusahaan bukan PKP di tanggal itu; kosongkan taxPct
- 400 VAT_ITEM_NOT_TAXABLE: barang atau jasanya tidak kena PPN; kosongkan taxPct
- 400 VAT_DEFAULT_NOT_SET: tarif PPN bawaan belum diisi; orang mengisinya di Pengaturan > Perusahaan

**Tool terkait:** [`do_pending`](#do_pending), [`quot_convert_payload`](#quot_convert_payload), [`pay_record`](kas-bank.md#pay_record), [`do_unbilled`](#do_unbilled), [`do_close_remainder`](#do_close_remainder)

### si_get

**Ringkasan:** Detail satu Invoice Penjualan: baris (item, HPP rata-rata, batch sumber, DO asal), Customer, alokasi pembayaran (dengan split), aplikasi uang muka (termasuk yang dibatalkan), retur, dan penyesuaian piutang (tutup sisa) beserta batas tutup sisa. Uang yang diterima dihitung dari alokasi pembayaran dan uang muka, bukan dari grandTotal - outstanding: retur, tutup sisa, dan pembatalan juga menurunkan outstanding.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `sales_invoice` / `view`)
- **Handler:** `GET /api/sales/invoices/:id` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice. |

**Contoh pemanggilan**

```json
{
  "tool": "si_get",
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
  "data": "<SalesInvoice lengkap + taxSummary {subtotal (sebelum pajak), ppn, pph} + paymentAllocation>"
}
```

**Isi hasil:** SalesInvoice lengkap + taxSummary {subtotal (sebelum pajak), ppn, pph} + paymentAllocations + depositApplications + arAdjustments[] {id, adjustmentNumber, date, amount, status, reason, account} + salesReturns[] {id, returnNumber, date, status, arReducedAmount (mengurangi piutang Invoice ini), creditCreatedAmount (menjadi saldo Customer)} + closeRemainderLimit.

**Error umum**

- 404: invoice tidak ditemukan.

**Tool terkait:** [`si_close_remainder`](#si_close_remainder)

### si_list

**Ringkasan:** Daftar Invoice Penjualan dengan paging. Filter: status, Customer, rentang tanggal, pencarian nomor/Customer, urutan (termasuk outstanding).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `sales_invoice` / `view`)
- **Handler:** `GET /api/sales/invoices` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 500). |
| `status` | query | enum: `Draft`, `Submitted`, `Paid`, `PartiallyPaid`, `Overdue`, `Cancelled` | tidak | Status invoice. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor invoice / nama Customer. |
| `sort` | query | `string` | tidak | date \| dueDate \| invoiceNumber \| customer \| grandTotal \| outstanding; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "si_list",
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
  "data": "<{ data: SalesInvoice[], total, page, limit } — invoiceNumber, Customer, tanggal, dueDate, >"
}
```

**Isi hasil:** { data: SalesInvoice[], total, page, limit } — invoiceNumber, Customer, tanggal, dueDate, grandTotal, outstanding, returnedAmount dan adjustedAmount (bagian yang selesai lewat retur atau tutup sisa, bukan dibayar), status.

**Tool terkait:** [`si_get`](#si_get), [`si_summary`](#si_summary)

### si_summary

**Ringkasan:** Ringkasan KPI Invoice Penjualan: jumlah, grand total, dan outstanding per status plus total jatuh tempo, untuk filter yang sama dengan si_list.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `sales_invoice` / `view`)
- **Handler:** `GET /api/sales/invoices/summary` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Submitted`, `Paid`, `PartiallyPaid`, `Overdue`, `Cancelled` | tidak | Status invoice. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor/Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "si_summary",
  "args": {
    "status": "Draft",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Total per status {count, grandTotal, outstanding} dan blok overdue.>"
}
```

**Isi hasil:** Total per status {count, grandTotal, outstanding} dan blok overdue.

**Tool terkait:** [`si_list`](#si_list)

### si_update

**Ringkasan:** Mengubah field non-finansial invoice: catatan, jatuh tempo, dan syarat. Nilai, baris, dan jurnal TIDAK berubah. Ditolak bila invoice Cancelled.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`)
- **Handler:** `PUT /api/sales/invoices/:id` (src/routes/sales.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID invoice. |
| `notes` | body | `string` | tidak | Catatan. |
| `dueDate` | body | `date` | tidak | Tanggal jatuh tempo (YYYY-MM-DD); sebelum tanggal Invoice ditolak DATE_ORDER_INVALID. |
| `terms` | body | `string` | tidak | Syarat pembayaran. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["notes"]`): `notes`, `dueDate`, `terms`

**Contoh pemanggilan**

```json
{
  "tool": "si_update",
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
  "confirm": "Ubah catatan, jatuh tempo, atau syarat Invoice Penjualan <id>"
}
```

**Isi hasil:** SalesInvoice setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata.

**Teks konfirmasi:** Ubah catatan, jatuh tempo, atau syarat Invoice Penjualan {id}

**Error umum**

- 404: invoice tidak ditemukan.
- 400: invoice sudah dibatalkan.
- 400 SALES_DOC_TOTAL_NEGATIVE: invoice lama bertotal negatif yang belum dibatalkan tidak bisa diubah; batalkan invoice itu

### so_cancel

**Ringkasan:** Membatalkan Sales Order. Ditolak bila masih ada Surat Jalan aktif; batalkan SJ terlebih dahulu. Tidak butuh capability doc.cancel (hanya izin ubah modul).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_order` / `edit`)
- **Handler:** `POST /api/sales-orders/:id/cancel` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Sales Order. |

**Contoh pemanggilan**

```json
{
  "tool": "so_cancel",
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
  "confirm": "Batalkan Sales Order <id>"
}
```

**Isi hasil:** SalesOrder berstatus Cancelled.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok langsung. Status SO menjadi Cancelled.

**Teks konfirmasi:** Batalkan Sales Order {id}

**Error umum**

- 400: SO punya Surat Jalan aktif — batalkan SJ dulu.
- 400: SO sudah dibatalkan.

**Tool terkait:** [`do_cancel`](#do_cancel)

### so_create

**Ringkasan:** Membuat Sales Order (komitmen jual; nomor PSN otomatis, status Draft). Tidak memotong stok dan tidak memposting jurnal. Dapat merujuk penawaran (quotationId).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_order` / `edit`)
- **Handler:** `POST /api/sales-orders` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `expectedDelivery` | body | `string` | tidak | Tanggal rencana kirim; sebelum tanggal Sales Order ditolak. |
| `partyId` | body | `string` | ya | ID Customer/Supplier (Party). |
| `customerRefNo` | body | `string` | tidak | No. PO / referensi Customer. |
| `quotationId` | body | `string` | tidak | ID penawaran asal (opsional). |
| `items` | body | `array<object>` | ya | Baris SO: inventoryItemId, itemName, quantity, unit, rate, discount, pphPct (amount dihitung server). |
| `items[].inventoryItemId` | body | `string` | tidak |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak |  |
| `items[].taxPct` | body | `number` | tidak | PPN % baris; kosong = tarif penawaran asalnya atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris, mengurangi total. Dari penawaran: bawa items[].pphPct penawaran; bila tidak dikirim, server memakai PPh baris penawaran (quotationId) dengan barang atau nama yang sama. |
| `items[].amount` | body | `number` | tidak | Diabaikan: server menghitung qty x harga x (1 - diskon%). |
| `items[].description` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `potongan` | body | `number` | tidak | Potongan nominal dokumen. Dari penawaran: bawa potongan penawaran. |
| `biayaLain` | body | `number` | tidak | Biaya tambahan nominal dokumen. Dari penawaran: bawa biayaLain penawaran. |
| `taxPct` | body | `number` | tidak | PPN % untuk baris yang tidak punya tarif sendiri. Kosong = tarif penawaran atau barangnya per baris; 0 = tanpa PPN. |

**Contoh pemanggilan**

```json
{
  "tool": "so_create",
  "args": {
    "date": "2026-01-31",
    "partyId": "<id>",
    "items": [
      {
        "itemName": "<itemName>",
        "quantity": 1,
        "unit": "<unit>",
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
  "data": "<SalesOrder yang dibuat (id, soNumber, status Draft, items, subtotal, grandTotal).>"
}
```

**Isi hasil:** SalesOrder yang dibuat (id, soNumber, status Draft, items, subtotal, grandTotal).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Hanya dokumen SO Draft.

**Teks konfirmasi:** Buat Sales Order untuk {partyId}[ tanggal {date}]

**Prasyarat**

- Tahun fiskal terbuka pada tanggal SO.

**Error umum**

- 400: validasi body.
- 400: tidak ada tahun fiskal aktif.
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 SALES_ORDER_PPH_UNCLEAR: pphPct tidak dikirim dan tidak jelas PPh mana yang dipertahankan (barang yang sama punya tarif berbeda, atau baris ber-PPh diganti baris lain). Kirim pphPct tiap baris, 0 bila tanpa PPh.
- 400 SO_ZERO_PRICE: harga barang stok Rp 0; barang gratis dikirim lewat Surat Jalan jenis sampel, sumbangan, atau pengganti (do_create noteType)
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status perusahaan atau barangnya, atau tarif umum belum diisi; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

**Tool terkait:** [`so_submit`](#so_submit), [`so_update`](#so_update)

### so_generate_do

**Ringkasan:** Membuat Surat Jalan (DO) dari Sales Order: stok barang langsung keluar dan HPP-nya langsung dijurnal, DO ditautkan ke SO (jenisnya selalu penjualan), qty terkirim & status SO (PartiallyDelivered/FullyDelivered) dihitung ulang. Over-delivery diperbolehkan. Hanya SO Submitted/PartiallyDelivered.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_order` / `edit`)
- **Catatan akses:** Risiko direklasifikasi dari write (menggerakkan stok).
- **Handler:** `POST /api/sales-orders/:id/generate-do` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Sales Order. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `nomorMobil` | body | `string` | tidak |  |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `allowNegativeStock` | body | `boolean` | tidak | Izinkan stok minus; hanya bila punya capability inventory.negative_stock (jika tidak: 403, TIDAK diantrikan persetujuan di endpoint ini). |
| `negativeStockReason` | body | `string` | tidak |  |
| `temporaryNoteIds` | body | `array<string>` | tidak | ID Surat Jalan Sementara (Open) milik Customer yang ditautkan ke DO ini. |
| `items` | body | `array<object>` | ya | Baris kiriman: salesOrderItemId, quantity, warehouseId (gudang sumber), description. |
| `items[].salesOrderItemId` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].warehouseId` | body | `string` | tidak |  |
| `items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "so_generate_do",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "items": [
      {
        "salesOrderItemId": "<id>",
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
  "confirm": "Buat Surat Jalan dari Sales Order <id> tanggal 31 Jan 2026. Stok keluar dan HPP-nya dijurnal"
}
```

**Isi hasil:** DeliveryOrder (items, customer, salesOrder) — status Submitted.

**Efek pembukuan/stok:** Stok: mutasi Keluar per item persediaan (stok turun, per gudang), unitCost = WAC saat kirim. Jurnal HPP JV-COGS-<nomor SJ> bertanggal Surat Jalan: DR akun peran COGS / CR Persediaan sebesar nilai barang yang keluar. Pendapatan dan PPN Keluaran baru dijurnal saat Invoice, atau diakrual di akhir bulan bila belum ditagih. SO.deliveredQty dan status diperbarui.

**Teks konfirmasi:** Buat Surat Jalan dari Sales Order {id}[ tanggal {date}]. Stok keluar dan HPP-nya dijurnal

**Prasyarat**

- SO berstatus Submitted atau PartiallyDelivered.
- Stok mencukupi (kecuali bypass).

**Error umum**

- 403: izin stok minus butuh capability.
- 400 STOCK_INSUFFICIENT: stok gudang sumber tidak cukup (baris item yang sama dijumlah per gudang; pesan menyebut tersedia dan dibutuhkan)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400: SO bukan Submitted/PartiallyDelivered.
- 400 STOCK_UNIT_MISMATCH: SO lama memakai satuan lain dari satuan stok item. Buat SO baru dengan satuan stok, lalu kirim dari sana.
- 400 ITEM_CONSIGNED: barang titipan Customer tidak dijual; kembalikan lewat do_create jenis CONSIGNMENT_RETURN
- 400 ACCOUNT_MAPPING_MISSING: peran COGS belum dipetakan di Akun Sistem

**Tool terkait:** [`so_submit`](#so_submit), [`do_get`](#do_get), [`inv_items_list`](persediaan.md#inv_items_list)

### so_get

**Ringkasan:** Detail satu Sales Order: baris (termasuk pphPct) + qty terkirim, DO terkait (beserta invoice-nya), penawaran asal, dan ringkasan uang muka (diterima, terpakai, sisa, persen).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `sales_order` / `view`)
- **Handler:** `GET /api/sales-orders/:id` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Sales Order. |

**Contoh pemanggilan**

```json
{
  "tool": "so_get",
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
  "data": "<SalesOrder lengkap + depositSummary {received, applied, depositRemaining, grandTotal, rema>"
}
```

**Isi hasil:** SalesOrder lengkap + depositSummary {received, applied, depositRemaining, grandTotal, remaining, pct} (termasuk uang muka lewat Proforma Invoice dari penawaran yang sama; baris itu membawa proformaInvoice) + sharedProformaDeposits {deposits, otherOrders} bila penawaran itu punya beberapa Sales Order aktif: uang mukanya belum dihitung ke salah satunya.

**Error umum**

- 400: Sales Order tidak ditemukan.

### so_list

**Ringkasan:** Daftar Sales Order (SO/Pesanan Penjualan) dengan paging. Filter: status, Customer, rentang tanggal, pencarian nomor SO/Customer/No. PO Customer.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `sales_order` / `view`)
- **Handler:** `GET /api/sales-orders` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200). |
| `status` | query | enum: `Draft`, `Submitted`, `PartiallyDelivered`, `FullyDelivered`, `Cancelled` | tidak | Status SO. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor SO / nama Customer / No. PO Customer. |
| `sort` | query | `string` | tidak | date \| soNumber \| customer \| expectedDelivery \| grandTotal; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "so_list",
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
  "data": "<{ data: SalesOrder[], total, page, limit } — nomor PSN, Customer, status, expectedDelivery>"
}
```

**Isi hasil:** { data: SalesOrder[], total, page, limit } — nomor PSN, Customer, status, expectedDelivery, grandTotal, jumlah item & DO.

**Tool terkait:** [`so_get`](#so_get), [`so_summary`](#so_summary)

### so_submit

**Ringkasan:** Submit Sales Order Draft menjadi Submitted (dikunci, siap diproses menjadi Surat Jalan). Tidak ada jurnal atau mutasi stok.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_order` / `edit`)
- **Handler:** `POST /api/sales-orders/:id/submit` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Sales Order. |

**Contoh pemanggilan**

```json
{
  "tool": "so_submit",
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
  "data": "<SalesOrder berstatus Submitted.>"
}
```

**Isi hasil:** SalesOrder berstatus Submitted.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata. Status Draft -> Submitted (submittedAt terisi).

**Teks konfirmasi:** Konfirmasi Sales Order {id}. Sesudah itu tidak bisa diubah

**Error umum**

- 400: hanya SO Draft yang bisa diposting.
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.

**Tool terkait:** [`so_generate_do`](#so_generate_do)

### so_summary

**Ringkasan:** Ringkasan KPI Sales Order (jumlah & nilai per status) untuk filter yang sama dengan so_list.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `sales_order` / `view`)
- **Handler:** `GET /api/sales-orders/summary` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Submitted`, `PartiallyDelivered`, `FullyDelivered`, `Cancelled` | tidak | Status SO. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor/Customer/No. PO. |

**Contoh pemanggilan**

```json
{
  "tool": "so_summary",
  "args": {
    "status": "Draft",
    "partyId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Hitungan dan grandTotal per status SO.>"
}
```

**Isi hasil:** Hitungan dan grandTotal per status SO.

**Tool terkait:** [`so_list`](#so_list)

### so_update

**Ringkasan:** Mengubah Sales Order (penuh; baris diganti seluruhnya). Hanya SO berstatus Draft yang boleh diubah. expectedDelivery sebelum tanggal Sales Order ditolak.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_order` / `edit`)
- **Handler:** `PUT /api/sales-orders/:id` (src/routes/salesOrders.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID Sales Order. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `expectedDelivery` | body | `string` | tidak |  |
| `partyId` | body | `string` | ya | ID Customer/Supplier (Party). |
| `customerRefNo` | body | `string` | tidak | No. PO/penawaran Customer (referensi). |
| `quotationId` | body | `string` | tidak |  |
| `items` | body | `array<object>` | ya | Baris dokumen (item). |
| `items[].inventoryItemId` | body | `string` | tidak |  |
| `items[].itemName` | body | `string` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | ya | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. |
| `items[].rate` | body | `number` | ya |  |
| `items[].discount` | body | `number` | tidak |  |
| `items[].taxPct` | body | `number` | tidak | PPN % baris; kosong = tarif penawaran asalnya atau status PPN barang, 0 = tanpa PPN. Lebih baik dikosongkan. |
| `items[].pphPct` | body | `number` | tidak | PPh % per baris, mengurangi total. Tidak dikirim = tetap seperti di baris SO dengan barang atau nama yang sama; 0 = tanpa PPh. |
| `items[].amount` | body | `number` | tidak | Diabaikan: server menghitung qty x harga x (1 - diskon%). |
| `items[].description` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `potongan` | body | `number` | tidak |  |
| `biayaLain` | body | `number` | tidak |  |
| `taxPct` | body | `number` | tidak | PPN % untuk baris yang tidak punya tarif sendiri. Kosong = tarif penawaran atau barangnya per baris; 0 = tanpa PPN. |

**Contoh pemanggilan**

```json
{
  "tool": "so_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "partyId": "<id>",
    "items": [
      {
        "itemName": "<itemName>",
        "quantity": 1,
        "unit": "<unit>",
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
  "data": "<SalesOrder setelah diubah (total dihitung ulang).>"
}
```

**Isi hasil:** SalesOrder setelah diubah (total dihitung ulang).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata.

**Teks konfirmasi:** Ubah Sales Order {id}

**Error umum**

- 400: SO yang sudah Submitted tidak bisa diubah — batalkan dulu bila perlu.
- 400 SALES_DOC_TOTAL_NEGATIVE: potongan melebihi subtotal, atau total dokumen (subtotal + PPN - PPh - potongan + biayaLain) negatif
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.
- 400 SALES_ORDER_PPH_UNCLEAR: pphPct tidak dikirim dan tidak jelas PPh mana yang dipertahankan (barang yang sama punya tarif berbeda, atau baris ber-PPh diganti baris lain). Kirim pphPct tiap baris, 0 bila tanpa PPh.
- 400 SO_ZERO_PRICE: harga barang stok Rp 0; barang gratis dikirim lewat Surat Jalan jenis sampel, sumbangan, atau pengganti (do_create noteType)
- 400 VAT_NOT_PKP / VAT_ITEM_NOT_TAXABLE / VAT_DEFAULT_NOT_SET: PPN tidak sesuai status perusahaan atau barangnya, atau tarif umum belum diisi; kosongkan taxPct, atau orang mengisi Pengaturan > Perusahaan

### sret_cancel

**Ringkasan:** Membatalkan Retur Penjualan: jurnal retur (bila dari Invoice) dan jurnal nilai barangnya dibalik, stok masuk dibatalkan, kredit Customer hasil retur dibalik. Ditolak bila kredit sudah dipakai di Invoice lain atau sudah di-refund (batalkan penggunaan atau refund-nya dulu), atau kreditnya sudah dibatalkan lewat menu Uang Muka (data lama; perbaiki lewat jurnal koreksi atau saldo awal pihak).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_return` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/sales-returns/:id/cancel` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID retur. |
| `allowNegativeStock` | body | `boolean` | tidak | true = tetap membatalkan walau barang retur sudah keluar lagi dari gudangnya (stok jadi minus); butuh capability inventory.negative_stock. |
| `negativeStockReason` | body | `string` | tidak | Alasan stok minus; wajib minimal 10 karakter bila allowNegativeStock=true. |
| `reason` | body | `string` | tidak | Alasan pembatalan opsional (maks. 500 karakter); disimpan bersama ID pembatal di jurnal retur dan uang muka kreditnya. |

**Contoh pemanggilan**

```json
{
  "tool": "sret_cancel",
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
  "confirm": "Batalkan Retur Penjualan <id>. Jurnal dan stoknya dibalik"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Membalik JV-RN dan JV-COGS-RN (retur Surat Jalan yang belum ditagih: hanya jurnal nilai barangnya, dan sisa yang bisa ditagih terbuka lagi) (saldo akun dikembalikan, ledger dibatalkan), membatalkan mutasi stok masuk retur (stok turun, nilai persediaan turun persis sebesar nilai masuknya = debit Persediaan JV-COGS-RN), dan membatalkan uang muka kredit Customer terkait. Bila barang item itu sudah keluar sejak nilainya masuk, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay mutasi stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN per mutasi yang dibalik, bertanggal hari pembatalan, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation di dokumen ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama.

**Teks konfirmasi:** Batalkan Retur Penjualan {id}. Jurnal dan stoknya dibalik

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: kredit Customer dari retur sudah dipakai — batalkan penggunaannya dulu.
- 400: retur sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 400 STOCK_INSUFFICIENT: barang retur sudah keluar lagi; stok gudang retur tidak cukup untuk dibalik (dicek per gudang)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400: alasan stok minus wajib (min 10 karakter)
- 403 NEGATIVE_STOCK_FORBIDDEN: allowNegativeStock tanpa capability inventory.negative_stock (alasan dicek lebih dulu)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)
- 400: alasan pembatalan maksimal 500 karakter
- 409 TRUE_UP_PRE_BASELINE: mutasi stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai

### sret_create

**Ringkasan:** Membuat Retur Penjualan (nomor RN otomatis) atas barang satu Invoice, atau atas barang satu Surat Jalan yang belum ditagih. Tepat satu sumber: salesInvoiceId (barang yang sudah ditagih) atau deliveryOrderId (barang Surat Jalan yang belum ditagih, semua jenis). Peran tanpa capability approval.bypass hanya mengajukan persetujuan (HTTP 202) dengan nilai sama dengan sret_preview; dokumen dibuat saat disetujui; peran bypass langsung memposting retur. Cek angkanya dulu dengan sret_preview.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `edit`)
- **Catatan akses:** Peran tanpa approval.bypass hanya mengantrikan persetujuan; keputusan oleh Admin/pemegang approval.decide.
- **Handler:** `POST /api/sales-returns` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `salesInvoiceId` | body | `string` | tidak | ID Invoice Penjualan yang diretur. Jangan bersama deliveryOrderId. |
| `deliveryOrderId` | body | `uuid` | tidak | ID Surat Jalan yang barangnya diretur sebelum ditagih (sret_invoices source=delivery). Jangan bersama salesInvoiceId. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `items` | body | `array<object>` | ya | Baris retur: salesInvoiceItemId (Invoice) atau deliveryOrderItemId (Surat Jalan), quantity (<= sisa yang boleh diretur), restock (bawaan true; true = stok masuk lagi), warehouseId. |
| `items[].salesInvoiceItemId` | body | `string` | tidak | Baris Invoice; wajib bila sumbernya Invoice. |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | Baris Surat Jalan (sret_eligible_delivery); wajib bila sumbernya Surat Jalan. |
| `items[].quantity` | body | `number` | ya |  |
| `items[].restock` | body | `boolean` | tidak |  |
| `items[].warehouseId` | body | `string` | tidak | Opsional override gudang tujuan masuk-stok; bawaan = gudang Surat Jalan asal baris itu, lalu gudang baris invoice. |
| `reason` | body | `string` | tidak | Alasan retur. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `buyerNoteNumber` | body | `string` | tidak | Nomor nota retur dari Customer, bila ada (maks. 100 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "sret_create",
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
  "confirm": "Buat Retur Penjualan tanggal 31 Jan 2026"
}
```

**Isi hasil:** 201: SalesReturn terposting. 202: { pendingApproval, request } bila perlu persetujuan.

**Efek pembukuan/stok:** Retur Surat Jalan yang belum ditagih: tidak menyentuh piutang atau 4.3; barang restock masuk lagi dengan nilai keluarnya, DR Persediaan / CR akun yang dipakai Surat Jalan itu (JV-COGS-<RN> untuk penjualan dan titipan, JV-<RN> untuk sampel, sumbangan, pengganti, yang PPN Keluarannya ikut dibalik), dan sisa yang bisa ditagih berkurang. Retur Invoice: Cabang langsung (peran bypass): JV-RN: DR akun terpetakan SALES_RETURN (bawaan 4.3 Retur Penjualan) sebesar DPP neto (porsi qty nilai baris Invoice, dikurangi porsi potongan dan ditambah porsi biaya lain Invoice) + DR PPN Keluaran (porsi qty PPN Invoice asal, tidak dihitung ulang) / CR 1.2.1 Piutang (sampai sisa tagihan Invoice) + CR 1.5.4 PPh 23 Penjualan (porsi qty PPh Invoice asal) + CR Uang Muka Customer 2.1.2 untuk sisanya, paling banyak uang yang sudah diterima atas Invoice itu (alokasi pembayaran + aplikasi uang muka, dikurangi kredit retur sebelumnya; dibuat Payment CustomerDeposit sebagai kredit Customer). Retur terakhir satu baris mengambil sisa nilai, potongan, PPN dan PPh baris itu, jadi retur penuh menutup Invoice tepat 0; untuk baris restock: stok masuk lewat buku nilai persediaan dan ikut rata-rata, bernilai porsi nilai yang dikeluarkan Surat Jalan asal (qty retur / qty SJ x nilai mutasi SJ; total retur satu baris tidak pernah melebihi nilai itu, retur terakhir mengambil sisanya) + JV-COGS-RN sebesar nilai yang sama: DR Persediaan (akun item atau INVENTORY) / CR akun terpetakan COGS. Cabang non-bypass: hanya ApprovalRequest SalesReturn (belum ada efek jurnal/stok).

**Teks konfirmasi:** Buat Retur Penjualan[ untuk Invoice {salesInvoiceId}][ untuk Surat Jalan {deliveryOrderId}][ tanggal {date}]

**Prasyarat**

- Invoice tidak Cancelled/Draft.
- Qty retur <= sisa (cek sret_eligible untuk Invoice, sret_eligible_delivery untuk Surat Jalan).
- Akun 4.3 Retur Penjualan ada di COA.
- Invoice tanpa penyesuaian piutang (tutup sisa) aktif.

**Error umum**

- 400: qty retur melebihi sisa yang bisa diretur.
- 400 SALES_RETURN_DUPLICATE_LINE: satu baris invoice muncul lebih dari sekali dalam items; gabungkan qty-nya dalam satu baris
- 400: invoice sudah dibatalkan.
- 400 SALES_RETURN_WAREHOUSE_REQUIRED: gudang retur wajib dipilih untuk baris restock (bila Surat Jalan asal dan baris Invoice juga tanpa gudang).
- 400 SALES_RETURN_EXCEEDS_RECEIVED: nilai retur melebihi sisa tagihan Invoice ditambah uang yang sudah diterima dan belum dikembalikan (hanya data lama); kurangi qty atau minta akuntan memeriksa Invoice.
- 400 SALES_RETURN_INVOICE_TOTAL_MISMATCH: grand total Invoice tidak sama dengan baris dan header-nya (data rusak); minta akuntan memeriksa Invoice. Invoice lama ber-PPN header (sebelum PPN per baris) tetap bisa diretur: PPN-nya dulu dibukukan ke pendapatan, jadi ikut dibalik ke Retur Penjualan.
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 ACCOUNT_MAPPING_MISSING: peran SALES_RETURN atau COGS belum dipetakan di Akun Sistem
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 INVOICE_OUTSTANDING_RANGE: sisa tagihan Invoice penjualan akan keluar dari rentang 0 sampai grand total, atau Invoice berstatus Draft/Cancelled. Tanda data lama rusak; jangan diulang, minta akuntan memeriksa Invoice itu (laporan skrip e4-sales-invoice-audit)
- 400 SALES_RETURN_HAS_AR_ADJUSTMENT: Invoice punya penyesuaian piutang (tutup sisa, ARJ) aktif; sisa yang ditutup bukan uang diterima. Batalkan penyesuaiannya dulu (si_close_remainder_cancel), lalu ajukan retur
- 400 SALES_RETURN_EXCEEDS_OPEN: qty melebihi barang Surat Jalan yang belum ditagih, diretur, atau ditutup (sret_eligible_delivery)
- 400 SALES_RETURN_BEFORE_DELIVERY: tanggal retur sebelum barangnya keluar
- 400 SALES_RETURN_NO_MOVEMENT: baris Surat Jalan tanpa mutasi stok keluar aktif; minta akuntan memeriksanya
- 400 DO_RELEASED / DELIVERY_BILLING_OLD_REST / DO_COST_PENDING: Surat Jalan lama yang barangnya sudah kembali, atau yang perlu Jurnal Peralihan dulu; jelaskan, jangan diulang

**Tool terkait:** [`sret_eligible`](#sret_eligible), [`sret_preview`](#sret_preview), [`appr_requests_list`](persetujuan.md#appr_requests_list), [`sret_eligible_delivery`](#sret_eligible_delivery)

### sret_eligible

**Ringkasan:** Baris invoice yang masih dapat diretur: qty asal, sudah diretur, sisa, apakah barang persediaan, gudang, tarif/diskon/PPN. Dipakai sebelum membuat retur.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `view`)
- **Handler:** `GET /api/sales-returns/eligible/:invoiceId` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `invoiceId` | path | `string` | ya | ID Invoice Penjualan. |

**Contoh pemanggilan**

```json
{
  "tool": "sret_eligible",
  "args": {
    "invoiceId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ invoice{id,invoiceNumber,status,outstanding,grandTotal,customer}, lines[{salesInvoiceIte>"
}
```

**Isi hasil:** { invoice{id,invoiceNumber,status,outstanding,grandTotal,customer}, lines[{salesInvoiceItemId,itemName,quantity,alreadyReturned,remaining,...}] }.

**Error umum**

- 404: invoice tidak ditemukan.

**Tool terkait:** [`sret_create`](#sret_create), [`sret_preview`](#sret_preview)

### sret_eligible_delivery

**Ringkasan:** Baris Surat Jalan yang barangnya masih bisa diretur sebelum ditagih: qty kirim, sudah ditagih, sudah diretur, sisa yang ditutup, dan sisanya. Yang sudah ditagih diretur dari Invoice-nya (sret_eligible).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `view`)
- **Handler:** `GET /api/sales-returns/eligible-delivery/:deliveryOrderId` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `deliveryOrderId` | path | `string` | ya | ID Surat Jalan. |

**Contoh pemanggilan**

```json
{
  "tool": "sret_eligible_delivery",
  "args": {
    "deliveryOrderId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ deliveryOrder{id,doNumber,date,status,noteType,billingStatus,customer}, lines[{deliveryO>"
}
```

**Isi hasil:** { deliveryOrder{id,doNumber,date,status,noteType,billingStatus,customer}, lines[{deliveryOrderItemId,itemName,unit,isInventory,warehouseId,warehouseName,quantity,billed,alreadyReturned,closed,remaining}] }.

**Error umum**

- 404: Surat Jalan tidak ditemukan.

**Tool terkait:** [`sret_invoices`](#sret_invoices), [`sret_preview`](#sret_preview), [`sret_create`](#sret_create)

### sret_get

**Ringkasan:** Detail satu Retur Penjualan beserta baris, Invoice atau Surat Jalan asal, nomor nota retur Customer, dan jurnalnya (akun debit/kredit). Retur Surat Jalan yang belum ditagih: salesInvoice null, totalReturn 0, jurnalnya hanya nilai barang (dan PPN barang tanpa ditagih).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `view`)
- **Handler:** `GET /api/sales-returns/:id` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID retur. |

**Contoh pemanggilan**

```json
{
  "tool": "sret_get",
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
  "data": "<SalesReturn lengkap + journal (items per akun) bila ada.>"
}
```

**Isi hasil:** SalesReturn lengkap + journal (items per akun) bila ada.

**Error umum**

- 404: retur tidak ditemukan.

### sret_invoices

**Ringkasan:** Dokumen yang bisa menjadi asal retur, terbaru dulu, dicari dengan nomor atau nama Customer: Invoice Penjualan (bawaan, bukan Draft atau Cancelled), atau dengan source=delivery Surat Jalan yang barangnya belum ditagih. Cukup hak Retur Penjualan; tanpa nilai tagihan. Ambil id-nya untuk sret_eligible atau sret_eligible_delivery, lalu sret_create.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `view`)
- **Handler:** `GET /api/sales-returns/invoices` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `source` | query | enum: `invoice`, `delivery` | tidak | invoice = Invoice Penjualan (bawaan); delivery = Surat Jalan yang belum ditagih. |
| `search` | query | `string` | tidak | Cari nomor Invoice atau Surat Jalan / nama Customer. |
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Per halaman (bawaan 50, maksimum 200). |

**Contoh pemanggilan**

```json
{
  "tool": "sret_invoices",
  "args": {
    "source": "invoice",
    "search": "<search>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: [{id,number,date,status,party{id,name}}], total, page, limit }; source=delivery: n>"
}
```

**Isi hasil:** { data: [{id,number,date,status,party{id,name}}], total, page, limit }; source=delivery: noteType terisi dan status null.

**Tool terkait:** [`sret_eligible`](#sret_eligible), [`sret_create`](#sret_create), [`sret_eligible_delivery`](#sret_eligible_delivery)

### sret_list

**Ringkasan:** Daftar Retur Penjualan dengan paging. Filter: status, Customer, invoice asal, rentang tanggal, pencarian nomor retur/Customer/invoice. status=PendingApproval: retur yang masih menunggu persetujuan (belum ada nomor, belum ada efek); id-nya ID pengajuan untuk appr_request_get, dan tanpa approval.view_all hanya pengajuan sendiri. Retur atas Surat Jalan yang belum ditagih membawa deliveryOrder {id, doNumber, noteType}; salesInvoice-nya null dan totalReturn 0 karena tidak ada tagihan yang dikurangi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `view`)
- **Handler:** `GET /api/sales-returns` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200). |
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled`, `PendingApproval` | tidak | Status retur; PendingApproval = pengajuan retur yang belum diputuskan. |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `salesInvoiceId` | query | `uuid` | tidak | ID invoice asal retur. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor retur / Customer / nomor Invoice / nomor Surat Jalan. |
| `sort` | query | `string` | tidak | date \| returnNumber \| customer \| totalReturn; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "sret_list",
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
  "data": "<{ data: SalesReturn[], total, page, limit } — returnNumber, invoice asal, total retur, sta>"
}
```

**Isi hasil:** { data: SalesReturn[], total, page, limit } — returnNumber, invoice asal, total retur, status. PendingApproval: returnNumber null, ditambah requestStatus, requestedAt, requestedBy, viaAira.

**Tool terkait:** [`sret_get`](#sret_get), [`sret_eligible`](#sret_eligible), [`appr_request_get`](persetujuan.md#appr_request_get)

### sret_preview

**Ringkasan:** Pratinjau Retur Penjualan tanpa menyimpan apa pun: nilai yang akan diposting saat ini per baris (porsi qty nilai baris Invoice, porsi potongan/biaya lain, DPP neto, porsi PPN dan PPh Invoice asal, total) dan pembagiannya ke Piutang (sampai sisa tagihan) dan kredit Uang Muka Customer (paling banyak uang yang sudah diterima atas Invoice). Gudang tujuan bawaan = gudang Surat Jalan asal. Penolakan sama dengan sret_create (mis. SALES_RETURN_WAREHOUSE_REQUIRED, SALES_RETURN_EXCEEDS_RECEIVED, qty melebihi sisa). Tidak pernah mengantrekan persetujuan. Sumbernya Invoice atau Surat Jalan yang belum ditagih, seperti sret_create; untuk Surat Jalan yang dihitung adalah nilai barang yang masuk lagi dan PPN Keluaran yang dibalik, tanpa piutang.

- **Risk:** `read`, dijalankan langsung (POST murni baca)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `sales_return` / `edit`)
- **Catatan akses:** POST di bawah izin modul sales_return, jadi butuh izin ubah walau hanya membaca.
- **Handler:** `POST /api/sales-returns/preview` (src/routes/salesReturns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `salesInvoiceId` | body | `string` | tidak | ID Invoice Penjualan yang diretur. Jangan bersama deliveryOrderId. |
| `deliveryOrderId` | body | `uuid` | tidak | ID Surat Jalan yang barangnya diretur sebelum ditagih (sret_invoices source=delivery). Jangan bersama salesInvoiceId. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `items` | body | `array<object>` | ya | Baris retur: salesInvoiceItemId (Invoice) atau deliveryOrderItemId (Surat Jalan), quantity (<= sisa yang boleh diretur), restock (bawaan true; true = stok masuk lagi), warehouseId. |
| `items[].salesInvoiceItemId` | body | `string` | tidak | Baris Invoice; wajib bila sumbernya Invoice. |
| `items[].deliveryOrderItemId` | body | `uuid` | tidak | Baris Surat Jalan (sret_eligible_delivery); wajib bila sumbernya Surat Jalan. |
| `items[].quantity` | body | `number` | ya |  |
| `items[].restock` | body | `boolean` | tidak |  |
| `items[].warehouseId` | body | `string` | tidak | Opsional override gudang tujuan masuk-stok; bawaan = gudang Surat Jalan asal baris itu, lalu gudang baris invoice. |
| `reason` | body | `string` | tidak | Alasan retur (tidak mengubah angka). |
| `notes` | body | `string` | tidak | Catatan bebas (tidak mengubah angka). |
| `buyerNoteNumber` | body | `string` | tidak | Nomor nota retur dari Customer, bila ada (maks. 100 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "sret_preview",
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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ invoice{id,invoiceNumber,partyId,customerName}, lines[{salesInvoiceItemId,itemName,quant>"
}
```

**Isi hasil:** { invoice{id,invoiceNumber,partyId,customerName}, lines[{salesInvoiceItemId,itemName,quantity,unit,restock,warehouseId,amount,adjustmentShare,netAmount,taxAmount,pphAmount,total}], grossAmount, adjustment, subtotal (DPP neto), taxAmount, pphAmount, totalReturn, outstanding, received, alreadyCredited, arReduce, credit, residual }; uang berupa string 2 desimal. Untuk Surat Jalan: { deliveryOrder, freeGoods, lines, stockValue, taxAmount }, tanpa totalReturn.

**Error umum**

- 400 SALES_RETURN_WAREHOUSE_REQUIRED: baris restock tanpa gudang di retur, Surat Jalan asal, maupun baris Invoice.
- 400 SALES_RETURN_EXCEEDS_RECEIVED: nilai retur melebihi sisa tagihan ditambah uang yang sudah diterima (data lama).
- 400 SALES_RETURN_DUPLICATE_LINE: satu baris invoice muncul lebih dari sekali dalam items.
- 400 SALES_RETURN_INVOICE_TOTAL_MISMATCH: grand total Invoice tidak sama dengan baris dan header-nya (data rusak); minta akuntan memeriksa Invoice.
- 400: qty retur melebihi sisa yang bisa diretur, atau invoice Draft/Cancelled.
- 400 SALES_RETURN_EXCEEDS_OPEN: qty melebihi barang Surat Jalan yang belum ditagih, diretur, atau ditutup (sret_eligible_delivery)
- 400 SALES_RETURN_BEFORE_DELIVERY: tanggal retur sebelum barangnya keluar
- 400 SALES_RETURN_NO_MOVEMENT: baris Surat Jalan tanpa mutasi stok keluar aktif; minta akuntan memeriksanya
- 400 DO_RELEASED / DELIVERY_BILLING_OLD_REST / DO_COST_PENDING: Surat Jalan lama yang barangnya sudah kembali, atau yang perlu Jurnal Peralihan dulu; jelaskan, jangan diulang

**Tool terkait:** [`sret_create`](#sret_create), [`sret_eligible`](#sret_eligible), [`sret_eligible_delivery`](#sret_eligible_delivery)

### tdn_cancel

**Ringkasan:** Membatalkan Surat Jalan Sementara. Tidak bisa bila sudah Linked ke DO resmi (batalkan DO dulu). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `delivery_order` / `edit`, capability `doc.cancel`)
- **Handler:** `POST /api/temporary-delivery-notes/:id/cancel` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID SJS. |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_cancel",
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
  "confirm": "Batalkan Surat Jalan Sementara (<id>)"
}
```

**Isi hasil:** { id, status: 'Cancelled' }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Status SJS menjadi Cancelled.

**Teks konfirmasi:** Batalkan Surat Jalan Sementara[ ({id})]

**Error umum**

- 400: sudah dibatalkan.
- 400: sudah ditautkan ke surat jalan resmi.

### tdn_create

**Ringkasan:** Membuat Surat Jalan Sementara (status Open) untuk pengiriman sebelum data produksi diinput. Barang wajib dari master item; tidak memotong stok dan tidak ada jurnal.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `POST /api/temporary-delivery-notes` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `partyId` | body | `uuid` | ya | ID Customer/Supplier (Party). |
| `nomorMobil` | body | `string` | tidak |  |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `salesOrderId` | body | `string` | tidak | SO terkait (opsional). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `items` | body | `array<object>` | ya | Baris SJS: inventoryItemId (wajib), itemName, quantity (>0), unit. |
| `items[].inventoryItemId` | body | `string` | ya |  |
| `items[].itemName` | body | `string` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. Boleh kosong: diisi satuan stok item. |
| `items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_create",
  "args": {
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
    "items": [
      {
        "inventoryItemId": "<id>",
        "quantity": 1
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
  "data": "<SJS yang dibuat (number, status Open, items).>"
}
```

**Isi hasil:** SJS yang dibuat (number, status Open, items).

**Efek pembukuan/stok:** Tidak ada efek jurnal, stok, atau HPP; semuanya dicatat Surat Jalan resminya (do_create, so_generate_do). Hanya dokumen SJS Open; tidak bisa ditagih.

**Teks konfirmasi:** Buat Surat Jalan Sementara untuk {partyId}[ tanggal {date}]

**Error umum**

- 400: minimal satu item / barang wajib dari master / qty > 0.
- 400: Customer tidak aktif atau bukan Customer.
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.

**Tool terkait:** [`tdn_link`](#tdn_link), [`do_create`](#do_create)

### tdn_get

**Ringkasan:** Detail satu Surat Jalan Sementara beserta baris dan DO resmi yang ditautkan (bila ada).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/temporary-delivery-notes/:id` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID SJS. |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_get",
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
  "data": "<SJS lengkap (items, status, deliveryOrderId).>"
}
```

**Isi hasil:** SJS lengkap (items, status, deliveryOrderId).

**Error umum**

- 404: SJS tidak ditemukan.

### tdn_link

**Ringkasan:** Menautkan SJS Open ke Surat Jalan resmi (DO) yang sudah ada (mis. lupa dicentang saat membuat DO). Hanya mengubah status SJS menjadi Linked.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `POST /api/temporary-delivery-notes/:id/link` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID SJS. |
| `deliveryOrderId` | body | `uuid` | ya | ID Surat Jalan resmi (Submitted, Customer sama). |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_link",
  "args": {
    "id": "<id>",
    "deliveryOrderId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tautkan Surat Jalan Sementara (<id>) ke Surat Jalan 00000000-0000-0000-0000-000000000000"
}
```

**Isi hasil:** SJS dengan status Linked.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/DO. SJS.status=Linked, deliveryOrderId & linkedAt terisi.

**Teks konfirmasi:** Tautkan Surat Jalan Sementara[ ({id})] ke Surat Jalan {deliveryOrderId}

**Error umum**

- 400: SJS bukan Open.
- 400: DO bukan milik Customer yang sama / sudah dibatalkan.
- 400: DO tidak ditemukan.

**Tool terkait:** [`do_get`](#do_get)

### tdn_linkable

**Ringkasan:** Daftar SJS berstatus Open milik satu Customer yang siap ditautkan ke DO resmi (dipakai di form DO). Mengembalikan array kosong bila partyId kosong.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/temporary-delivery-notes/linkable` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `partyId` | query | `uuid` | ya | ID Customer. |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_linkable",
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
  "data": "<Array { id, number, date, nomorMobil, items[{itemName,quantity,unit,inventoryItemId}] }.>"
}
```

**Isi hasil:** Array { id, number, date, nomorMobil, items[{itemName,quantity,unit,inventoryItemId}] }.

**Tool terkait:** [`do_create`](#do_create), [`tdn_link`](#tdn_link)

### tdn_list

**Ringkasan:** Daftar Surat Jalan Sementara (SJS) dengan paging. SJS adalah dokumen kirim sementara sebelum produksi diinput: tidak menyentuh stok/jurnal dan nanti ditautkan ke DO resmi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/temporary-delivery-notes` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Nomor halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200). |
| `status` | query | enum: `Open`, `Linked`, `Cancelled` | tidak | Open = Terbuka (belum ditautkan DO). |
| `partyId` | query | `uuid` | tidak | ID Customer. |
| `startDate` | query | `date` | tidak | Tanggal awal. |
| `endDate` | query | `date` | tidak | Tanggal akhir. |
| `search` | query | `string` | tidak | Cari nomor / Customer / no. mobil. |
| `sort` | query | `string` | tidak | date \| number \| customer; awalan '-' = menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_list",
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
  "data": "<{ data: SJS[], total, page, limit } — number, Customer, tanggal, status Open/Linked/Cancel>"
}
```

**Isi hasil:** { data: SJS[], total, page, limit } — number, Customer, tanggal, status Open/Linked/Cancelled.

**Tool terkait:** [`tdn_summary`](#tdn_summary), [`tdn_linkable`](#tdn_linkable)

### tdn_summary

**Ringkasan:** Ringkasan pengingat SJS: jumlah SJS Open dan yang umurnya melewati batas hari (bawaan 7).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `delivery_order` / `view`)
- **Handler:** `GET /api/temporary-delivery-notes/summary` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `days` | query | `number` | tidak | Batas umur (hari) untuk dianggap terlambat; bawaan 7. |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_summary",
  "args": {
    "days": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ open, overdue, days }.>"
}
```

**Isi hasil:** { open, overdue, days }.

**Tool terkait:** [`tdn_list`](#tdn_list)

### tdn_update

**Ringkasan:** Mengubah Surat Jalan Sementara (penuh; baris diganti). Hanya SJS berstatus Open (Terbuka).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `delivery_order` / `edit`)
- **Handler:** `PUT /api/temporary-delivery-notes/:id` (src/routes/temporaryDeliveryNotes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID SJS. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `partyId` | body | `uuid` | ya | ID Customer/Supplier (Party). |
| `nomorMobil` | body | `string` | tidak |  |
| `driverName` | body | `string` | tidak |  |
| `recipientName` | body | `string` | tidak |  |
| `salesOrderId` | body | `string` | tidak |  |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `items` | body | `array<object>` | ya | Baris dokumen (item). |
| `items[].inventoryItemId` | body | `string` | ya |  |
| `items[].itemName` | body | `string` | tidak |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].unit` | body | `string` | tidak | Untuk barang stok (inventoryItemId terisi) harus satuan stok itemnya (unit di inv_items_list). Stok tidak dikonversi: hitung ulang quantity dan harga ke satuan itu. Boleh kosong: diisi satuan stok item. |
| `items[].description` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "tdn_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "partyId": "00000000-0000-0000-0000-000000000000",
    "items": [
      {
        "inventoryItemId": "<id>",
        "quantity": 1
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
  "data": "<SJS setelah diubah.>"
}
```

**Isi hasil:** SJS setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal, stok, atau HPP; semuanya dicatat Surat Jalan resminya (do_create, so_generate_do).

**Teks konfirmasi:** Ubah Surat Jalan Sementara[ ({id})]

**Error umum**

- 400: hanya SJS berstatus Terbuka yang bisa diubah.
- 400 STOCK_UNIT_MISMATCH: satuan baris barang stok bukan satuan stok itemnya.

