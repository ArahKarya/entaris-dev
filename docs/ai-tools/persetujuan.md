# Toolset: Persetujuan (`persetujuan`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

15 tool (read 6, write 3, critical 6)

## Tujuan

Toolset Persetujuan memberi AIRA akses ke antrian persetujuan Entaris: melihat pengajuan yang menunggu keputusan, memeriksa perbandingan sebelum/sesudah, memutuskan (setujui, tolak, minta revisi), mengajukan ulang setelah revisi, dan mengelola aturan persetujuan. Persetujuan di sini adalah gerbang "approve-before-effect": dokumen penting BELUM dibuat sampai disetujui, sehingga keputusan menyetujui langsung memicu posting stok dan jurnal. Karena itu tool keputusan bertier critical dan hanya untuk pemegang capability `approval.decide` yang bukan pengaju pengajuan itu. Persetujuan Pengajuan Pembayaran (atasan, Keuangan, direktur) punya alur sendiri di toolset Pengajuan Pembayaran.

## ALUR BISNIS

### Alur bisnis

**Siapa yang digerbang.** `needsApproval(role)` bernilai true bagi peran TANPA capability `approval.bypass` (bawaan hanya Admin yang punya). Jadi saat Accountant/StaffProduksi membuat dokumen yang digerbang di tabel ini, dokumennya tidak dibuat; payload disimpan di `ApprovalRequest` berstatus `Pending`:

| documentType | Dokumen | Diajukan oleh | Saat disetujui | Ajukan ulang (`appr_resubmit`) |
| --- | --- | --- | --- | --- |
| `PurchaseOrder` | Purchase Order | `po_create` atau `po_submit`, bila grand total mencapai ambang aturan persetujuan yang aktif, juga bagi pemegang `approval.bypass` | Draft menjadi Submitted, tanpa jurnal | tidak |
| `PurchaseInvoice` | Invoice Pembelian | `pi_create`, oleh peran tanpa `approval.bypass` | Invoice dibuat dan diposting seperti `pi_create`: baris STT membalik Hutang Belum Tagih, baris jasa/biaya ke akunnya sendiri, biaya perolehan disebar ke baris STT menurut DPP; stok tidak pernah masuk lewat Invoice | bisa |
| `ProductionRun` | Data Produksi | `prod_draft_post`, oleh peran tanpa `approval.bypass`; juga oleh pemegangnya bila HPP atau harga hasil utama diketik di bawah hitungan sistem dan ia bukan penyetujunya | Produksi diposting (stok bahan keluar, hasil masuk, nilai persediaan) | bisa |
| `SalesReturn` | Retur Penjualan | `sret_create`, oleh peran tanpa `approval.bypass` | Retur diposting (stok masuk, pembalikan HPP, dan pembalikan penjualan bila sudah ditagih) | tidak |
| `DeliveryOrder` | Surat Jalan | `do_create`, hanya untuk barang tanpa ditagih (sampel, sumbangan, pengganti) oleh peran tanpa `approval.bypass`, dan untuk stok minus (`allowNegativeStock`) oleh peran tanpa `inventory.negative_stock`, juga bila ia memegang `approval.bypass` | Surat Jalan dibuat (stok keluar, HPP atau bebannya dijurnal) | tidak |
| `PurchaseReturn` | Retur Pembelian | `pret_create`, oleh peran tanpa `approval.bypass` | Retur diposting seperti `pret_create` (stok keluar, hutang turun); nilainya dihitung ulang saat disetujui | bisa |
| `ProductionRunEdit` | Ubah Data Produksi | `prod_run_update`, oleh peran tanpa `approval.bypass`; juga oleh pemegangnya bila HPP atau harga hasil utama diketik di bawah hitungan sistem dan ia bukan penyetujunya | Efek lama dibalik, efek baru diposting | tidak |
| `PurchaseInvoiceRevisePrice` | Revisi Harga Invoice Pembelian | `pi_revise_price`, oleh peran tanpa `approval.bypass` | Harga direvisi dengan satu jurnal selisih | tidak |
| `SalesInvoiceCloseRemainder` | Tutup Sisa Invoice Penjualan | `si_close_remainder`, oleh peran tanpa `approval.bypass` | Sisa tagihan ditutup sebesar yang disimpan saat diajukan | tidak |
| `DeliveryOrderCloseRemainder` | Tutup Sisa Surat Jalan | `do_close_remainder` atau `do_reopen_remainder`, oleh peran tanpa `approval.bypass` | Sisa Surat Jalan ditutup atau dibuka lagi; ditolak bila PPN sisanya berubah sejak diajukan | tidak |
| `StockOpname` | Stok Opname | `opn_create` atau `opn_draft_post`, oleh peran tanpa `approval.bypass` | Stok Opname diposting (stok dan jurnal selisih); ditolak bila stok sistemnya berubah sejak dihitung | tidak |

PO memakai aturan persetujuan, bukan peran. Pengajuan Pembayaran punya alurnya sendiri. Permintaan AIRA bertipe `ai_tool:<nama>` (lihat Persetujuan di bawah).

Dokumen dibuat dengan pengaju sebagai pembuatnya (audit menunjuk si penginput), bukan penyetuju.

**Status pengajuan (`ApprovalRequest.status`).** Dua status ditutup tanpa keputusan dan tanpa efek: `Withdrawn` (ditarik atau diganti pengajunya) dan `Expired` (`ai_tool:*` yang 7 hari tidak diputus).
`Pending` → `Approved` (dokumen dieksekusi), `Rejected` (final), atau `NeedsRevision` (bisa kembali ke `Pending` lewat `appr_resubmit`). Hanya pengajuan `Pending` yang bisa diputuskan; yang sudah diproses ditolak dengan "Pengajuan sudah diproses" (409 `STALE_STATUS`). Keputusan diklaim atomik: dua keputusan bersamaan atas satu pengajuan (klik ganda, web dan Telegram) tidak pernah sama-sama dijalankan, yang kalah mendapat 409 `STALE_STATUS` tanpa efek apa pun. Pengecualian: persetujuan pengajuan agen (`ai_tool:*`) yang kalah klaim masih dijawab 400 "Pengajuan sudah diproses" tanpa code; artinya sama (sudah diputuskan, tanpa efek). 409 `APPROVAL_BUSY` berarti keputusan lain masih berjalan; coba lagi sebentar lagi, jangan ulangi berkali-kali. Eksekusi yang gagal (mis. `PERIOD_LOCKED`, 400) membuat pengajuan tetap `Pending`.

Permintaan AIRA (`ai_tool:*`) punya dua status lagi. `Executing` = sedang dijalankan. **`NeedsCheck` (Perlu Cek)** = jawabannya tidak pernah sampai (timeout, koneksi putus, galat server, server dimulai ulang), jadi datanya mungkin sudah tercatat. Setuju, tolak, dan minta revisi ditolak selama itu. Hanya orang yang memegang hak memutus yang menyelesaikannya, di halaman Persetujuan, sesudah memeriksa datanya: "sudah tercatat" (menjadi `Approved`, tidak dijalankan lagi) atau "belum tercatat" (kembali `Pending`). Tidak ada tool untuk itu. Bantu dengan mencari datanya lewat tool baca, sampaikan yang ditemukan, dan jangan mengirim ulang permintaannya.

**Jalur keputusan (butuh capability `approval.decide`).**
1. `appr_requests_list` / `appr_request_get` untuk melihat antrian dan payload; `appr_request_context` untuk info pendukung (STT sumber, lampiran; untuk Retur Penjualan `salesReturn`: barang, qty, gudang tujuan (`deliveredFrom` terisi bila berbeda dari gudang asalnya), Customer, dan nilai dari hitungan yang sama dengan `sret_preview`; nilainya kosong bagi yang tidak berhak melihat Retur Penjualan dan tidak memutus persetujuan).
2. Untuk tipe perubahan, `appr_request_get` menyertakan `comparison` (sebelum/sesudah). Payload adalah body asli ditambah `_before` (snapshot untuk perbandingan, dibuang sebelum validasi).
3. `appr_approve` mengeksekusi dokumen; `appr_reject` menolak final; `appr_request_revision` meminta revisi (alasan WAJIB). `PurchaseInvoice`, `PurchaseReturn`, `ProductionRun`, dan `PurchaseOrder` lalu menunggu pengajunya sebagai `NeedsRevision`; semua tipe lain, termasuk `ai_tool:*`, ditutup sebagai `Rejected` dengan alasannya di `notes`, dan jawabannya membawa `newRequestNeeded: true`. Permintaan `ai_tool:*` yang ternyata sudah pernah dijalankan tidak boleh diajukan lagi: minta revisi oleh orang ditolak 409 `AIRA_REQUEST_ALREADY_RAN` (Setuju menutupnya tanpa menjalankan lagi), sedangkan `appr_reject`, dan minta revisi lewat agen, tetap menutupnya dengan `alreadyRan: true` dan `message` yang menyebut akibatnya.
4. Pengaju memperbaiki lalu memanggil `appr_resubmit` (PUT; hanya tipe yang bertanda "bisa" di tabel atas); PO diperbaiki sebagai draft lalu diajukan lagi. Pengajuan yang ditutup sebagai `Rejected` tidak bisa diajukan ulang: baca alasannya dengan `appr_request_get` (`notes`), perbaiki, lalu panggil tool asalnya lagi dengan `idempotencyKey` baru, kecuali `notes` mengatakan permintaannya sudah dijalankan. Mengulang dengan kunci lama tidak mengajukan apa pun: jawabannya tetap `pending_approval` seperti dulu, ditambah `status_pengajuan` (status sekarang), `alasan`, dan `message`. Hanya pengaju sendiri yang boleh mengajukan ulang; `approval.view_all` tidak cukup. Untuk pengajuan dari jadwal (AIRA Otomatis): hanya jadwal yang tokennya dibuat orang yang sama, selain itu 409 `SCHEDULE_OTHER_MAKER`.

**Menindaklanjuti pengajuan sendiri.**
1. Simpan `approvalId` dari jawaban; `appr_request_get` memberi statusnya, dan `langkah_berikutnya` di jawabannya menyebut tool berikutnya beserta ID yang sudah diketahui (mis. STT yang sudah jadi -> `gr_get`, lalu `pi_create`).
2. Tanpa `approvalId`: `appr_requests_list` dengan `mine: true`; `sejak` untuk yang diajukan atau diputus sejak suatu tanggal. Yang masih menunggu orang (`Pending`, `NeedsCheck`) selalu di halaman pertama. Dengan `page` atau `limit` jawabannya `{ data, total, page, limit }`, tanpa keduanya larik 100 baris pertama.
3. Pengajuan yang disetujui tetapi gagal dijalankan tetap `Pending`: pengaju mendapat pemberitahuan berisi sebabnya, dan untuk `ai_tool:*` sebabnya juga ada di `payload.lastError`. Sampaikan sebabnya; jangan mengirim ulang panggilannya selama pengajuan itu masih menunggu, karena keduanya bisa disetujui. Bila isinya yang harus berubah (mis. stok opname sudah basi; pesannya menyebut barangnya dan stoknya dari berapa menjadi berapa), ganti pengajuannya (butir 5).
4. Pengajuan `ai_tool:*` yang diminta revisi sudah ditutup sebagai `Rejected` (pengajuan lama bisa masih `NeedsRevision`): perbaikannya adalah panggilan baru dengan `idempotencyKey` baru, dikirim satu kali. Sesudah ada panggilan lain ke tool yang sama, `langkah_berikutnya` tidak lagi menyebut tool itu, tetapi menunjuk permintaan atau data yang lebih baru untuk diperiksa.
5. **Mengganti:** kirim panggilan yang benar dengan argumen tambahan `menggantikan: <approvalId lama>`. Yang lama menjadi `Withdrawn` dan yang baru dibuat dalam satu transaksi. Bila yang lama sudah disetujui, sedang dijalankan, pernah dijalankan, atau sudah digantikan yang lain: `APPROVAL_NOT_REPLACEABLE`, tidak ada yang diajukan atau dijalankan. Bila panggilan barunya tidak perlu persetujuan, yang lama ditarik dulu lalu panggilannya dijalankan; bila panggilan itu ditolak, yang lama tetap tertutup dan jawabannya menyebutkannya, dan panggilan perbaikannya boleh memakai `menggantikan` yang sama. Lupa menyertakannya: kirim ulang panggilan yang sama dengan `idempotencyKey` yang sama plus `menggantikan`; yang lama ditutup dan tidak ada yang dijalankan lagi. Tool persetujuan sendiri (`appr_*`) tidak menerima `menggantikan` (400, tidak ada yang ditutup).
6. **Membatalkan:** `appr_withdraw`, untuk pengajuan sendiri yang `Pending` atau `NeedsRevision`, jenis apa pun. Tidak butuh `approval.decide`. PO kembali menjadi Draft biasa hanya bila tidak ada pengajuan lain yang masih menunggu untuknya; mengajukan PO (`po_submit`) menutup pengajuan lama PO itu, jadi hanya satu yang menunggu.
7. **Yang sama persis:** permintaan `ai_tool:*` dengan tool dan argumen yang sama dalam 10 menit dijawab dengan yang sudah ada (`sudah_diajukan: true`, `approvalId` lama). Bila pengguna memang ingin dua transaksi yang sama, kirim dengan `memangKembar: true`. Persetujuan dokumen dan panggilan yang langsung dijalankan tidak diperiksa.
8. **Kedaluwarsa:** `ai_tool:*` yang tidak diputus sampai `berlaku_sampai` (7 hari) menjadi `Expired` dan pengajunya diberi tahu; sesudah waktu itu menyetujuinya ditolak (409). Bila `alasan` atau `notes` menyebut permintaannya sudah dijalankan, jangan mengajukannya lagi. Persetujuan dokumen tidak pernah kedaluwarsa.
5. Bukti pendukung (foto nota, PDF) bisa dilampirkan pengaju selama pengajuannya `Pending` atau `NeedsRevision`: `att_upload` / `att_upload_link` dengan `referenceType` `approval_request` dan `referenceId` = `approvalId`. Pemutus melihatnya di layar Persetujuan; sesudah disetujui berkasnya pindah ke dokumennya, atau ke pengajuan dokumennya bila permintaan AIRA diteruskan ke sana. Pengajuan yang dibuat dengan `appr_request_create` untuk dokumen yang sudah ada: berkasnya pindah hanya bila pengajunya berhak mengubah dokumen itu; bila tidak, tetap di pengajuannya.

**Siapa yang boleh memutus (E7-R2).** Satu pemeriksaan untuk web, Telegram, dan AIRA, dijalankan sebelum apa pun:
- aktor aktif, punya izin modul `approvals` (edit) dan capability `approval.decide`; bila tidak: 403 `APPROVAL_NOT_PERMITTED`;
- aktor bukan pembuat jadwal yang mengajukannya (pengaju "AIRA Otomatis"): 403 `APPROVAL_SCHEDULE_OWNER`, juga untuk super-admin dengan alasan; ia tetap boleh menolaknya;
- aktor bukan pengaju pengajuan itu, termasuk permintaan AIRA (`ai_tool:*`) milik pemilik akun AIRA sendiri: 403 `APPROVAL_SELF_DECISION`. Super-admin boleh memutus pengajuannya sendiri hanya dengan `notes` berisi alasan minimal 10 karakter; alasannya dicatat di jejak audit (aksi `APPROVAL_SELF_DECISION`);
- peran aktor sama dengan `requiredRole` pengajuan, atau aktor super-admin: bila tidak, 403 `APPROVAL_ROLE_REQUIRED`. `requiredRole` dicatat saat pengajuan dibuat atau diajukan ulang, dari aturan aktif yang cocok; pengajuan tanpa catatan (lama, atau tidak ada aturan saat dibuat) memakai aturan aktif saat diputus.
Jangan mencoba memutus pengajuan milik pengguna yang sedang dilayani; beri tahu bahwa pemutus lain diperlukan.

**Aturan persetujuan (`ApprovalRule`).** `documentType` + `minAmount` + `requiredRole`. Dipakai oleh `appr_check` dan `appr_request_create` (jalur generik), serta tahap direktur Pengajuan Pembayaran (documentType `PaymentRequest`; aturan aktif dengan `minAmount` tertinggi yang ≤ total menang). Aturan juga menentukan peran yang boleh memutus pengajuan tipe itu (lihat di atas), untuk semua tipe di tabel atas, `PaymentRequest`, dan `AiraRequest`. Mengelola aturan butuh capability `approval.manage_rules` (bawaan hanya Admin).

**Aturan untuk permintaan AIRA (`AiraRequest`).** Berlaku untuk semua permintaan `ai_tool:*` yang menunggu, apa pun dokumennya; aturan `PurchaseInvoice` tidak mengenai `ai_tool:pi_create`. Tanpa aturan ini siapa pun yang berhak memutus boleh memutusnya. Aturan ini hanya menentukan siapa yang memutus: panggilan yang berjalan langsung (level Langsung, langkah draft) tidak membuat permintaan, jadi tidak terkena, dan aturan ini tidak membuat panggilan apa pun menunggu.

| `amountState` | Aturan yang dipakai |
|---|---|
| `rupiah` | `minAmount` tertinggi yang ≤ `amount`, yaitu total di permintaannya |
| `tanpa_nilai` | aturan dengan `minAmount` 0; bila tidak ada, siapa pun yang berhak memutus |
| `tidak_diketahui`, atau kosong pada permintaan lama | aturan dengan `minAmount` tertinggi yang aktif: nilai yang tidak diketahui bukan Rp 0 |

Total itu bukan nilai barangnya: Invoice Penjualan dihitung sesudah `potongan`, penerimaan barang dengan `lockedUnitCost` yang ditulis di permintaan. Total yang kecil bisa menyangkut stok yang bernilai besar, jadi batas nominal tidak menjaga nilai barang; bila itu yang ingin dijaga, pakai satu aturan dengan `minAmount` 0.

Permintaan yang sudah menunggu saat aturannya dibuat ikut aturan itu ketika diputus, juga di Telegram. Aturan lama berjenis `ai_tool:<nama>` (versi 4.2.x masih menerimanya) tetap berlaku untuk tool itu dan didahulukan; aturan seperti itu tidak bisa dibuat lagi, hanya dinonaktifkan atau dihapus.

Mengelolanya: `appr_rule_create`, `appr_rule_update`, `appr_rule_delete` (capability `approval.manage_rules`). Pengajuan yang menunggu tetap memakai peran yang dicatat saat dibuat atau diajukan ulang, walau aturannya kemudian diubah atau dihapus. Pengajuan yang waktu itu tidak cocok dengan aturan mana pun tidak punya catatan peran dan mengikuti aturan yang aktif saat diputus, jadi aturan baru bisa mengubah siapa yang boleh memutusnya.

**Penanda status dokumen.** `appr_pending` (documentType ubah + documentId) menjawab apakah dokumen punya pengajuan perubahan Pending, dipakai untuk badge dan mengunci tombol ubah. Hanya satu pengajuan Pending per target (409 bila ganda).

### Aturan posting

`appr_approve` sendiri tidak punya jurnal tetap; efeknya mengikuti dokumen yang dieksekusi:
- Invoice Pembelian dari STT: DR Hutang Belum Tagih (akun sistem `ACCRUED_PAYABLE`, bawaan 2.2.3) / CR Hutang Usaha 2.1.1; selisih harga ke Persediaan untuk barang yang masih di stok dan ke Selisih Harga Pembelian 5.11 untuk yang sudah keluar; stok tidak dibuat ulang. Baris jasa/biaya tanpa STT: DR akun barisnya sendiri. Tanpa STT tidak ada yang didebit ke Persediaan.
- Produksi: stok bahan keluar dan hasil masuk dengan HPP rata-rata; tanpa jurnal penjualan. Hasil yang dinilai di bawah HPP hitungan memakai aturan `ProductionRunHpp`, menurut selisihnya.
- Retur penjualan: mutasi stok dengan HPP, dan untuk retur Invoice jurnal piutangnya.
- Surat Jalan tanpa ditagih atau stok minus: stok keluar dan jurnal HPP atau bebannya.
- Tutup sisa Surat Jalan: PPN sisa yang tidak ditagih; kurang diterima tidak punya jurnal. Nilai pengajuannya (layar Persetujuan dan ringkasan AIRA sama) = nilai sisa + PPN-nya, yang dilepas; buka kembali bernilai PPN yang dibalik.
- Stok opname: selisihnya masuk atau keluar persediaan, dengan jurnal menurut batas susut wajar.
- PO, `appr_reject`, `appr_request_revision`, `appr_resubmit`, `appr_request_create`, dan semua tool aturan: tidak ada efek jurnal/stok.

Untuk produksi yang berasal dari draft (`production_run_drafts`): approve membuat run dan menandai draft Posted; reject atau minta-revisi mengembalikan draft ke Draft dengan catatan (`lastError`) dan pengajuan menjadi Rejected.

### Persetujuan

- Tanpa `approval.view_all` hanya pengajuan milik sendiri yang terlihat; pengajuan orang lain dijawab 404.
- Modul RBAC `approvals` (view/edit) menjadi syarat semua endpoint di mount ini. Akibatnya Viewer tidak bisa memanggil endpoint apa pun di sini.
- Menambah aksi finansial baru pada dokumen yang sudah ada harus melewati `needsApproval` dan tipe perubahan baru, bukan hanya `requireCap`.
- "Minta Revisi" bisa untuk semua tipe. Yang tidak punya pengajuan ulang (tipe perubahan, `SalesReturn`, `DeliveryOrder`, `SalesInvoiceCloseRemainder`, `DeliveryOrderCloseRemainder`, `StockOpname`, `ai_tool:*`) ditutup sebagai Rejected supaya tidak menunggu selamanya. Pengajuan lama jenis itu yang masih `NeedsRevision` juga tidak bisa diajukan ulang: buat yang baru.
- Pengajuan dari agen (MCP) bertipe `ai_tool:<nama>`: payload `{tool,args,handler,confirm,actor,via:'mcp'}`. Saat disetujui, panggilan tersimpan dijalankan lewat handler aslinya sebagai **pengaju** (RBAC + gate normal + jejak audit `via=mcp`); bila handler menolak, pengajuan kembali Pending dengan `payload.lastError` dan pengajunya diberi tahu. Bila definisi tool-nya berubah sejak diajukan (`AIRA_TOOL_CHANGED`), tidak ada yang dijalankan: tolak, lalu pengaju mengajukan ulang. Permintaan yang ternyata sudah tercatat di percobaan sebelumnya langsung Approved dengan dokumen itu. Ditolak = tidak ada efek.
- Isi pengajuan `ai_tool:*` diringkas server saat diajukan (`payload.summary`): judul, pihak, tanggal, baris, total, efek stok, dokumen rujukan, `peringatan`. Yang ditulis agen terpisah di `teksAgen` dan `teks` per baris; itu bukan pernyataan Entaris. `amountState`: `rupiah` (nilainya di `amount`), `tanpa_nilai` (Surat Jalan penjualan, data master; Surat Jalan barang tanpa ditagih memakai perkiraan nilai barangnya), `tidak_diketahui` (tidak ada tombol di Telegram; baca isinya di layar). Argumen yang tidak dinyatakan ringkasannya tetap disebut di `kolom` atau `teksAgen`. `tanggal` adalah tanggal dokumennya nanti; bila argumennya bukan YYYY-MM-DD sehingga bisa terbaca lain, nilainya `tidak_diketahui`. Baris Invoice Penjualan menyebut akun pendapatannya (`akun`), dengan peringatan bila agen memilih akun selain bawaannya. Nama dan rekening penerima Pengajuan Pembayaran ada di `penerima`, dan nomor rekening yang bukan angka saja juga di `rekeningKetikan`; Telegram hanya menunjuk ke layar dan memperingatkan bila namanya bukan nama Supplier atau karyawannya. Pengajuan lama tidak punya kolom ini.
- 409 `REQUEST_CONTENT_CHANGED` saat menyetujui `kas_draft_posting`, `prod_draft_post`, `payreq_pay`, atau `gr_create` dengan baris tanpa harga: draft atau Pengajuan Pembayaran yang ditunjuk, harga PO, tarif standar biaya, atau rata-rata stoknya berubah sejak diajukan (termasuk harga yang baru ada sesudahnya; selisih pembulatan tidak dihitung). Tidak ada yang dijalankan dan pengajuan tetap Pending. Tolak, lalu ajukan lagi; jangan mengubah draft atau harga PO selagi permintaannya menunggu.
- Kode yang sama berlaku untuk permintaan lain yang isinya berubah selagi menunggu: `recon_complete` (baris rekening koran atau pencocokannya berubah), `rec_execute` (isi template atau jatuh temponya berubah, atau templatnya dinonaktifkan), `rec_update` (jadwal templatnya berubah), semua tool pembatalan (nilai, tanggal, pihak, barang, atau gudang dokumennya berubah, atau sudah dibatalkan), `opn_create`, `opn_draft_post`, dan `inv_mov_create` keluar (rata-rata stok berubah), retur, uang muka, jaminan, dan aset tetap. Ajukan lagi sesudah perubahannya selesai. Draft opname yang diubah sesudah diajukan dijawab `OPNAME_DRAFT_CHANGED` dengan daftar perubahannya: tidak ada yang diposting; ajukan versi yang baru dengan `menggantikan`.
- Yang tetap `tidak_diketahui`: `prod_run_update` dan `inv_mov_update` menjadi stok keluar (nilainya baru ada sesudah yang lama dibalik; barisnya tetap ditampilkan), pendaftaran aset dengan `closedMonths: ARREARS`, rekonsiliasi yang masih selisih, dan tool yang mengatur pembukuan.
- Asal pengajuan dicatat server dari sesinya: `via` (`mcp` = lewat AIRA; kosong = dari layar), `mcpTokenId`, `mcpTool`, `channel`, `ref`. Diajukan ulang = asalnya mengikuti sesi yang mengirim ulang. Tidak bisa diisi dari argumen.
- `originWarnings` pada pengajuan yang menunggu menyebut apa yang berubah sejak diajukan lewat AIRA: `aira_mati`, `token_dicabut`, `tool_mati`, `pengaju_nonaktif`, `akses_dicabut`, `baca_saja`. Pengajuan tetap bisa disetujui, kecuali `originHeld` true (pengaman Admin menyala): `appr_approve` dijawab 409 `AIRA_REQUEST_HELD`, `appr_reject` tetap bisa.
- Untuk peran tanpa `approval.bypass`, `pi_create`, `pi_revise_price`, `sret_create`, `pret_create`, `prod_draft_post`, `prod_run_update`, `si_close_remainder`, `do_close_remainder`, dan `do_reopen_remainder` tidak membuat `ai_tool:*`: panggilannya langsung mengajukan persetujuan dokumennya, satu kali. Jawabannya `status: 202` dengan `diteruskan_ke_persetujuan: true` dan `approvalId`; dokumennya belum ada sampai permintaan itu disetujui (`appr_request_get` untuk melihat hasilnya). `ai_tool:do_create` stok minus atau barang tanpa ditagih, `ai_tool:opn_create`, dan `ai_tool:opn_draft_post` yang disetujui juga diteruskan ke persetujuan dokumennya bila pengajunya tidak punya `approval.bypass`: `payload.result.approvalId` menunjuk permintaannya.
- 409 `AIRA_PENDING_LIMIT` (hanya bila Admin menyalakan pengamannya): orang ini sudah punya 20 permintaan lewat AIRA yang menunggu. Tidak ada yang diajukan; tunggu sampai ada yang diputus.
- `confirmMode: "self"` pada pengajuan `ai_tool:*` (hanya bila Admin menyalakan pengamannya): pengajunya sendiri yang menjalankannya, dengan tombol Jalankan (menu Persetujuan, kartu di panel chat, atau Telegram pribadinya), sampai `expiresAt`. Tidak bisa diputus lewat tool mana pun (403 `APPROVAL_HUMAN_ONLY`). Lewat `expiresAt` statusnya tetap `Pending` tetapi tidak bisa dijalankan lagi: ajukan ulang bila masih diperlukan, sesudah memeriksa statusnya memang belum `Approved` atau `NeedsCheck` dan, bila ada `payload.lastError`, datanya memang belum tercatat. Bila aturan `AiraRequest` meminta peran lain, permintaannya sejak awal menjadi permintaan biasa yang diputus peran itu di Entaris (`ditahan_oleh: "konfirmasi_sendiri"`); bila aturannya baru dibuat sesudah permintaan, tombolnya menjawab 403 `APPROVAL_ROLE_REQUIRED`, permintaan itu berakhir saat itu juga (`expiresAt`), dan panggilannya diajukan lagi dengan `idempotencyKey` baru.

### Pemegang hak

Bawaan pabrik. Admin bisa memberikannya ke peran lain di Pengaturan, jadi yang berlaku untuk pengguna ini ada di `whoami`.

| Capability | Hak | Pemegang bawaan |
| --- | --- | --- |
| `doc.cancel` | Batalkan / finalisasi dokumen (batal, hapus posting, selesaikan stok opname, tutup buku) | Admin, Accountant |
| `approval.decide` | Putuskan pengajuan orang lain (setujui/tolak/minta revisi), sesuai peran penyetuju di aturan persetujuan | Admin |
| `approval.manage_rules` | Kelola aturan persetujuan (tipe dokumen, nilai minimum, peran penyetuju) | Admin |
| `approval.bypass` | Lewati antrian persetujuan (pengajuan langsung diproses) | Admin |
| `approval.view_all` | Lihat semua pengajuan (bukan hanya milik sendiri) | Admin |
| `inventory.negative_stock` | Mengizinkan stok minus | Admin |
| `rbac.manage` | Kelola Peran & Hak Akses | Admin |
| `period.lock` | Kunci / buka kunci periode bulanan | Admin |
| `journal.control` | Jurnal manual ke akun kontrol (piutang, hutang, persediaan, PPN, hutang belum ditagih, aset tetap, akumulasi penyusutan) | Admin |
| `production.cost_adhoc` | Biaya produksi di luar standar (baris biaya tanpa standar; buat atau ubah standar biaya) | Admin |
| `production.hpp_override` | Ubah HPP produksi (HPP manual atau harga hasil diketik, paling tinggi sebesar hitungan sistem) | Admin |
| `deposit.refund` | Refund uang muka (kas dikembalikan ke Customer atau dari Supplier) | Admin, Accountant |

### Jebakan umum

- **Approve = posting nyata.** Periksa `appr_request_get` (payload dan comparison) sebelum `appr_approve`; kegagalan eksekusi (stok kurang, periode tertutup) mengembalikan 400 dan pengajuan tetap Pending.
- **`appr_request_revision` pada produksi dari draft** menghasilkan status Rejected, bukan NeedsRevision, karena draft yang dikembalikan menjadi sumber perbaikan.
- **`appr_rule_update`** hanya mengubah field yang dikirim. Pengajuan yang sudah menunggu tetap memakai `requiredRole` yang dicatat saat dibuat.
- **Memutus pengajuan sendiri** ditolak 403 `APPROVAL_SELF_DECISION`; jangan mengulang dengan alasan buatan, minta pemutus lain.
- **`appr_request_create`** hanya membuat pengajuan jika ada aturan aktif yang cocok (jika tidak: `required:false`); ia tidak membawa payload dokumen. Kirim `documentId`: nomor dan nominalnya lalu dibaca server dari dokumen itu, bukan dari argumen, juga untuk mencocokkan aturan. Bila pengaju tidak boleh membuka dokumennya, pengajuan tetap dibuat dan `documentNumber` serta `amount` di jawabannya null. Tanpa dokumen yang ada, angka dari argumen dipakai dan persetujuannya tidak mengubah apa pun. Tipe `ai_tool:*` dan `AiraRequest` ditolak (400 `APPROVAL_TYPE_NOT_ALLOWED`): permintaan AIRA hanya lahir dari panggilan tool-nya. Jalur normal dibuat otomatis dari endpoint dokumen.
- **`GET /approvals/check`** hanya menjawab apakah aturan ada; gerbang sebenarnya ditentukan peran pengaju, bukan nominal (kecuali `PurchaseOrder`; `DeliveryOrder` hanya saat stok minus atau barang tanpa ditagih; produksi yang dinilai di bawah HPP hitungan memakai aturan `ProductionRunHpp`).
- **Aturan persetujuan adalah kontrol internal**; mengubahnya melonggarkan atau mengetatkan persetujuan semua dokumen/pengajuan berikutnya. Diklasifikasi critical.

### Peta istilah

| Istilah bisnis | Kode / field |
|----------------|--------------|
| pengajuan | `ApprovalRequest` (`documentType`, `documentId`, `documentNumber`, `amount`, `payload`) |
| Menunggu persetujuan | status `Pending` |
| Disetujui / Ditolak | `Approved` / `Rejected` |
| Perlu revisi | `NeedsRevision` |
| Minta Revisi | tipe `ProductionRunEdit`, `PurchaseInvoiceRevisePrice`, `SalesInvoiceCloseRemainder`, `DeliveryOrderCloseRemainder` |
| Perbandingan sebelum/sesudah | `comparison`, kunci `_before` pada payload |
| Aturan persetujuan | `ApprovalRule` (`minAmount`, `requiredRole`, `isActive`) |
| Lewati antrian | capability `approval.bypass` |
| Lihat semua pengajuan | capability `approval.view_all` |
| Putuskan pengajuan | capability `approval.decide` |
| Kelola aturan persetujuan | capability `approval.manage_rules` |
| Peran penyetuju pengajuan | `ApprovalRequest.requiredRole` |
| Draft produksi | `production_run_drafts`, `DPR-YYYYMM-NNNN` |
| STT | Surat Terima Timbang / Bukti Penerimaan Barang (`GoodsReceipt`) |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`appr_approve`](#appr_approve) | critical | tidak | `POST /api/approvals/requests/:id/approve` |
| [`appr_check`](#appr_check) | read | - | `GET /api/approvals/check` |
| [`appr_pending`](#appr_pending) | read | - | `GET /api/approvals/pending` |
| [`appr_reject`](#appr_reject) | critical | tidak | `POST /api/approvals/requests/:id/reject` |
| [`appr_request_context`](#appr_request_context) | read | - | `GET /api/approvals/requests/:id/context` |
| [`appr_request_create`](#appr_request_create) | write | ya | `POST /api/approvals/requests` |
| [`appr_request_get`](#appr_request_get) | read | - | `GET /api/approvals/requests/:id` |
| [`appr_request_revision`](#appr_request_revision) | critical | tidak | `POST /api/approvals/requests/:id/request-revision` |
| [`appr_requests_list`](#appr_requests_list) | read | - | `GET /api/approvals/requests` |
| [`appr_resubmit`](#appr_resubmit) | write | ya | `PUT /api/approvals/requests/:id/resubmit` |
| [`appr_rule_create`](#appr_rule_create) | critical | tidak | `POST /api/approvals/rules` |
| [`appr_rule_delete`](#appr_rule_delete) | critical | tidak | `DELETE /api/approvals/rules/:id` |
| [`appr_rule_update`](#appr_rule_update) | critical | tidak | `PUT /api/approvals/rules/:id` |
| [`appr_rules_list`](#appr_rules_list) | read | - | `GET /api/approvals/rules` |
| [`appr_withdraw`](#appr_withdraw) | write | ya | `POST /api/approvals/requests/:id/withdraw` |

## Rincian tool

### appr_approve

**Ringkasan:** Menyetujui pengajuan Pending dan MENJALANKAN dokumennya dari payload dengan pengaju sebagai pembuat: dokumen baru dibuat saat ini (approve-before-effect). Catatan (notes) opsional, kecuali Invoice Pembelian yang melanggar aturan lunak pencocokan (appr_request_context: piMatch.noteRequired): notes wajib minimal 10 karakter dan menjadi matchOverrideReason Invoice. Produksi dengan HPP di bawah hitungan sistem hanya bisa disetujui Super Admin atau peran di aturan ProductionRunHpp.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.decide`)
- **Handler:** `POST /api/approvals/requests/:id/approve` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `notes` | body | `string` | tidak | Catatan persetujuan. Wajib (minimal 10 karakter) bila pengajuan PurchaseInvoice melanggar aturan lunak pencocokan (piMatch.noteRequired di appr_request_context); menjadi matchOverrideReason Invoice. Juga wajib (minimal 10 karakter) sebagai alasan bila super-admin menyetujui pengajuannya sendiri. |

**Contoh pemanggilan**

```json
{
  "tool": "appr_approve",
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
  "confirm": "Setujui pengajuan <id> dan jalankan dokumennya"
}
```

**Isi hasil:** { ok, status: "Approved", docNumber, documentType }.

**Efek pembukuan/stok:** Tergantung documentType: PurchaseInvoice → Invoice Pembelian dibuat+posting seperti pi_create (CR Hutang Usaha 2.1.1; baris tertaut STT: DR Hutang Belum Tagih (akun sistem ACCRUED_PAYABLE, bawaan 2.2.3) @ biaya STT, selisih harga ke Persediaan untuk barang yang masih di stok dan ke Selisih Harga Pembelian 5.11 untuk yang sudah keluar, tidak pernah ke HPP; baris jasa/biaya tanpa barang dan tanpa STT: DR akun barisnya, beban atau biaya dibayar dimuka; baris isLandedCost dan biayaLain tanpa akun disebar ke baris STT menurut DPP; tidak ada yang jatuh ke Persediaan tanpa STT); ProductionRun → produksi diposting (stok bahan keluar, stok hasil masuk, HPP rata-rata/HPP); SalesReturn → retur (stok masuk + pembalikan penjualan/HPP); DeliveryOrder → Surat Jalan (stok keluar dan jurnal HPP atau beban menurut jenisnya); DeliveryOrderCloseRemainder → sisa Surat Jalan ditutup atau dibuka lagi (ditolak DO_REST_AMOUNT_CHANGED bila PPN-nya berubah); StockOpname → opname diposting seperti opn_create (ditolak bila stok sistemnya sudah berubah); PurchaseReturn → retur pembelian diposting seperti pret_create (stok keluar rata-rata, JV-RB: DR Hutang Usaha/Uang Muka Pembelian atau Hutang Belum Ditagih / CR Persediaan, selisih ke 5.11; nilai dihitung ulang dari sumbernya saat disetujui); PurchaseOrder → status Draft→Submitted tanpa jurnal; ProductionRunEdit / PurchaseInvoiceRevisePrice → ubah/revisi dieksekusi (koreksi stok/jurnal); SalesInvoiceCloseRemainder → tutup sisa seperti si_close_remainder sebesar sisa tagihan yang disimpan saat pengajuan (ditolak AR_ADJUSTMENT_AMOUNT_CHANGED bila sisa tagihan berubah). Tipe ai_tool:<nama> (permintaan agen via MCP) → panggilan tersimpan dijalankan sebagai PENGAJU lewat handler aslinya (efek = efek tool tersebut; bila handler menolak dengan pasti (4xx), pengajuan kembali Pending; bila eksekusi terputus tanpa jawaban pasti (timeout, jaringan, 5xx, klaim Idempotency-Key yang masih berjalan atau terputus restart), pengajuan menjadi NeedsCheck dan bisa saja sudah tercatat).

**Teks konfirmasi:** Setujui pengajuan[ {id}] dan jalankan dokumennya

**Prasyarat**

- Capability approval.decide dan izin modul approvals (edit).
- Bukan pengaju pengajuan itu (kecuali super-admin dengan alasan minimal 10 karakter di notes), dan peran aktor = requiredRole pengajuan (atau aturan aktif yang cocok bila kosong) atau super-admin.
- Pengajuan berstatus Pending (diklaim atomik: dua keputusan bersamaan tidak pernah sama-sama dijalankan).

**Error umum**

- 403 APPROVAL_SCHEDULE_OWNER: pengajuan ini berasal dari jadwal yang tokennya dibuat aktor (pengaju AIRA Otomatis); harus disetujui orang lain, juga bila aktor super-admin. Menolaknya boleh
- 403 APPROVAL_SELF_DECISION: pengajuan ini diajukan oleh aktor sendiri (termasuk permintaan AIRA milik pemilik akun AIRA); minta pemutus lain. Super-admin boleh memutus pengajuannya sendiri hanya dengan notes berisi alasan minimal 10 karakter, yang dicatat di jejak audit; pengajuan tetap Pending
- 403 APPROVAL_ROLE_REQUIRED: aturan persetujuan mewajibkan peran penyetuju lain (requiredRole dicatat saat pengajuan dibuat/diajukan ulang); minta pemegang peran itu atau super-admin, pengajuan tetap Pending
- 403 APPROVAL_NOT_PERMITTED: aktor tidak aktif atau tidak punya izin modul approvals (edit) dan capability approval.decide
- 409 STALE_STATUS: pengajuan sudah diproses orang lain (disetujui/ditolak/diminta revisi lebih dulu); tidak ada efek, muat ulang pengajuan
- 409 APPROVAL_BUSY: pengajuan sedang diproses keputusan lain; coba lagi sebentar lagi
- 409 AIRA_NEEDS_CHECK: eksekusi permintaan AIRA (ai_tool:*) terputus tanpa jawaban pasti dan mungkin sudah tercatat; pengajuan menjadi Perlu Cek (NeedsCheck), tidak bisa disetujui/ditolak lagi dan diputus manusia lewat UI Persetujuan (resolve-check: sudah/belum tercatat); jangan mengulang persetujuan
- 400: Pengajuan sudah diproses (tanpa code; hanya pengajuan ai_tool:* yang kalah klaim dari persetujuan bersamaan, belum memakai STALE_STATUS); tidak ada efek, muat ulang pengajuan
- 400: gagal eksekusi dokumen (mis. stok tidak cukup, periode ditutup)
- 400 PERIOD_CLOSED: eksekusi ditolak karena tahun buku tertutup; pengajuan tetap Pending
- 400 PI_MATCH_APPROVAL_NOTE_REQUIRED: Invoice Pembelian melanggar aturan lunak pencocokan (harga di atas PO + 2% atau over-billing baris PO) dan notes kosong atau kurang dari 10 karakter; ulangi dengan notes berisi alasan, pengajuan tetap Pending
- 400 PERIOD_LOCKED: eksekusi ditolak karena tanggal dokumen ada di periode yang dikunci; pengajuan tetap Pending
- 400 JOURNAL_ALREADY_REVERSED: eksekusi ProductionRunEdit ditolak karena salah satu jurnal run sudah dibalik dengan jurnal lain; periksa/batalkan jurnal pembaliknya dulu, pengajuan tetap Pending
- 400 MOVEMENT_SOURCE_BATCH_INVALID: eksekusi ProductionRun/ProductionRunEdit ditolak karena batch sumber input ke-N tidak ditemukan, milik item lain, sudah dibatalkan, atau bukan stok masuk; minta pengaju memilih batch masuk aktif item yang sama, pengajuan tetap Pending
- 400 ACCOUNT_INACTIVE / ACCOUNT_GROUP: eksekusi ProductionRun/ProductionRunEdit ditolak karena akun persediaan item (atau akun INVENTORY bawaan), akun COGS, akun PRODUCTION_CONVERSION, atau akun PRODUCTION_VARIANCE yang dipakai jurnal tidak aktif atau akun grup; aktifkan akun, ganti akun item, atau petakan peran ke akun detail di Akun Sistem, pengajuan tetap Pending
- 400 PRODUCTION_OUTPUT_USED: eksekusi ProductionRunEdit ditolak karena output run itu sudah dipilih sebagai batch dokumen lain yang aktif (pesan menyebut nomornya); batalkan dokumen itu dulu, pengajuan tetap Pending
- 409 TRUE_UP_PRE_BASELINE / TRUE_UP_UNEXPLAINED: eksekusi ProductionRunEdit ditolak karena koreksi nilai persediaan pembalikan run tidak bisa dihitung otomatis (mutasi dari sebelum buku nilai, atau riwayat stok tidak menjelaskan stoknya); koreksi lewat jurnal manual akuntan, pengajuan tetap Pending
- 409 REVERSAL_NEEDS_TRUE_UP: eksekusi ProductionRunEdit ditolak karena penyelesaian HPP menyusul lama (antrean COGS backfill) yang dipicu run itu tidak bisa dibalik otomatis; koreksi lewat jurnal akuntan, pengajuan tetap Pending
- 400 PRODUCTION_COST_STANDARD_INVALID: eksekusi ProductionRun/ProductionRunEdit ditolak karena standar biaya di baris biaya sudah tidak aktif, pindah gudang, atau tidak cocok item run; minta pengaju memperbaiki baris biaya, pengajuan tetap Pending
- 403 PRODUCTION_COST_ADHOC_FORBIDDEN: eksekusi ProductionRun/ProductionRunEdit dengan baris biaya tanpa standar (ad-hoc) butuh capability production.cost_adhoc pada PENYETUJU (bukan pengaju); pengajuan tetap Pending
- 400 PRODUCTION_HPP_ABOVE_COST / PRODUCTION_PRICE_ABOVE_COST / PRODUCTION_NRV_ABOVE_COST / PRODUCTION_HPP_REASON_REQUIRED: eksekusi ProductionRun/ProductionRunEdit ditolak karena HPP manual, harga output utama, atau NRV produk samping melebihi biaya, atau tanpa alasan; pengajuan tetap Pending
- 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: eksekusi ProductionRun/ProductionRunEdit dengan HPP manual atau harga output utama diketik butuh capability production.hpp_override pada PENYETUJU (bukan pengaju); pengajuan tetap Pending
- 400 HPP_VARIANCE_CHANGED: selisih HPP membesar sejak diajukan; tolak, lalu pengaju mengirim lagi
- 400 HPP_APPROVAL_REQUIRED: HPP di bawah hitungan sistem butuh peran penyetujunya
- 400 DO_REST_AMOUNT_CHANGED: PPN sisa Surat Jalan berubah sejak diajukan; tolak lalu ajukan lagi

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_reject`](#appr_reject), [`appr_request_revision`](#appr_request_revision)

### appr_check

**Ringkasan:** Mengecek apakah dokumen bertipe documentType dengan nominal amount memerlukan persetujuan, berdasarkan aturan aktif dengan ambang tertinggi yang terpenuhi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Handler:** `GET /api/approvals/check` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `documentType` | query | `string` | ya | Tipe dokumen (mis. PurchaseInvoice, PaymentRequest). |
| `amount` | query | `number` | ya | Nominal dokumen. |

**Contoh pemanggilan**

```json
{
  "tool": "appr_check",
  "args": {
    "documentType": "<documentType>",
    "amount": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ required: boolean, rule }.>"
}
```

**Isi hasil:** { required: boolean, rule }.

**Tool terkait:** [`appr_rules_list`](#appr_rules_list)

### appr_pending

**Ringkasan:** Memeriksa apakah sebuah dokumen sedang punya pengajuan perubahan yang Pending (untuk badge "Menunggu persetujuan" dan mengunci tombol ubah). Hanya untuk tipe perubahan ProductionRunEdit, PurchaseInvoiceRevisePrice, SalesInvoiceCloseRemainder, atau DeliveryOrderCloseRemainder.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Handler:** `GET /api/approvals/pending` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `documentType` | query | enum: `ProductionRunEdit`, `PurchaseInvoiceRevisePrice`, `SalesInvoiceCloseRemainder`, `DeliveryOrderCloseRemainder` | ya | Jenis pengajuan perubahan. |
| `documentId` | query | `string` | ya | ID dokumen target (produksi, Invoice Pembelian, Invoice Penjualan, atau Surat Jalan). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_pending",
  "args": {
    "documentType": "ProductionRunEdit",
    "documentId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ pending: { id, createdAt } | null }.>"
}
```

**Isi hasil:** { pending: { id, createdAt } | null }.

**Error umum**

- 400: documentType/documentId tidak valid

**Tool terkait:** [`appr_requests_list`](#appr_requests_list)

### appr_reject

**Ringkasan:** Menolak pengajuan Pending (status Rejected, final). Dokumen tidak dibuat. Untuk produksi dari draft, draft dikembalikan ke status Draft dengan catatan; PO kembali ke Draft. Pengaju diberi notifikasi.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.decide`)
- **Handler:** `POST /api/approvals/requests/:id/reject` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `notes` | body | `string` | tidak | Alasan penolakan (sangat disarankan). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_reject",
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
  "confirm": "Tolak pengajuan <id>"
}
```

**Isi hasil:** { ok, status: "Rejected", alreadyRan: true + message bila permintaan AIRA itu sudah pernah dijalankan }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (dokumen tidak pernah dibuat).

**Teks konfirmasi:** Tolak pengajuan[ {id}]

**Prasyarat**

- Capability approval.decide dan izin modul approvals (edit).
- Bukan pengaju pengajuan itu (kecuali super-admin dengan alasan minimal 10 karakter di notes), dan peran aktor = requiredRole pengajuan (atau aturan aktif yang cocok bila kosong) atau super-admin.
- Pengajuan berstatus Pending.

**Error umum**

- 403 APPROVAL_SELF_DECISION: pengajuan ini diajukan oleh aktor sendiri (termasuk permintaan AIRA milik pemilik akun AIRA); minta pemutus lain. Super-admin boleh memutus pengajuannya sendiri hanya dengan notes berisi alasan minimal 10 karakter, yang dicatat di jejak audit; pengajuan tetap Pending
- 403 APPROVAL_ROLE_REQUIRED: aturan persetujuan mewajibkan peran penyetuju lain (requiredRole dicatat saat pengajuan dibuat/diajukan ulang); minta pemegang peran itu atau super-admin, pengajuan tetap Pending
- 403 APPROVAL_NOT_PERMITTED: aktor tidak aktif atau tidak punya izin modul approvals (edit) dan capability approval.decide
- 409 STALE_STATUS: pengajuan sudah diproses orang lain (disetujui/ditolak/diminta revisi lebih dulu); tidak ada efek, muat ulang pengajuan
- 409 APPROVAL_BUSY: pengajuan sedang diproses keputusan lain; coba lagi sebentar lagi

**Tool terkait:** [`appr_approve`](#appr_approve), [`appr_request_revision`](#appr_request_revision)

### appr_request_context

**Ringkasan:** Info pendukung dialog persetujuan: untuk Invoice Pembelian, STT sumber per baris (nomor, tanggal, mobil, sopir, harga terkunci) serta lampiran pengajuan dan lampiran STT. partyName = pihak pengajuan (juga untuk pengajuan atas dokumen yang sudah ada), null bila tidak ada atau tidak diketahui.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Handler:** `GET /api/approvals/requests/:id/context` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_request_context",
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
  "data": "<Daftar STT sumber per baris (sttLines: quantity, qtyInvoiced, qtyReturnedUnbilled, unbille>"
}
```

**Isi hasil:** Daftar STT sumber per baris (sttLines: quantity, qtyInvoiced, qtyReturnedUnbilled, unbilledQty = sisa belum ditagih, billingStatus, invoiceNumbers = Invoice aktif lain yang menagih baris itu; alreadyInvoiced terisi hanya bila baris sudah tidak punya sisa, artinya pengajuan ini akan ditolak PI_RECEIPT_LINE_BILLED) + lampiran terkait. Untuk Invoice Pembelian juga piTotals { subtotal, potonganItem, biayaLain, grandTotal, headerPotonganMismatch } dengan rumus posting (null untuk tipe lain atau payload tidak valid); headerPotonganMismatch=true berarti approve akan ditolak, minta revisi. accounts { [accountId]: { accountNumber, name } } untuk akun baris tanpa barang dan biayaLainAccountId. Untuk Invoice Pembelian dengan baris tertaut STT juga piMatch { match, variances, noteRequired, minNoteLength }: variances = pelanggaran aturan lunak (harga bersih di atas harga PO bersih + 2%, atau baris PO tertagih melebihi qty PO bersama Invoice aktif lain); noteRequired=true berarti appr_approve wajib membawa notes minimal minNoteLength karakter sebagai alasan (null tanpa baris tertaut STT).

**Tool terkait:** [`appr_request_get`](#appr_request_get)

### appr_request_create

**Ringkasan:** Membuat pengajuan generik untuk dokumen yang sudah ada (documentType, documentId, documentNumber, amount). Hanya dibuat bila ada aturan aktif yang cocok (jika tidak: required=false). Tidak ada payload dokumen; tidak menjalankan dokumen apa pun saat dibuat. Jalur utama (invoice pembelian, produksi, retur, Surat Jalan, stok opname) membuat pengajuan otomatis dari endpoint dokumennya.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `edit`)
- **Handler:** `POST /api/approvals/requests` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `documentType` | body | `string` | ya | Tipe dokumen. |
| `documentId` | body | `string` | tidak | ID dokumen. |
| `documentNumber` | body | `string` | tidak | Nomor dokumen. |
| `amount` | body | `number` | ya | Nominal dokumen untuk mencocokkan ambang aturan. |

**Contoh pemanggilan**

```json
{
  "tool": "appr_request_create",
  "args": {
    "documentType": "<documentType>",
    "amount": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ required: true, request } atau { required: false }.>"
}
```

**Isi hasil:** { required: true, request } atau { required: false }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; hanya antrian persetujuan berstatus Pending.

**Teks konfirmasi:** Ajukan persetujuan[ {documentType}][ senilai Rp {amount}]

**Error umum**

- 400: sudah ada permintaan persetujuan yang pending

**Tool terkait:** [`appr_check`](#appr_check), [`appr_requests_list`](#appr_requests_list)

### appr_request_get

**Ringkasan:** Detail satu pengajuan beserta payload dan objek comparison (sebelum/sesudah untuk tipe perubahan ProductionRunEdit, PurchaseInvoiceRevisePrice & SalesInvoiceCloseRemainder).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Catatan akses:** Pengajuan orang lain hanya terlihat bila punya capability approval.view_all (selain itu 404).
- **Handler:** `GET /api/approvals/requests/:id` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_request_get",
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
  "data": "<Pengajuan + comparison.>"
}
```

**Isi hasil:** Pengajuan + comparison.

**Error umum**

- 404: tidak ditemukan / bukan milik Anda

**Tool terkait:** [`appr_request_context`](#appr_request_context), [`appr_approve`](#appr_approve)

### appr_request_revision

**Ringkasan:** Meminta pengaju memperbaiki pengajuan; alasan (notes) WAJIB. Dokumen tidak dibuat. Invoice Pembelian, Retur Pembelian, Produksi, dan Purchase Order menjadi NeedsRevision dan bisa diajukan ulang. Jenis lain (permintaan AIRA, Retur Penjualan, Surat Jalan, perubahan produksi, revisi harga, tutup sisa, stok opname) tidak bisa diajukan ulang, jadi ditutup sebagai Rejected dengan alasannya dan pengaju membuat pengajuan baru (agen: panggil tool asalnya dengan idempotencyKey baru). Untuk produksi dari draft, draft dikembalikan ke Draft dan pengajuan menjadi Rejected.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.decide`)
- **Handler:** `POST /api/approvals/requests/:id/request-revision` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `notes` | body | `string` | ya | Alasan revisi (wajib). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_request_revision",
  "args": {
    "id": "<id>",
    "notes": "<notes>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Minta revisi pengajuan <id>"
}
```

**Isi hasil:** { ok, status: "NeedsRevision" | "Rejected" (produksi dari draft, atau jenis yang tidak bisa diajukan ulang), newRequestNeeded: true bila pengaju harus membuat pengajuan baru, dengan idempotencyKey baru; alreadyRan: true + message bila permintaan AIRA itu sudah pernah dijalankan dan tidak boleh diajukan lagi }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Minta revisi pengajuan[ {id}]

**Prasyarat**

- Capability approval.decide dan izin modul approvals (edit).
- Bukan pengaju pengajuan itu (kecuali super-admin dengan alasan minimal 10 karakter di notes), dan peran aktor = requiredRole pengajuan (atau aturan aktif yang cocok bila kosong) atau super-admin.
- Pengajuan berstatus Pending.

**Error umum**

- 403 APPROVAL_SELF_DECISION: pengajuan ini diajukan oleh aktor sendiri (termasuk permintaan AIRA milik pemilik akun AIRA); minta pemutus lain. Super-admin boleh memutus pengajuannya sendiri hanya dengan notes berisi alasan minimal 10 karakter, yang dicatat di jejak audit; pengajuan tetap Pending
- 403 APPROVAL_ROLE_REQUIRED: aturan persetujuan mewajibkan peran penyetuju lain (requiredRole dicatat saat pengajuan dibuat/diajukan ulang); minta pemegang peran itu atau super-admin, pengajuan tetap Pending
- 403 APPROVAL_NOT_PERMITTED: aktor tidak aktif atau tidak punya izin modul approvals (edit) dan capability approval.decide
- 400: Alasan revisi wajib diisi
- 409 STALE_STATUS: pengajuan sudah diproses orang lain (disetujui/ditolak/diminta revisi lebih dulu); tidak ada efek, muat ulang pengajuan
- 409 APPROVAL_BUSY: pengajuan sedang diproses keputusan lain; coba lagi sebentar lagi

**Tool terkait:** [`appr_resubmit`](#appr_resubmit), [`appr_approve`](#appr_approve)

### appr_requests_list

**Ringkasan:** Daftar pengajuan, maks 100 per halaman: yang menunggu orang (Pending, NeedsCheck) selalu di atas, lalu yang terbaru. Untuk menindaklanjuti pekerjaan sendiri pakai mine = true, dan sejak untuk yang diajukan atau diputus sejak tanggal itu. Filter status: Pending, Approved, Rejected, NeedsRevision, NeedsCheck (Perlu Cek: permintaan AIRA yang eksekusinya terputus tanpa jawaban pasti, diputus manusia lewat UI Persetujuan), Executing (permintaan AIRA yang sedang dijalankan), Withdrawn (ditarik atau diganti pengajunya), Expired (permintaan AIRA yang 7 hari tidak diputus). Pengajuan dokumen yang butuh persetujuan (jenisnya ada di dokumen_tool toolset persetujuan) dan permintaan AIRA (ai_tool:<nama>).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Catatan akses:** Tanpa capability approval.view_all hanya pengajuan milik sendiri; dengan capability (Admin) semua antrian.
- **Handler:** `GET /api/approvals/requests` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | `string` | tidak | Satu status saja; kosong = semua. |
| `mine` | query | `boolean` | tidak | true = hanya pengajuan atas nama pengguna ini. |
| `sejak` | query | `date` | tidak | Diajukan atau diputus sejak tanggal ini (YYYY-MM-DD). |
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Baris per halaman (bawaan dan maksimum 100). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_requests_list",
  "args": {
    "status": "<status>",
    "mine": true
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array pengajuan (documentType, documentNumber, amount, status, requester, approver/rejecte>"
}
```

**Isi hasil:** Array pengajuan (documentType, documentNumber, amount, status, requester, approver/rejecter, payload). Dengan page atau limit: { data: pengajuan[], total, page, limit }.

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_pending`](#appr_pending)

### appr_resubmit

**Ringkasan:** Pengaju memperbaiki payload lalu mengajukan ulang pengajuan berstatus NeedsRevision: status kembali Pending (dokumen baru dibuat hanya saat disetujui). Hanya tipe PurchaseInvoice, PurchaseReturn, dan ProductionRun; payload divalidasi dengan skema dokumennya. ProductionRun dengan allowNegativeStock butuh capability inventory.negative_stock pada pengaju ulang.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `edit`)
- **Catatan akses:** Hanya pengaju pengajuan itu (approval.view_all tidak cukup). Peran penyetuju dihitung ulang dari nilai baru.
- **Handler:** `PUT /api/approvals/requests/:id/resubmit` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `payload` | body | `object` | ya | Payload dokumen lengkap yang sudah dikoreksi (skema CreatePurchaseInvoice / CreatePurchaseReturn / CreateProductionRun). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_resubmit",
  "args": {
    "id": "<id>",
    "payload": {}
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Pengajuan berstatus Pending. Invoice Pembelian: amount = grand total invoice (Σ harga akhi>"
}
```

**Isi hasil:** Pengajuan berstatus Pending. Invoice Pembelian: amount = grand total invoice (Σ harga akhir baris + biayaLain). Retur Pembelian: nilainya dihitung ulang dari sumbernya.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; hanya mengembalikan antrian ke Pending.

**Teks konfirmasi:** Ajukan ulang pengajuan[ {id}] dengan isi yang sudah diperbaiki

**Error umum**

- 400: hanya status Perlu Revisi
- 400: tipe dokumen tidak didukung
- 400: data invoice tidak valid, termasuk potongan header yang tidak sama dengan jumlah potonganItem per baris
- 403: bukan pengajuan Anda
- 409 SCHEDULE_OTHER_MAKER: pengajuan ini berasal dari jadwal (AIRA Otomatis) yang tokennya dibuat orang lain; hanya jadwal buatan orang itu yang bisa mengajukannya ulang. Status tetap Perlu Revisi; jangan membuat salinannya
- 403 NEGATIVE_STOCK_FORBIDDEN: payload ProductionRun meminta izin stok minus (allowNegativeStock) tanpa capability inventory.negative_stock; status tetap Perlu Revisi
- 409 STALE_STATUS: pengajuan berubah status sejak dibaca (diajukan ulang/diputuskan bersamaan); tidak ada perubahan
- 400 PRODUCTION_COST_STANDARD_INVALID / 403 PRODUCTION_COST_ADHOC_FORBIDDEN: payload ProductionRun memuat standar biaya yang tidak valid, atau baris biaya ad-hoc tanpa capability production.cost_adhoc pada pengaju ulang; status tetap Perlu Revisi
- 400 PRODUCTION_HPP_REASON_REQUIRED / 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: payload ProductionRun memuat HPP manual atau harga output utama diketik tanpa alasan, atau tanpa capability production.hpp_override pada pengaju ulang; status tetap Perlu Revisi

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_request_revision`](#appr_request_revision)

### appr_rule_create

**Ringkasan:** Membuat aturan persetujuan baru (documentType + ambang minAmount + peran penyetuju). Mengubah kontrol persetujuan perusahaan: requiredRole menentukan siapa yang boleh memutus pengajuan bernilai >= minAmount (dicatat pada pengajuan saat dibuat). AiraRequest: permintaan AIRA yang nilainya tidak diketahui memakai aturan dengan minAmount tertinggi; panggilan yang berjalan langsung tidak terkena. Hanya pemegang capability approval.manage_rules (bawaan Admin).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.manage_rules`)
- **Handler:** `POST /api/approvals/rules` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `documentType` | body | `string` | ya | Tipe dokumen yang diatur: PurchaseOrder, PaymentRequest, PurchaseInvoice, ProductionRun, SalesReturn, DeliveryOrder, PurchaseReturn, ProductionRunEdit, PurchaseInvoiceRevisePrice, SalesInvoiceCloseRemainder, DeliveryOrderCloseRemainder (tutup atau buka lagi sisa Surat Jalan), StockOpname, ProductionRunHpp (HPP di bawah hitungan sistem; minAmount = selisihnya dalam rupiah), atau AiraRequest (semua permintaan AIRA yang menunggu, ai_tool:*). |
| `minAmount` | body | `number` | ya | Ambang nominal minimum aturan berlaku (>= 0). |
| `requiredRole` | body | `string` | ya | Key peran yang wajib memutus (harus peran yang ada, mis. Admin, dan berhak memutus pengajuan (approval.decide); peran lain ditolak. Untuk PaymentRequest cukup peran yang ada). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_rule_create",
  "args": {
    "documentType": "<documentType>",
    "minAmount": 1,
    "requiredRole": "<requiredRole>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat aturan persetujuan <documentType> mulai Rp 1, diputus oleh <requiredRole>"
}
```

**Isi hasil:** Aturan yang dibuat.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; mengubah siapa yang harus menyetujui dokumen/pengajuan berikutnya (kontrol internal).

**Teks konfirmasi:** Buat aturan persetujuan[ {documentType}][ mulai Rp {minAmount}][, diputus oleh {requiredRole}]

**Error umum**

- 400: documentType di luar daftar, minAmount negatif/bukan angka, requiredRole kosong atau bukan key peran yang ada

**Tool terkait:** [`appr_rules_list`](#appr_rules_list), [`appr_rule_update`](#appr_rule_update)

### appr_rule_delete

**Ringkasan:** Menghapus aturan persetujuan. Dokumen/pengajuan di bawah ambang itu tidak lagi memerlukan persetujuan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.manage_rules`)
- **Handler:** `DELETE /api/approvals/rules/:id` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "appr_rule_delete",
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
  "confirm": "Hapus aturan persetujuan <id>"
}
```

**Isi hasil:** { success: true }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; melonggarkan kontrol persetujuan (permanen).

**Teks konfirmasi:** Hapus aturan persetujuan[ {id}]

**Tool terkait:** [`appr_rules_list`](#appr_rules_list)

### appr_rule_update

**Ringkasan:** Mengubah aturan persetujuan (documentType, minAmount, requiredRole, isActive). Hanya field yang dikirim yang berubah (kirim isActive saja untuk menonaktifkan). Pengajuan yang sudah menunggu tetap memakai peran penyetuju yang dicatat saat dibuat.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.manage_rules`)
- **Handler:** `PUT /api/approvals/rules/:id` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `documentType` | body | `string` | tidak | Tipe dokumen (daftar sama dengan appr_rule_create). |
| `minAmount` | body | `number` | tidak | Ambang nominal (>= 0). |
| `requiredRole` | body | `string` | tidak | Key peran penyetuju (harus peran yang ada dan berhak memutus pengajuan (approval.decide); untuk PaymentRequest cukup peran yang ada). |
| `isActive` | body | `boolean` | tidak | Aktif/nonaktif aturan. |

**Contoh pemanggilan**

```json
{
  "tool": "appr_rule_update",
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
  "confirm": "Ubah aturan persetujuan <id>"
}
```

**Isi hasil:** Aturan setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; mengubah kontrol persetujuan berikutnya.

**Teks konfirmasi:** Ubah aturan persetujuan[ {id}][, mulai Rp {minAmount}][, diputus oleh {requiredRole}][, aktif: {isActive}]

**Error umum**

- 400: documentType di luar daftar, minAmount negatif/bukan angka, requiredRole bukan key peran yang ada
- 404: aturan tidak ditemukan

**Tool terkait:** [`appr_rules_list`](#appr_rules_list)

### appr_rules_list

**Ringkasan:** Daftar aturan persetujuan (documentType, minAmount, requiredRole, isActive) yang menentukan dokumen/nominal mana yang butuh persetujuan; dipakai juga untuk tahap direktur Pengajuan Pembayaran (documentType PaymentRequest).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin (modul `approvals` / `view`, capability `approval.manage_rules`)
- **Handler:** `GET /api/approvals/rules` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "appr_rules_list",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array aturan terurut documentType lalu minAmount.>"
}
```

**Isi hasil:** Array aturan terurut documentType lalu minAmount.

**Tool terkait:** [`appr_rule_create`](#appr_rule_create), [`appr_check`](#appr_check)

### appr_withdraw

**Ringkasan:** Pengaju menarik pengajuannya sendiri yang belum disetujui (Pending atau NeedsRevision), jenis apa pun: permintaan AIRA maupun persetujuan dokumen. Statusnya menjadi Withdrawn dan tidak bisa diputus atau diajukan ulang. Untuk memperbaiki permintaan, jangan ditarik dulu: kirim panggilan yang benar dengan argumen menggantikan.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `edit`)
- **Catatan akses:** Hanya pengaju pengajuan itu; tidak butuh approval.decide.
- **Handler:** `POST /api/approvals/requests/:id/withdraw` (src/routes/approvals.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pengajuan (approvalId). |
| `notes` | body | `string` | tidak | Alasan, paling panjang 500 karakter. |

**Contoh pemanggilan**

```json
{
  "tool": "appr_withdraw",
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
  "data": "<{ ok: true, id, status: \"Withdrawn\" }.>"
}
```

**Isi hasil:** { ok: true, id, status: "Withdrawn" }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok: yang diajukan belum pernah dijalankan. PO kembali menjadi Draft biasa, dan draft produksi kembali ke Draft.

**Teks konfirmasi:** Tarik pengajuan[ {id}]. Pengajuan itu tidak akan dijalankan

**Error umum**

- 404: pengajuan tidak ada atau milik orang lain
- 409 STALE_STATUS: pengajuan sudah disetujui, ditolak, ditarik, kedaluwarsa, sedang dijalankan, atau Perlu Cek; tidak ada perubahan
- 409 SCHEDULE_OTHER_MAKER: pengajuan ini berasal dari jadwal yang tokennya dibuat orang lain

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_requests_list`](#appr_requests_list)

