Toolset Persetujuan memberi AIRA akses ke antrian persetujuan Entaris: melihat pengajuan yang menunggu keputusan, memeriksa perbandingan sebelum/sesudah, memutuskan (setujui, tolak, minta revisi), mengajukan ulang setelah revisi, dan mengelola aturan persetujuan. Persetujuan di sini adalah gerbang "approve-before-effect": dokumen penting BELUM dibuat sampai disetujui, sehingga keputusan menyetujui langsung memicu posting stok dan jurnal. Karena itu tool keputusan bertier critical dan hanya untuk pemegang capability `approval.decide` yang bukan pengaju pengajuan itu. Persetujuan Pengajuan Pembayaran (atasan, Keuangan, direktur) punya alur sendiri di toolset Pengajuan Pembayaran.

### Alur bisnis

**Siapa yang digerbang.** `needsApproval(role)` bernilai true bagi peran TANPA capability `approval.bypass` (bawaan hanya Admin yang punya). Jadi saat Accountant/StaffProduksi membuat dokumen yang digerbang di tabel ini, dokumennya tidak dibuat; payload disimpan di `ApprovalRequest` berstatus `Pending`:

{{APPROVAL_TYPES}}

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

{{CAPABILITY_HOLDERS}}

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
