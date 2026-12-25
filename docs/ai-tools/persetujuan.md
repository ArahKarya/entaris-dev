# Toolset: Persetujuan (`persetujuan`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan edit manual. Panduan alur: `docs/ai-tools/_guides/`.

Endpoint MCP target: `/mcp/persetujuan` · 15 tool (read 6, write 3, critical 6)

## Tujuan

Toolset Persetujuan memberi AIRA akses ke antrian approval Entaris: melihat pengajuan yang menunggu keputusan, memeriksa perbandingan sebelum/sesudah, memutuskan (setujui, tolak, minta revisi), mengajukan ulang setelah revisi, dan mengelola aturan approval. Persetujuan di sini adalah gerbang "approve-before-effect": dokumen penting BELUM dibuat sampai disetujui, sehingga keputusan menyetujui langsung memicu posting stok dan jurnal. Karena itu tool keputusan bertier critical dan hanya untuk pemegang capability `approval.decide` yang bukan pengaju pengajuan itu. Persetujuan Pengajuan Pembayaran (atasan, Keuangan, direktur) punya alur sendiri di toolset Pengajuan Pembayaran.

## ALUR BISNIS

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

**Status pengajuan (`ApprovalRequest.status`).** Dua status ditutup tanpa keputusan dan tanpa efek: `Withdrawn` (ditarik atau diganti pengajunya) dan `Expired` (`ai_tool:*` yang 7 hari tidak diputus).
`Pending` → `Approved` (dokumen dieksekusi), `Rejected` (final), atau `NeedsRevision` (bisa kembali ke `Pending` lewat `appr_resubmit`). Hanya pengajuan `Pending` yang bisa diputuskan; yang sudah diproses ditolak dengan "Pengajuan sudah diproses" (409 `STALE_STATUS`). Keputusan diklaim atomik: dua keputusan bersamaan atas satu pengajuan (klik ganda, web dan Telegram) tidak pernah sama-sama dijalankan, yang kalah mendapat 409 `STALE_STATUS` tanpa efek apa pun. Pengecualian: persetujuan pengajuan agen (`ai_tool:*`) yang kalah klaim masih dijawab 400 "Pengajuan sudah diproses" tanpa code; artinya sama (sudah diputuskan, tanpa efek). 409 `APPROVAL_BUSY` berarti keputusan lain masih berjalan; coba lagi sebentar lagi, jangan ulangi berkali-kali. Eksekusi yang gagal (mis. `PERIOD_LOCKED`, 400) membuat pengajuan tetap `Pending`.

**Jalur keputusan (butuh capability `approval.decide`).**
1. `appr_requests_list` / `appr_request_get` untuk melihat antrian dan payload; `appr_request_context` untuk info pendukung (STT sumber, lampiran; untuk Retur Penjualan `salesReturn`: barang, qty, gudang tujuan (`deliveredFrom` terisi bila berbeda dari gudang asalnya), Customer, dan nilai dari hitungan yang sama dengan `sret_preview`; nilainya kosong bagi yang tidak berhak melihat Retur Penjualan dan tidak memutus persetujuan).
2. Untuk tipe edit, `appr_request_get` menyertakan `comparison` (sebelum/sesudah). Payload adalah body asli ditambah `_before` (snapshot untuk perbandingan, dibuang sebelum validasi).
3. `appr_approve` mengeksekusi dokumen; `appr_reject` menolak final; `appr_request_revision` meminta revisi (alasan WAJIB). `PurchaseInvoice`, `PurchaseReturn`, `ProductionRun`, dan `PurchaseOrder` lalu menunggu pengajunya sebagai `NeedsRevision`; semua tipe lain, termasuk `ai_tool:*`, ditutup sebagai `Rejected` dengan alasannya di `notes`, dan jawabannya membawa `newRequestNeeded: true`. Permintaan `ai_tool:*` yang ternyata sudah pernah dijalankan tidak boleh diajukan lagi: minta revisi oleh orang ditolak 409 `AIRA_REQUEST_ALREADY_RAN` (Setuju menutupnya tanpa menjalankan lagi), sedangkan `appr_reject`, dan minta revisi lewat agen, tetap menutupnya dengan `alreadyRan: true` dan `message` yang menyebut akibatnya.
4. Pengaju memperbaiki lalu memanggil `appr_resubmit` (PUT; hanya `PurchaseInvoice`, `PurchaseReturn`, dan `ProductionRun`); PO diperbaiki sebagai draf lalu diajukan lagi. Pengajuan yang ditutup sebagai `Rejected` tidak bisa diajukan ulang: baca alasannya dengan `appr_request_get` (`notes`), perbaiki, lalu panggil tool asalnya lagi dengan `idempotencyKey` baru, kecuali `notes` mengatakan permintaannya sudah dijalankan. Mengulang dengan kunci lama tidak mengajukan apa pun: jawabannya tetap `pending_approval` seperti dulu, ditambah `status_pengajuan` (status sekarang), `alasan`, dan `message`. Hanya pengaju sendiri yang boleh mengajukan ulang; `approval.view_all` tidak cukup. Untuk pengajuan dari jadwal (AIRA Otomatis): hanya jadwal yang tokennya dibuat orang yang sama, selain itu 409 `SCHEDULE_OTHER_MAKER`.

**Menindaklanjuti pengajuan sendiri.**
1. Simpan `approvalId` dari jawaban; `appr_request_get` memberi statusnya, dan `langkah_berikutnya` di jawabannya menyebut tool berikutnya beserta ID yang sudah diketahui (mis. STT yang sudah jadi -> `gr_get`, lalu `pi_create`).
2. Tanpa `approvalId`: `appr_requests_list` dengan `mine: true`; `sejak` untuk yang diajukan atau diputus sejak suatu tanggal. Yang masih menunggu orang (`Pending`, `NeedsCheck`) selalu di halaman pertama. Dengan `page` atau `limit` jawabannya `{ data, total, page, limit }`, tanpa keduanya larik 100 baris pertama.
3. Pengajuan yang disetujui tetapi gagal dijalankan tetap `Pending`: pengaju mendapat pemberitahuan berisi sebabnya, dan untuk `ai_tool:*` sebabnya juga ada di `payload.lastError`. Sampaikan sebabnya; jangan mengirim ulang panggilannya selama pengajuan itu masih menunggu, karena keduanya bisa disetujui. Bila isinya yang harus berubah (mis. stok opname sudah basi; pesannya menyebut barangnya dan stoknya dari berapa menjadi berapa), ganti pengajuannya (butir 5).
4. Pengajuan `ai_tool:*` yang diminta revisi sudah ditutup sebagai `Rejected` (pengajuan lama bisa masih `NeedsRevision`): perbaikannya adalah panggilan baru dengan `idempotencyKey` baru, dikirim satu kali. Sesudah ada panggilan lain ke tool yang sama, `langkah_berikutnya` tidak lagi menyebut tool itu, tetapi menunjuk permintaan atau data yang lebih baru untuk diperiksa.
5. **Mengganti:** kirim panggilan yang benar dengan argumen tambahan `menggantikan: <approvalId lama>`. Yang lama menjadi `Withdrawn` dan yang baru dibuat dalam satu transaksi. Bila yang lama sudah disetujui, sedang dijalankan, atau sudah digantikan yang lain: `APPROVAL_NOT_REPLACEABLE`, tidak ada yang diajukan atau dijalankan. Bila panggilan barunya tidak perlu persetujuan, yang lama ditarik dulu lalu panggilannya dijalankan; bila panggilan itu ditolak, yang lama tetap tertutup dan jawabannya menyebutkannya, dan panggilan perbaikannya boleh memakai `menggantikan` yang sama. Lupa menyertakannya: kirim ulang panggilan yang sama dengan `idempotencyKey` yang sama plus `menggantikan`; yang lama ditutup dan tidak ada yang dijalankan lagi. Tool persetujuan sendiri (`appr_*`) tidak menerima `menggantikan` (400, tidak ada yang ditutup).
6. **Membatalkan:** `appr_withdraw`, untuk pengajuan sendiri yang `Pending` atau `NeedsRevision`, jenis apa pun. Tidak butuh `approval.decide`. PO kembali menjadi Draf biasa hanya bila tidak ada pengajuan lain yang masih menunggu untuknya; mengajukan PO (`po_submit`) menutup pengajuan lama PO itu, jadi hanya satu yang menunggu.
7. **Yang sama persis:** permintaan `ai_tool:*` dengan tool dan argumen yang sama dalam 10 menit dijawab dengan yang sudah ada (`sudah_diajukan: true`, `approvalId` lama). Bila pengguna memang ingin dua transaksi yang sama, kirim dengan `memangKembar: true`. Persetujuan dokumen dan panggilan yang langsung dijalankan tidak diperiksa.
8. **Kedaluwarsa:** `ai_tool:*` yang tidak diputus sampai `berlaku_sampai` (7 hari) menjadi `Expired` dan pengajunya diberi tahu; sesudah waktu itu menyetujuinya ditolak (409). Persetujuan dokumen tidak pernah kedaluwarsa.

**Siapa yang boleh memutus (E7-R2).** Satu pemeriksaan untuk web, Telegram, dan AIRA, dijalankan sebelum apa pun:
- aktor aktif, punya izin modul `approvals` (edit) dan capability `approval.decide`; bila tidak: 403 `APPROVAL_NOT_PERMITTED`;
- aktor bukan pembuat jadwal yang mengajukannya (pengaju "AIRA Otomatis"): 403 `APPROVAL_SCHEDULE_OWNER`, juga untuk super-admin dengan alasan; ia tetap boleh menolaknya;
- aktor bukan pengaju pengajuan itu, termasuk permintaan AIRA (`ai_tool:*`) milik pemilik akun AIRA sendiri: 403 `APPROVAL_SELF_DECISION`. Super-admin boleh memutus pengajuannya sendiri hanya dengan `notes` berisi alasan minimal 10 karakter; alasannya dicatat di jejak audit (aksi `APPROVAL_SELF_DECISION`);
- peran aktor sama dengan `requiredRole` pengajuan, atau aktor super-admin: bila tidak, 403 `APPROVAL_ROLE_REQUIRED`. `requiredRole` dicatat saat pengajuan dibuat atau diajukan ulang, dari aturan aktif yang cocok; pengajuan tanpa catatan (lama, atau tidak ada aturan saat dibuat) memakai aturan aktif saat diputus.
Jangan mencoba memutus pengajuan milik pengguna yang sedang dilayani; beri tahu bahwa pemutus lain diperlukan.

**Aturan approval (`ApprovalRule`).** `documentType` + `minAmount` + `requiredRole`. Dipakai oleh `appr_check` dan `appr_request_create` (jalur generik), serta tahap direktur Pengajuan Pembayaran (documentType `PaymentRequest`; aturan aktif dengan `minAmount` tertinggi yang ≤ total menang). Aturan juga menentukan peran yang boleh memutus pengajuan tipe itu (lihat di atas), untuk semua tipe di daftar: `PurchaseOrder`, `PaymentRequest`, `PurchaseInvoice`, `ProductionRun`, `SalesReturn`, `DeliveryOrder`, `PurchaseReturn`, `ProductionRunEdit`, `PurchaseInvoiceRevisePrice`. Mengelola aturan butuh capability `approval.manage_rules` (default hanya Admin).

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
- "Minta Edit" bisa untuk semua tipe. Yang tidak punya pengajuan ulang (tipe edit, `SalesReturn`, `DeliveryOrder`, `SalesInvoiceCloseRemainder`, `ai_tool:*`) ditutup sebagai Rejected supaya tidak menunggu selamanya. Pengajuan lama jenis itu yang masih `NeedsRevision` juga tidak bisa diajukan ulang: buat yang baru.
- Pengajuan dari agen (MCP) bertipe `ai_tool:<nama>`: payload `{tool,args,handler,confirm,actor,via:'mcp'}`. Saat disetujui, panggilan tersimpan dijalankan lewat handler aslinya sebagai **pengaju** (RBAC + gate normal + jejak audit `via=mcp`); bila handler menolak, pengajuan kembali Pending dengan `payload.lastError` dan pengajunya diberi tahu. Ditolak = tidak ada efek.
- Isi pengajuan `ai_tool:*` diringkas server saat diajukan (`payload.summary`): judul, pihak, tanggal, baris, total, efek stok, dokumen rujukan, `peringatan`. Yang ditulis agen terpisah di `teksAgen` dan `teks` per baris; itu bukan pernyataan Entaris. `amountState`: `rupiah` (nilainya di `amount`), `tanpa_nilai` (Surat Jalan, data master), `tidak_diketahui` (tidak ada tombol di Telegram; baca isinya di layar). Argumen yang tidak dinyatakan ringkasannya tetap disebut di `kolom` atau `teksAgen`. `tanggal` adalah tanggal dokumennya nanti; bila argumennya bukan YYYY-MM-DD sehingga bisa terbaca lain, nilainya `tidak_diketahui`. Baris Invoice Penjualan menyebut akun pendapatannya (`akun`), dengan peringatan bila agen memilih akun selain bawaannya. Nama dan rekening penerima pengajuan dana ada di `penerima`, dan nomor rekening yang bukan angka saja juga di `rekeningKetikan`; Telegram hanya menunjuk ke layar dan memperingatkan bila namanya bukan nama Supplier atau karyawannya. Pengajuan lama tidak punya kolom ini.
- 409 `REQUEST_CONTENT_CHANGED` saat menyetujui `kas_draft_posting`, `prod_draft_post`, `payreq_pay`, atau `gr_create` dengan baris tanpa harga: draf atau pengajuan dana yang ditunjuk, harga PO, tarif standar biaya, atau rata-rata stoknya berubah sejak diajukan (termasuk harga yang baru ada sesudahnya; selisih pembulatan tidak dihitung). Tidak ada yang dijalankan dan pengajuan tetap Pending. Tolak, lalu ajukan lagi; jangan mengubah draf atau harga PO selagi permintaannya menunggu.
- Kode yang sama berlaku untuk permintaan lain yang isinya berubah selagi menunggu: `recon_complete` (baris rekening koran atau pencocokannya berubah), `rec_execute` (isi templat atau jatuh temponya berubah, atau templatnya dinonaktifkan), `rec_update` (jadwal templatnya berubah), semua tool pembatalan (nilai, tanggal, pihak, barang, atau gudang dokumennya berubah, atau sudah dibatalkan), `opn_create`, `opn_draft_post`, dan `inv_mov_create` keluar (rata-rata stok berubah), retur, uang muka, jaminan, dan aset tetap. Ajukan lagi sesudah perubahannya selesai. Draf opname yang diubah sesudah diajukan dijawab `OPNAME_DRAFT_CHANGED` dengan daftar perubahannya: tidak ada yang diposting; ajukan versi yang baru dengan `menggantikan`.
- Yang tetap `tidak_diketahui`: `prod_run_update` dan `inv_mov_update` menjadi stok keluar (nilainya baru ada sesudah yang lama dibalik; barisnya tetap ditampilkan), pendaftaran aset dengan `closedMonths: ARREARS`, rekonsiliasi yang masih selisih, dan tool yang mengatur pembukuan.
- Asal pengajuan dicatat server dari sesinya: `via` (`mcp` = lewat AIRA; kosong = dari layar), `mcpTokenId`, `mcpTool`, `channel`, `ref`. Diajukan ulang = asalnya mengikuti sesi yang mengirim ulang. Tidak bisa diisi dari argumen.
- `originWarnings` pada pengajuan yang menunggu menyebut apa yang berubah sejak diajukan lewat AIRA: `aira_mati`, `token_dicabut`, `tool_mati`, `pengaju_nonaktif`, `akses_dicabut`, `baca_saja`. Pengajuan tetap bisa disetujui, kecuali `originHeld` true (pengaman Admin menyala): `appr_approve` dijawab 409 `AIRA_REQUEST_HELD`, `appr_reject` tetap bisa.
- Untuk peran tanpa `approval.bypass`, `pi_create`, `pi_revise_price`, `sret_create`, `pret_create`, `prod_draft_post`, `prod_run_update`, dan `si_close_remainder` tidak membuat `ai_tool:*`: panggilannya langsung mengajukan persetujuan dokumennya, satu kali. Jawabannya `status: 202` dengan `diteruskan_ke_persetujuan: true` dan `approvalId`; dokumennya belum ada sampai permintaan itu disetujui (`appr_request_get` untuk melihat hasilnya). `ai_tool:do_create` stok minus yang disetujui juga diteruskan ke persetujuan Surat Jalan: `payload.result.approvalId` menunjuk permintaannya.
- 409 `AIRA_PENDING_LIMIT` (hanya bila Admin menyalakan pengamannya): orang ini sudah punya 20 permintaan lewat AIRA yang menunggu. Tidak ada yang diajukan; tunggu sampai ada yang diputus.

### Jebakan umum

- **Approve = posting nyata.** Periksa `appr_request_get` (payload dan comparison) sebelum `appr_approve`; kegagalan eksekusi (stok kurang, periode tertutup) mengembalikan 400 dan pengajuan tetap Pending.
- **`appr_request_revision` pada produksi dari draf** menghasilkan status Rejected, bukan NeedsRevision, karena draf yang dikembalikan menjadi sumber perbaikan.
- **`appr_rule_update`** hanya mengubah field yang dikirim. Pengajuan yang sudah menunggu tetap memakai `requiredRole` yang dicatat saat dibuat.
- **Memutus pengajuan sendiri** ditolak 403 `APPROVAL_SELF_DECISION`; jangan mengulang dengan alasan buatan, minta pemutus lain.
- **`appr_request_create`** hanya membuat pengajuan jika ada aturan aktif yang cocok (jika tidak: `required:false`); ia tidak membawa payload dokumen. Kirim `documentId`: nomor dan nominalnya lalu dibaca server dari dokumen itu, bukan dari argumen, juga untuk mencocokkan aturan. Bila pengaju tidak boleh membuka dokumennya, pengajuan tetap dibuat dan `documentNumber` serta `amount` di jawabannya null. Tanpa dokumen yang ada, angka dari argumen dipakai dan persetujuannya tidak mengubah apa pun. Tipe `ai_tool:*` ditolak (400). Jalur normal dibuat otomatis dari endpoint dokumen.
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

**Ringkasan:** Menyetujui pengajuan Pending dan MENJALANKAN dokumennya dari payload dengan pengaju sebagai pembuat: dokumen baru dibuat saat ini (approve-before-effect). Catatan (notes) opsional, kecuali Invoice Pembelian yang melanggar aturan lunak pencocokan (appr_request_context: piMatch.noteRequired): notes wajib minimal 10 karakter dan menjadi matchOverrideReason Invoice.

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.decide`)
- **Handler:** `POST /api/approvals/requests/:id/approve` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "SETUJUI pengajuan <id> dan jalankan dokumennya? (efek posting sesuai tipe dokumen)"
}
```

**Isi hasil:** { ok, status: "Approved", docNumber, documentType }.

**Efek pembukuan/stok:** Tergantung documentType: PurchaseInvoice → faktur pembelian dibuat+posting seperti pi_create (CR Hutang Usaha 2.1.1; baris tertaut STT: DR Hutang Belum Tagih 2.1.5 @ biaya STT, selisih lewat baris Revaluation ke Persediaan/HPP; baris jasa/biaya tanpa barang dan tanpa STT: DR akun barisnya, beban atau biaya dibayar dimuka; baris isLandedCost dan biayaLain tanpa akun disebar ke baris STT menurut DPP; tidak ada yang jatuh ke Persediaan tanpa STT); ProductionRun → produksi diposting (stok bahan keluar, stok hasil masuk, WAC/HPP); SalesReturn → retur (stok masuk + pembalikan penjualan/HPP); DeliveryOrder → surat jalan (stok keluar + HPP); PurchaseReturn → retur pembelian diposting seperti pret_create (stok keluar rata-rata, JV-RB: DR Hutang Usaha/Uang Muka Pembelian atau Hutang Belum Ditagih / CR Persediaan, selisih ke 5.11; nilai dihitung ulang dari sumbernya saat disetujui); PurchaseOrder → status Draft→Submitted tanpa GL; ProductionRunEdit / PurchaseInvoiceRevisePrice → edit/revisi dieksekusi (koreksi stok/GL); SalesInvoiceCloseRemainder → tutup sisa seperti si_close_remainder sebesar sisa tagihan yang disimpan saat pengajuan (ditolak AR_ADJUSTMENT_AMOUNT_CHANGED bila sisa tagihan berubah). Tipe ai_tool:<nama> (permintaan agen via MCP) → panggilan tersimpan dijalankan sebagai PENGAJU lewat handler aslinya (efek = efek tool tersebut; bila handler menolak dengan pasti (4xx), pengajuan kembali Pending; bila eksekusi terputus tanpa jawaban pasti (timeout, jaringan, 5xx, klaim Idempotency-Key yang masih berjalan atau terputus restart), pengajuan menjadi NeedsCheck dan bisa saja sudah tercatat).

**Teks konfirmasi:** SETUJUI pengajuan {id} dan jalankan dokumennya? (efek posting sesuai tipe dokumen)

**Prasyarat**

- Capability approval.decide dan izin modul approvals (edit).
- Bukan pengaju pengajuan itu (kecuali super-admin dengan alasan minimal 10 karakter di notes), dan peran aktor = requiredRole pengajuan (atau aturan aktif yang cocok bila kosong) atau super-admin.
- Pengajuan berstatus Pending (diklaim atomik: dua keputusan bersamaan tidak pernah sama-sama dijalankan).

**Error umum**

- 403 APPROVAL_SCHEDULE_OWNER: pengajuan ini berasal dari jadwal yang tokennya dibuat aktor (pengaju AIRA Otomatis); harus disetujui orang lain, juga bila aktor super-admin. Menolaknya boleh
- 403 APPROVAL_SELF_DECISION: pengajuan ini diajukan oleh aktor sendiri (termasuk permintaan AIRA milik pemilik akun AIRA); minta pemutus lain. Super-admin boleh memutus pengajuannya sendiri hanya dengan notes berisi alasan minimal 10 karakter, yang dicatat di jejak audit; pengajuan tetap Pending
- 403 APPROVAL_ROLE_REQUIRED: aturan approval mewajibkan peran penyetuju lain (requiredRole dicatat saat pengajuan dibuat/diajukan ulang); minta pemegang peran itu atau super-admin, pengajuan tetap Pending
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
- 409 TRUE_UP_PRE_BASELINE / TRUE_UP_UNEXPLAINED: eksekusi ProductionRunEdit ditolak karena koreksi nilai persediaan pembalikan run tidak bisa dihitung otomatis (gerakan dari sebelum buku nilai, atau riwayat stok tidak menjelaskan stoknya); koreksi lewat jurnal manual akuntan, pengajuan tetap Pending
- 409 REVERSAL_NEEDS_TRUE_UP: eksekusi ProductionRunEdit ditolak karena penyelesaian HPP menyusul lama (antrean COGS backfill) yang dipicu run itu tidak bisa dibalik otomatis; koreksi lewat jurnal akuntan, pengajuan tetap Pending
- 400 PRODUCTION_COST_STANDARD_INVALID: eksekusi ProductionRun/ProductionRunEdit ditolak karena standar biaya di baris biaya sudah tidak aktif, pindah gudang, atau tidak cocok item run; minta pengaju memperbaiki baris biaya, pengajuan tetap Pending
- 403 PRODUCTION_COST_ADHOC_FORBIDDEN: eksekusi ProductionRun/ProductionRunEdit dengan baris biaya tanpa standar (ad-hoc) butuh capability production.cost_adhoc pada PENYETUJU (bukan pengaju); pengajuan tetap Pending
- 400 PRODUCTION_HPP_ABOVE_COST / PRODUCTION_PRICE_ABOVE_COST / PRODUCTION_NRV_ABOVE_COST / PRODUCTION_HPP_REASON_REQUIRED: eksekusi ProductionRun/ProductionRunEdit ditolak karena HPP manual, harga output utama, atau NRV produk samping melebihi biaya, atau tanpa alasan; pengajuan tetap Pending
- 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: eksekusi ProductionRun/ProductionRunEdit dengan HPP manual atau harga output utama diketik butuh capability production.hpp_override pada PENYETUJU (bukan pengaju); pengajuan tetap Pending

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_reject`](#appr_reject), [`appr_request_revision`](#appr_request_revision)

### appr_check

**Ringkasan:** Mengecek apakah dokumen bertipe documentType dengan nominal amount memerlukan approval, berdasarkan aturan aktif dengan ambang tertinggi yang terpenuhi.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Handler:** `GET /api/approvals/check` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<{ required: boolean, rule }.>"
}
```

**Isi hasil:** { required: boolean, rule }.

**Tool terkait:** [`appr_rules_list`](#appr_rules_list)

### appr_pending

**Ringkasan:** Memeriksa apakah sebuah dokumen sedang punya pengajuan edit yang Pending (untuk badge "Menunggu persetujuan" dan mengunci tombol edit). Hanya untuk tipe edit ProductionRunEdit, PurchaseInvoiceRevisePrice atau SalesInvoiceCloseRemainder.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Handler:** `GET /api/approvals/pending` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `documentType` | query | enum: `ProductionRunEdit`, `PurchaseInvoiceRevisePrice`, `SalesInvoiceCloseRemainder` | ya | ProductionRunEdit, PurchaseInvoiceRevisePrice atau SalesInvoiceCloseRemainder. |
| `documentId` | query | `string` | ya | ID dokumen target (production run / purchase invoice / sales invoice). |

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
  "kind": "read",
  "data": "<{ pending: { id, createdAt } | null }.>"
}
```

**Isi hasil:** { pending: { id, createdAt } | null }.

**Error umum**

- 400: documentType/documentId tidak valid

**Tool terkait:** [`appr_requests_list`](#appr_requests_list)

### appr_reject

**Ringkasan:** Menolak pengajuan Pending (status Rejected, final). Dokumen tidak dibuat. Untuk produksi dari draft, draft dikembalikan ke status Draft dengan catatan; PO kembali ke Draf. Pengaju diberi notifikasi.

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.decide`)
- **Handler:** `POST /api/approvals/requests/:id/reject` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "TOLAK pengajuan <id>? Alasan: {notes}"
}
```

**Isi hasil:** { ok, status: "Rejected", alreadyRan: true + message bila permintaan AIRA itu sudah pernah dijalankan }.

**Efek pembukuan/stok:** Tidak ada efek GL/stok (dokumen tidak pernah dibuat).

**Teks konfirmasi:** TOLAK pengajuan {id}? Alasan: {notes}

**Prasyarat**

- Capability approval.decide dan izin modul approvals (edit).
- Bukan pengaju pengajuan itu (kecuali super-admin dengan alasan minimal 10 karakter di notes), dan peran aktor = requiredRole pengajuan (atau aturan aktif yang cocok bila kosong) atau super-admin.
- Pengajuan berstatus Pending.

**Error umum**

- 403 APPROVAL_SELF_DECISION: pengajuan ini diajukan oleh aktor sendiri (termasuk permintaan AIRA milik pemilik akun AIRA); minta pemutus lain. Super-admin boleh memutus pengajuannya sendiri hanya dengan notes berisi alasan minimal 10 karakter, yang dicatat di jejak audit; pengajuan tetap Pending
- 403 APPROVAL_ROLE_REQUIRED: aturan approval mewajibkan peran penyetuju lain (requiredRole dicatat saat pengajuan dibuat/diajukan ulang); minta pemegang peran itu atau super-admin, pengajuan tetap Pending
- 403 APPROVAL_NOT_PERMITTED: aktor tidak aktif atau tidak punya izin modul approvals (edit) dan capability approval.decide
- 409 STALE_STATUS: pengajuan sudah diproses orang lain (disetujui/ditolak/diminta revisi lebih dulu); tidak ada efek, muat ulang pengajuan
- 409 APPROVAL_BUSY: pengajuan sedang diproses keputusan lain; coba lagi sebentar lagi

**Tool terkait:** [`appr_approve`](#appr_approve), [`appr_request_revision`](#appr_request_revision)

### appr_request_context

**Ringkasan:** Info pendukung dialog approval: untuk Invoice Pembelian, STT sumber per baris (nomor, tanggal, mobil, supir, harga terkunci) serta lampiran pengajuan dan lampiran STT.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Handler:** `GET /api/approvals/requests/:id/context` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<Daftar STT sumber per baris (sttLines: quantity, qtyInvoiced, qtyReturnedUnbilled, unbille>"
}
```

**Isi hasil:** Daftar STT sumber per baris (sttLines: quantity, qtyInvoiced, qtyReturnedUnbilled, unbilledQty = sisa belum ditagih, billingStatus, invoiceNumbers = Invoice aktif lain yang menagih baris itu; alreadyInvoiced terisi hanya bila baris sudah tidak punya sisa, artinya pengajuan ini akan ditolak PI_RECEIPT_LINE_BILLED) + lampiran terkait. Untuk Invoice Pembelian juga piTotals { subtotal, potonganItem, biayaLain, grandTotal, headerPotonganMismatch } dengan rumus posting (null untuk tipe lain atau payload tidak valid); headerPotonganMismatch=true berarti approve akan ditolak, minta revisi. accounts { [accountId]: { accountNumber, name } } untuk akun baris tanpa barang dan biayaLainAccountId. Untuk Invoice Pembelian dengan baris tertaut STT juga piMatch { match, variances, noteRequired, minNoteLength }: variances = pelanggaran aturan lunak (harga bersih di atas harga PO bersih + 2%, atau baris PO tertagih melebihi qty PO bersama Invoice aktif lain); noteRequired=true berarti appr_approve wajib membawa notes minimal minNoteLength karakter sebagai alasan (null tanpa baris tertaut STT).

**Tool terkait:** [`appr_request_get`](#appr_request_get)

### appr_request_create

**Ringkasan:** Membuat pengajuan approval generik untuk dokumen yang sudah ada (documentType, documentId, documentNumber, amount). Hanya dibuat bila ada aturan aktif yang cocok (jika tidak: required=false). Tidak ada payload dokumen; tidak menjalankan dokumen apa pun saat dibuat. Jalur utama (invoice pembelian, produksi, retur, surat jalan) membuat pengajuan otomatis dari endpoint dokumennya.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `edit`)
- **Handler:** `POST /api/approvals/requests` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ajukan approval <documentType> {documentNumber} senilai 1?"
}
```

**Isi hasil:** { required: true, request } atau { required: false }.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya antrian persetujuan berstatus Pending.

**Teks konfirmasi:** Ajukan approval {documentType} {documentNumber} senilai {amount}?

**Error umum**

- 400: sudah ada request approval yang pending

**Tool terkait:** [`appr_check`](#appr_check), [`appr_requests_list`](#appr_requests_list)

### appr_request_get

**Ringkasan:** Detail satu pengajuan approval beserta payload dan objek comparison (sebelum/sesudah untuk tipe edit ProductionRunEdit, PurchaseInvoiceRevisePrice & SalesInvoiceCloseRemainder).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Catatan akses:** Pengajuan orang lain hanya terlihat bila punya capability approval.view_all (selain itu 404).
- **Handler:** `GET /api/approvals/requests/:id` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<Pengajuan + comparison.>"
}
```

**Isi hasil:** Pengajuan + comparison.

**Error umum**

- 404: tidak ditemukan / bukan milik Anda

**Tool terkait:** [`appr_request_context`](#appr_request_context), [`appr_approve`](#appr_approve)

### appr_request_revision

**Ringkasan:** Meminta pengaju memperbaiki pengajuan; alasan (notes) WAJIB. Dokumen tidak dibuat. Invoice Pembelian, Retur Pembelian, Produksi, dan Purchase Order menjadi NeedsRevision dan bisa diajukan ulang. Jenis lain (permintaan AIRA, Retur Penjualan, Surat Jalan, edit produksi, revisi harga, tutup sisa) tidak bisa diajukan ulang, jadi ditutup sebagai Rejected dengan alasannya dan pengaju membuat pengajuan baru (agen: panggil tool asalnya dengan idempotencyKey baru). Untuk produksi dari draft, draft dikembalikan ke Draft dan pengajuan menjadi Rejected.

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.decide`)
- **Handler:** `POST /api/approvals/requests/:id/request-revision` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Minta revisi pengajuan <id>: <notes>"
}
```

**Isi hasil:** { ok, status: "NeedsRevision" | "Rejected" (produksi dari draft, atau jenis yang tidak bisa diajukan ulang), newRequestNeeded: true bila pengaju harus membuat pengajuan baru, dengan idempotencyKey baru; alreadyRan: true + message bila permintaan AIRA itu sudah pernah dijalankan dan tidak boleh diajukan lagi }.

**Efek pembukuan/stok:** Tidak ada efek GL/stok.

**Teks konfirmasi:** Minta revisi pengajuan {id}: {notes}

**Prasyarat**

- Capability approval.decide dan izin modul approvals (edit).
- Bukan pengaju pengajuan itu (kecuali super-admin dengan alasan minimal 10 karakter di notes), dan peran aktor = requiredRole pengajuan (atau aturan aktif yang cocok bila kosong) atau super-admin.
- Pengajuan berstatus Pending.

**Error umum**

- 403 APPROVAL_SELF_DECISION: pengajuan ini diajukan oleh aktor sendiri (termasuk permintaan AIRA milik pemilik akun AIRA); minta pemutus lain. Super-admin boleh memutus pengajuannya sendiri hanya dengan notes berisi alasan minimal 10 karakter, yang dicatat di jejak audit; pengajuan tetap Pending
- 403 APPROVAL_ROLE_REQUIRED: aturan approval mewajibkan peran penyetuju lain (requiredRole dicatat saat pengajuan dibuat/diajukan ulang); minta pemegang peran itu atau super-admin, pengajuan tetap Pending
- 403 APPROVAL_NOT_PERMITTED: aktor tidak aktif atau tidak punya izin modul approvals (edit) dan capability approval.decide
- 400: Alasan revisi wajib diisi
- 409 STALE_STATUS: pengajuan sudah diproses orang lain (disetujui/ditolak/diminta revisi lebih dulu); tidak ada efek, muat ulang pengajuan
- 409 APPROVAL_BUSY: pengajuan sedang diproses keputusan lain; coba lagi sebentar lagi

**Tool terkait:** [`appr_resubmit`](#appr_resubmit), [`appr_approve`](#appr_approve)

### appr_requests_list

**Ringkasan:** Daftar pengajuan approval, maks 100 per halaman: yang menunggu orang (Pending, NeedsCheck) selalu di atas, lalu yang terbaru. Untuk menindaklanjuti pekerjaan sendiri pakai mine = true, dan sejak untuk yang diajukan atau diputus sejak tanggal itu. Filter status: Pending, Approved, Rejected, NeedsRevision, NeedsCheck (Perlu Cek: permintaan AIRA yang eksekusinya terputus tanpa jawaban pasti, diputus manusia lewat UI Persetujuan), Executing (permintaan AIRA yang sedang dijalankan), Withdrawn (ditarik atau diganti pengajunya), Expired (permintaan AIRA yang 7 hari tidak diputus). Pengajuan dokumen yang butuh persetujuan (Invoice Pembelian, Produksi, Retur, Surat Jalan, PO, edit produksi, revisi harga PI).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `view`)
- **Catatan akses:** Tanpa capability approval.view_all hanya pengajuan milik sendiri; dengan capability (Admin) semua antrian.
- **Handler:** `GET /api/approvals/requests` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | `string` | tidak | Satu status saja; kosong = semua. |
| `mine` | query | `boolean` | tidak | true = hanya pengajuan atas nama pengguna ini. |
| `sejak` | query | `date` | tidak | Diajukan atau diputus sejak tanggal ini (YYYY-MM-DD). |
| `page` | query | `number` | tidak | Halaman (default 1). |
| `limit` | query | `number` | tidak | Baris per halaman (default dan maksimum 100). |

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
  "kind": "read",
  "data": "<Array pengajuan (documentType, documentNumber, amount, status, requester, approver/rejecte>"
}
```

**Isi hasil:** Array pengajuan (documentType, documentNumber, amount, status, requester, approver/rejecter, payload). Dengan page atau limit: { data: pengajuan[], total, page, limit }.

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_pending`](#appr_pending)

### appr_resubmit

**Ringkasan:** Pengaju memperbaiki payload lalu mengajukan ulang pengajuan berstatus NeedsRevision: status kembali Pending (dokumen baru dibuat hanya saat disetujui). Hanya tipe PurchaseInvoice, PurchaseReturn, dan ProductionRun; payload divalidasi dengan skema dokumennya. ProductionRun dengan allowNegativeStock butuh capability inventory.negative_stock pada pengaju ulang.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `edit`)
- **Catatan akses:** Hanya pengaju pengajuan itu (approval.view_all tidak cukup). Peran penyetuju dihitung ulang dari nilai baru.
- **Handler:** `PUT /api/approvals/requests/:id/resubmit` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ajukan ulang pengajuan <id> dengan payload yang sudah diperbaiki?"
}
```

**Isi hasil:** Pengajuan berstatus Pending. Invoice Pembelian: amount = grand total invoice (Σ harga akhir baris + biayaLain).

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya mengembalikan antrian ke Pending.

**Teks konfirmasi:** Ajukan ulang pengajuan {id} dengan payload yang sudah diperbaiki?

**Error umum**

- 400: hanya status Perlu Revisi
- 400: tipe dokumen tidak didukung
- 400: data invoice tidak valid, termasuk potongan header yang tidak sama dengan jumlah potonganItem per baris
- 403: bukan pengajuan Anda
- 409 SCHEDULE_OTHER_MAKER: pengajuan ini berasal dari jadwal (AIRA Otomatis) yang tokennya dibuat orang lain; hanya jadwal buatan orang itu yang bisa mengajukannya ulang. Status tetap Perlu Revisi; jangan membuat salinannya
- 403 NEGATIVE_STOCK_FORBIDDEN: payload ProductionRun meminta bypass stok minus (allowNegativeStock) tanpa capability inventory.negative_stock; status tetap Perlu Revisi
- 409 STALE_STATUS: pengajuan berubah status sejak dibaca (diajukan ulang/diputuskan bersamaan); tidak ada perubahan
- 400 PRODUCTION_COST_STANDARD_INVALID / 403 PRODUCTION_COST_ADHOC_FORBIDDEN: payload ProductionRun memuat standar biaya yang tidak valid, atau baris biaya ad-hoc tanpa capability production.cost_adhoc pada pengaju ulang; status tetap Perlu Revisi
- 400 PRODUCTION_HPP_REASON_REQUIRED / 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: payload ProductionRun memuat HPP manual atau harga output utama diketik tanpa alasan, atau tanpa capability production.hpp_override pada pengaju ulang; status tetap Perlu Revisi

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_request_revision`](#appr_request_revision)

### appr_rule_create

**Ringkasan:** Membuat aturan approval baru (documentType + ambang minAmount + role penyetuju). Mengubah kontrol persetujuan perusahaan: requiredRole menentukan siapa yang boleh memutus pengajuan bernilai >= minAmount (dicatat pada pengajuan saat dibuat). Hanya pemegang capability approval.manage_rules (default Admin).

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.manage_rules`)
- **Handler:** `POST /api/approvals/rules` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `documentType` | body | `string` | ya | Tipe dokumen yang diatur: PurchaseOrder, PaymentRequest, PurchaseInvoice, ProductionRun, SalesReturn, DeliveryOrder, PurchaseReturn, ProductionRunEdit, PurchaseInvoiceRevisePrice. |
| `minAmount` | body | `number` | ya | Ambang nominal minimum aturan berlaku (>= 0). |
| `requiredRole` | body | `string` | ya | Key peran yang wajib memutus (harus peran yang ada, mis. Admin). |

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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat aturan approval <documentType> mulai 1 oleh peran <requiredRole>?"
}
```

**Isi hasil:** Aturan yang dibuat.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; mengubah siapa yang harus menyetujui dokumen/pengajuan berikutnya (kontrol internal).

**Teks konfirmasi:** Buat aturan approval {documentType} mulai {minAmount} oleh peran {requiredRole}?

**Error umum**

- 400: documentType di luar daftar, minAmount negatif/bukan angka, requiredRole kosong atau bukan key peran yang ada

**Tool terkait:** [`appr_rules_list`](#appr_rules_list), [`appr_rule_update`](#appr_rule_update)

### appr_rule_delete

**Ringkasan:** Menghapus aturan approval. Dokumen/pengajuan di bawah ambang itu tidak lagi memerlukan persetujuan.

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.manage_rules`)
- **Handler:** `DELETE /api/approvals/rules/:id` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "HAPUS aturan approval <id>?"
}
```

**Isi hasil:** { success: true }.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; melonggarkan kontrol persetujuan (permanen).

**Teks konfirmasi:** HAPUS aturan approval {id}?

**Tool terkait:** [`appr_rules_list`](#appr_rules_list)

### appr_rule_update

**Ringkasan:** Mengubah aturan approval (documentType, minAmount, requiredRole, isActive). Hanya field yang dikirim yang berubah (kirim isActive saja untuk menonaktifkan). Pengajuan yang sudah menunggu tetap memakai peran penyetuju yang dicatat saat dibuat.

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `approvals` / `edit`, capability `approval.manage_rules`)
- **Handler:** `PUT /api/approvals/rules/:id` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `documentType` | body | `string` | tidak | Tipe dokumen (daftar sama dengan appr_rule_create). |
| `minAmount` | body | `number` | tidak | Ambang nominal (>= 0). |
| `requiredRole` | body | `string` | tidak | Key peran penyetuju (harus peran yang ada). |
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

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah aturan approval <id> (ambang {minAmount}, peran {requiredRole}, aktif {isActive})?"
}
```

**Isi hasil:** Aturan setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; mengubah kontrol persetujuan berikutnya.

**Teks konfirmasi:** Ubah aturan approval {id} (ambang {minAmount}, peran {requiredRole}, aktif {isActive})?

**Error umum**

- 400: documentType di luar daftar, minAmount negatif/bukan angka, requiredRole bukan key peran yang ada
- 404: aturan tidak ditemukan

**Tool terkait:** [`appr_rules_list`](#appr_rules_list)

### appr_rules_list

**Ringkasan:** Daftar aturan approval (documentType, minAmount, requiredRole, isActive) yang menentukan dokumen/nominal mana yang butuh persetujuan; dipakai juga untuk tahap direktur Pengajuan Pembayaran (documentType PaymentRequest).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `approvals` / `view`, capability `approval.manage_rules`)
- **Handler:** `GET /api/approvals/rules` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "read",
  "data": "<Array aturan terurut documentType lalu minAmount.>"
}
```

**Isi hasil:** Array aturan terurut documentType lalu minAmount.

**Tool terkait:** [`appr_rule_create`](#appr_rule_create), [`appr_check`](#appr_check)

### appr_withdraw

**Ringkasan:** Pengaju menarik pengajuannya sendiri yang belum disetujui (Pending atau NeedsRevision), jenis apa pun: permintaan AIRA maupun persetujuan dokumen. Statusnya menjadi Withdrawn dan tidak bisa diputus atau diajukan ulang. Untuk memperbaiki permintaan, jangan ditarik dulu: kirim panggilan yang benar dengan argumen menggantikan.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `approvals` / `edit`)
- **Catatan akses:** Hanya pengaju pengajuan itu; tidak butuh approval.decide.
- **Handler:** `POST /api/approvals/requests/:id/withdraw` (src/routes/approvals.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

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
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tarik pengajuan <id>? Permintaan itu tidak akan dijalankan."
}
```

**Isi hasil:** { ok: true, id, status: "Withdrawn" }.

**Efek pembukuan/stok:** Tidak ada efek GL/stok: yang diajukan belum pernah dijalankan. PO kembali menjadi Draf biasa, dan draf produksi kembali ke Draft.

**Teks konfirmasi:** Tarik pengajuan {id}? Permintaan itu tidak akan dijalankan.

**Error umum**

- 404: pengajuan tidak ada atau milik orang lain
- 409 STALE_STATUS: pengajuan sudah disetujui, ditolak, ditarik, kedaluwarsa, sedang dijalankan, atau Perlu Cek; tidak ada perubahan
- 409 SCHEDULE_OTHER_MAKER: pengajuan ini berasal dari jadwal yang tokennya dibuat orang lain

**Tool terkait:** [`appr_request_get`](#appr_request_get), [`appr_requests_list`](#appr_requests_list)

