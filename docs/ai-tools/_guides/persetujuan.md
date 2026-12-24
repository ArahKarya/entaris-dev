Toolset Persetujuan memberi AIRA akses ke antrian approval Entaris: melihat pengajuan yang menunggu keputusan, memeriksa perbandingan sebelum/sesudah, memutuskan (setujui, tolak, minta revisi), mengajukan ulang setelah revisi, dan mengelola aturan approval. Persetujuan di sini adalah gerbang "approve-before-effect": dokumen penting BELUM dibuat sampai disetujui, sehingga keputusan menyetujui langsung memicu posting stok dan jurnal. Karena itu tool keputusan bertier critical dan hanya untuk pemegang capability `approval.decide` yang bukan pengaju pengajuan itu. Persetujuan Pengajuan Pembayaran (atasan, Keuangan, direktur) punya alur sendiri di toolset Pengajuan Pembayaran.

### Alur bisnis

**Siapa yang digerbang.** `needsApproval(role)` bernilai true bagi role TANPA capability `approval.bypass` (default hanya Admin yang punya). Jadi saat Accountant/StaffProduksi membuat dokumen berikut, dokumennya tidak dibuat; payload disimpan di `ApprovalRequest` berstatus `Pending`:

| documentType | Dokumen | Dieksekusi saat approve |
|--------------|---------|-------------------------|
| `PurchaseInvoice` | Invoice Pembelian | Faktur dibuat + posting GL seperti `pi_create`: baris jasa/biaya ke akunnya sendiri, biaya perolehan disebar ke baris STT menurut DPP; stok tidak pernah masuk lewat Invoice |
| `ProductionRun` | Data Produksi | Produksi diposting (stok bahan/hasil, WAC) |
| `SalesReturn` | Retur Penjualan | Retur diposting (stok masuk, pembalikan penjualan/HPP) |
| `DeliveryOrder` | Surat Jalan | DO dibuat (stok keluar + HPP) |
| `PurchaseOrder` | PO (tahap 2) | Status Draf menjadi Submitted, tanpa GL |
| `ProductionRunEdit` | Edit produksi yang sudah diposting | `editProductionRunInTx` |
| `PurchaseInvoiceRevisePrice` | Revisi harga invoice pembelian | `revisePurchaseInvoiceInTx` |

Dokumen dibuat dengan pengaju sebagai pembuatnya (audit menunjuk si penginput), bukan penyetuju.

**Status pengajuan (`ApprovalRequest.status`).**
`Pending` → `Approved` (dokumen dieksekusi), `Rejected` (final), atau `NeedsRevision` (bisa kembali ke `Pending` lewat `appr_resubmit`). Hanya pengajuan `Pending` yang bisa diputuskan; yang sudah diproses ditolak dengan "Pengajuan sudah diproses" (409 `STALE_STATUS`). Keputusan diklaim atomik: dua keputusan bersamaan atas satu pengajuan (klik ganda, web dan Telegram) tidak pernah sama-sama dijalankan, yang kalah mendapat 409 `STALE_STATUS` tanpa efek apa pun. Pengecualian: persetujuan pengajuan agen (`ai_tool:*`) yang kalah klaim masih dijawab 400 "Pengajuan sudah diproses" tanpa code; artinya sama (sudah diputuskan, tanpa efek). 409 `APPROVAL_BUSY` berarti keputusan lain masih berjalan; coba lagi sebentar lagi, jangan ulangi berkali-kali. Eksekusi yang gagal (mis. `PERIOD_LOCKED`, 400) membuat pengajuan tetap `Pending`.

**Jalur keputusan (butuh capability `approval.decide`).**
1. `appr_requests_list` / `appr_request_get` untuk melihat antrian dan payload; `appr_request_context` untuk info pendukung (STT sumber, lampiran; untuk Retur Penjualan `salesReturn`: barang, qty, gudang tujuan (`deliveredFrom` terisi bila berbeda dari gudang asalnya), Customer, dan nilai dari hitungan yang sama dengan `sret_preview`; nilainya kosong bagi yang tidak berhak melihat Retur Penjualan dan tidak memutus persetujuan).
2. Untuk tipe edit, `appr_request_get` menyertakan `comparison` (sebelum/sesudah). Payload adalah body asli ditambah `_before` (snapshot untuk perbandingan, dibuang sebelum validasi).
3. `appr_approve` mengeksekusi dokumen; `appr_reject` menolak final; `appr_request_revision` meminta revisi (alasan WAJIB).
4. Pengaju memperbaiki lalu memanggil `appr_resubmit` (PUT; hanya `PurchaseInvoice` dan `ProductionRun`). Hanya pengaju sendiri yang boleh mengajukan ulang; `approval.view_all` tidak cukup.

**Siapa yang boleh memutus (E7-R2).** Satu pemeriksaan untuk web, Telegram, dan AIRA, dijalankan sebelum apa pun:
- aktor aktif, punya izin modul `approvals` (edit) dan capability `approval.decide`; bila tidak: 403 `APPROVAL_NOT_PERMITTED`;
- aktor bukan pengaju pengajuan itu, termasuk permintaan AIRA (`ai_tool:*`) milik pemilik akun AIRA sendiri: 403 `APPROVAL_SELF_DECISION`. Super-admin boleh memutus pengajuannya sendiri hanya dengan `notes` berisi alasan minimal 10 karakter; alasannya dicatat di jejak audit (aksi `APPROVAL_SELF_DECISION`);
- peran aktor sama dengan `requiredRole` pengajuan, atau aktor super-admin: bila tidak, 403 `APPROVAL_ROLE_REQUIRED`. `requiredRole` dicatat saat pengajuan dibuat atau diajukan ulang, dari aturan aktif yang cocok; pengajuan tanpa catatan (lama, atau tidak ada aturan saat dibuat) memakai aturan aktif saat diputus.
Jangan mencoba memutus pengajuan milik pengguna yang sedang dilayani; beri tahu bahwa pemutus lain diperlukan.

**Aturan approval (`ApprovalRule`).** `documentType` + `minAmount` + `requiredRole`. Dipakai oleh `appr_check` dan `appr_request_create` (jalur generik), serta tahap direktur Pengajuan Pembayaran (documentType `PaymentRequest`; aturan aktif dengan `minAmount` tertinggi yang ≤ total menang). Aturan juga menentukan peran yang boleh memutus pengajuan tipe itu (lihat di atas), untuk semua tipe di daftar: `PurchaseOrder`, `PaymentRequest`, `PurchaseInvoice`, `ProductionRun`, `SalesReturn`, `DeliveryOrder`, `PurchaseReturn`, `ProductionRunEdit`, `PurchaseInvoiceRevisePrice`, `SalesInvoiceCloseRemainder`, dan `AiraRequest`. Mengelola aturan butuh capability `approval.manage_rules` (default hanya Admin).

**Aturan untuk permintaan AIRA (`AiraRequest`).** Berlaku untuk semua permintaan `ai_tool:*` yang menunggu, apa pun dokumennya; aturan `PurchaseInvoice` tidak mengenai `ai_tool:pi_create`. Tanpa aturan ini siapa pun yang berhak memutus boleh memutusnya. Aturan ini hanya menentukan siapa yang memutus: panggilan yang berjalan langsung (level Langsung, langkah draf) tidak membuat permintaan, jadi tidak terkena, dan aturan ini tidak membuat panggilan apa pun menunggu.

| `amountState` | Aturan yang dipakai |
|---|---|
| `rupiah` | `minAmount` tertinggi yang ≤ `amount`, yaitu total di permintaannya |
| `tanpa_nilai` | aturan dengan `minAmount` 0; bila tidak ada, siapa pun yang berhak memutus |
| `tidak_diketahui`, atau kosong pada permintaan lama | aturan dengan `minAmount` tertinggi yang aktif: nilai yang tidak diketahui bukan Rp 0 |

Total itu bukan nilai barangnya: Invoice Penjualan dihitung sesudah `potongan`, penerimaan barang dengan `lockedUnitCost` yang ditulis di permintaan. Total yang kecil bisa menyangkut stok yang bernilai besar, jadi batas nominal tidak menjaga nilai barang; bila itu yang ingin dijaga, pakai satu aturan dengan `minAmount` 0.

Permintaan yang sudah menunggu saat aturannya dibuat ikut aturan itu ketika diputus, juga di Telegram. Aturan lama berjenis `ai_tool:<nama>` (versi 4.2.x masih menerimanya) tetap berlaku untuk tool itu dan didahulukan; aturan seperti itu tidak bisa dibuat lagi, hanya dinonaktifkan atau dihapus.

**Penanda status dokumen.** `appr_pending` (documentType edit + documentId) menjawab apakah dokumen punya pengajuan edit Pending, dipakai untuk badge dan mengunci tombol edit. Hanya satu pengajuan Pending per target (409 bila ganda).

### Aturan posting

`appr_approve` sendiri tidak punya jurnal tetap; efeknya mengikuti dokumen yang dieksekusi:
- Invoice Pembelian dari STT: DR Hutang Belum Tagih 2.1.5 (+/- Selisih Harga Pembelian 5.11) / CR Hutang Usaha 2.1.1; stok tidak dibuat ulang. Standalone/legacy: DR Persediaan 1.4.0 / CR Hutang Usaha 2.1.1.
- Produksi: stok bahan keluar dan hasil masuk dengan WAC; tanpa jurnal penjualan.
- Retur penjualan dan Surat Jalan: pergerakan stok dengan HPP.
- PO, `appr_reject`, `appr_request_revision`, `appr_resubmit`, `appr_request_create`, dan semua tool aturan: tidak ada efek GL/stok.

Untuk produksi yang berasal dari draf (`production_run_drafts`): approve membuat run dan menandai draf Posted; reject atau minta-revisi mengembalikan draf ke Draft dengan catatan (`lastError`) dan pengajuan menjadi Rejected.

### Persetujuan

- Capability `approval.decide`: memutuskan pengajuan orang lain. `approval.manage_rules`: mengelola aturan. `approval.view_all`: melihat seluruh antrian (tanpa itu hanya pengajuan milik sendiri; pengajuan orang lain terlihat 404). `approval.bypass`: lolos gerbang (dokumen dibuat langsung).
- Modul RBAC `approvals` (view/edit) menjadi syarat semua endpoint di mount ini. Akibatnya Viewer tidak bisa memanggil endpoint apa pun di sini.
- Menambah aksi finansial baru pada dokumen yang sudah ada harus melewati `needsApproval` dan tipe edit baru, bukan hanya `requireCap`.
- Tipe edit tidak bisa "Minta Edit"/resubmit; hanya `PurchaseInvoice` dan `ProductionRun` yang bisa diajukan ulang.
- Pengajuan dari agen (MCP) bertipe `ai_tool:<nama>`: payload `{tool,args,handler,confirm,actor,via:'mcp'}`. Saat disetujui, panggilan tersimpan dijalankan lewat handler aslinya sebagai **pengaju** (RBAC + gate normal + jejak audit `via=mcp`); bila handler menolak, pengajuan kembali Pending dengan `payload.lastError`. Ditolak = tidak ada efek.
- Isi pengajuan `ai_tool:*` diringkas server saat diajukan (`payload.summary`): judul, pihak, tanggal, baris, total, efek stok, dokumen rujukan, `peringatan`. Yang ditulis agen terpisah di `teksAgen` dan `teks` per baris; itu bukan pernyataan Entaris. `amountState`: `rupiah` (nilainya di `amount`), `tanpa_nilai` (Surat Jalan, data master), `tidak_diketahui` (tidak ada tombol di Telegram; baca isinya di layar). Argumen yang tidak dinyatakan ringkasannya tetap disebut di `kolom` atau `teksAgen`. `tanggal` adalah tanggal dokumennya nanti; bila argumennya bukan YYYY-MM-DD sehingga bisa terbaca lain, nilainya `tidak_diketahui`. Baris Invoice Penjualan menyebut akun pendapatannya (`akun`), dengan peringatan bila agen memilih akun selain bawaannya. Nama dan rekening penerima pengajuan dana ada di `penerima`; Telegram hanya menunjuk ke layar dan memperingatkan bila namanya bukan nama Supplier atau karyawannya. Pengajuan lama tidak punya kolom ini.
- 409 `REQUEST_CONTENT_CHANGED` saat menyetujui `kas_draft_posting`, `prod_draft_post`, `payreq_pay`, atau `gr_create` dengan baris tanpa harga: draf atau pengajuan dana yang ditunjuk, harga PO, atau rata-rata stoknya berubah sejak diajukan (termasuk harga yang baru ada sesudahnya; selisih pembulatan tidak dihitung). Tidak ada yang dijalankan dan pengajuan tetap Pending. Tolak, lalu ajukan lagi; jangan mengubah draf atau harga PO selagi permintaannya menunggu.
- Asal pengajuan dicatat server dari sesinya: `via` (`mcp` = lewat AIRA; kosong = dari layar), `mcpTokenId`, `mcpTool`, `channel`, `ref`. Diajukan ulang = asalnya mengikuti sesi yang mengirim ulang. Tidak bisa diisi dari argumen.
- `originWarnings` pada pengajuan yang menunggu menyebut apa yang berubah sejak diajukan lewat AIRA: `aira_mati`, `token_dicabut`, `tool_mati`, `pengaju_nonaktif`, `akses_dicabut`, `baca_saja`. Pengajuan tetap bisa disetujui, kecuali `originHeld` true (pengaman Admin menyala): `appr_approve` dijawab 409 `AIRA_REQUEST_HELD`, `appr_reject` tetap bisa.
- Untuk peran tanpa `approval.bypass`, `pi_create`, `pi_revise_price`, `sret_create`, `pret_create`, `prod_draft_post`, `prod_run_update`, dan `si_close_remainder` tidak membuat `ai_tool:*`: panggilannya langsung mengajukan persetujuan dokumennya, satu kali. Jawabannya `status: 202` dengan `diteruskan_ke_persetujuan: true` dan `approvalId`; dokumennya belum ada sampai permintaan itu disetujui (`appr_request_get` untuk melihat hasilnya). `ai_tool:do_create` stok minus yang disetujui juga diteruskan ke persetujuan Surat Jalan: `payload.result.approvalId` menunjuk permintaannya.
- 409 `AIRA_PENDING_LIMIT` (hanya bila Admin menyalakan pengamannya): orang ini sudah punya 20 permintaan lewat AIRA yang menunggu. Tidak ada yang diajukan; tunggu sampai ada yang diputus.
- `confirmMode: "self"` pada pengajuan `ai_tool:*` (hanya bila Admin menyalakan pengamannya): pengajunya sendiri yang menjalankannya, dengan tombol Jalankan di Entaris, sampai `expiresAt`. Tidak bisa diputus lewat tool mana pun (403 `APPROVAL_HUMAN_ONLY`). Lewat `expiresAt` statusnya tetap `Pending` tetapi tidak bisa dijalankan lagi: ajukan ulang bila masih diperlukan, sesudah memeriksa statusnya memang belum `Approved` atau `NeedsCheck` dan, bila ada `payload.lastError`, datanya memang belum tercatat. Bila aturan `AiraRequest` meminta peran lain, permintaannya sejak awal menjadi permintaan biasa yang diputus peran itu di Entaris (`ditahan_oleh: "konfirmasi_sendiri"`); bila aturannya baru dibuat sesudah permintaan, tombolnya menjawab 403 `APPROVAL_ROLE_REQUIRED`, permintaan itu berakhir saat itu juga (`expiresAt`), dan panggilannya diajukan lagi dengan `idempotencyKey` baru.

### Jebakan umum

- **Approve = posting nyata.** Periksa `appr_request_get` (payload dan comparison) sebelum `appr_approve`; kegagalan eksekusi (stok kurang, periode tertutup) mengembalikan 400 dan pengajuan tetap Pending.
- **`appr_request_revision` pada produksi dari draf** menghasilkan status Rejected, bukan NeedsRevision, karena draf yang dikembalikan menjadi sumber perbaikan.
- **`appr_rule_update`** hanya mengubah field yang dikirim. Pengajuan yang sudah menunggu tetap memakai `requiredRole` yang dicatat saat dibuat.
- **Memutus pengajuan sendiri** ditolak 403 `APPROVAL_SELF_DECISION`; jangan mengulang dengan alasan buatan, minta pemutus lain.
- **`appr_request_create`** hanya membuat pengajuan jika ada aturan aktif yang cocok (jika tidak: `required:false`); ia tidak membawa payload dokumen. Kirim `documentId`: nomor dan nominalnya lalu dibaca server dari dokumen itu, bukan dari argumen, juga untuk mencocokkan aturan. Bila pengaju tidak boleh membuka dokumennya, pengajuan tetap dibuat dan `documentNumber` serta `amount` di jawabannya null. Tanpa dokumen yang ada, angka dari argumen dipakai dan persetujuannya tidak mengubah apa pun. Tipe `ai_tool:*` dan `AiraRequest` ditolak (400 `APPROVAL_TYPE_NOT_ALLOWED`): permintaan AIRA hanya lahir dari panggilan tool-nya. Jalur normal dibuat otomatis dari endpoint dokumen.
- **`GET /approvals/check`** hanya menjawab apakah aturan ada; gerbang sebenarnya untuk 4 tipe dokumen ditentukan role pengaju, bukan nominal.
- **Aturan approval adalah kontrol internal**; mengubahnya melonggarkan atau mengetatkan persetujuan semua dokumen/pengajuan berikutnya. Diklasifikasi critical.

### Peta istilah

| Istilah bisnis | Kode / field |
|----------------|--------------|
| Pengajuan approval | `ApprovalRequest` (`documentType`, `documentId`, `documentNumber`, `amount`, `payload`) |
| Menunggu persetujuan | status `Pending` |
| Disetujui / Ditolak | `Approved` / `Rejected` |
| Perlu revisi | `NeedsRevision` |
| Minta Edit | tipe `ProductionRunEdit`, `PurchaseInvoiceRevisePrice` |
| Perbandingan sebelum/sesudah | `comparison`, kunci `_before` pada payload |
| Aturan approval | `ApprovalRule` (`minAmount`, `requiredRole`, `isActive`) |
| Lewati antrian | capability `approval.bypass` |
| Lihat semua pengajuan | capability `approval.view_all` |
| Putuskan pengajuan | capability `approval.decide` |
| Kelola aturan approval | capability `approval.manage_rules` |
| Peran penyetuju pengajuan | `ApprovalRequest.requiredRole` |
| Draf produksi | `production_run_drafts`, `DPR-YYYYMM-NNNN` |
| STT / BPB | Surat Terima Timbang / Bukti Penerimaan Barang (`GoodsReceipt`) |
