# Entaris — Project Instructions

## Overview

Entaris (Enterprise Agentic Reasoning Integrated System) — sistem ERP penuh untuk mengelola operasi perusahaan (penjualan, pembelian, inventori, keuangan) untuk UKM hingga enterprise. Modul lengkap: penjualan (Quotation→SO→DO→Invoice), pembelian (PO→GR→PI), inventori/gudang (Stock Opname/Transfer), keuangan (COA/GL/Payments/Bank Recon/Fixed Assets), Approvals/Audit Trail. Full-stack TypeScript app dengan pembukuan double-entry otomatis sebagai fondasi setiap transaksi.

## Brand

- Nama produk: **Entaris** — tagline "Agentic Reasoning System"; agen AI: **AIRA**; pembuat: PT Arah Karya Sinergi.
- Arah desain UI (kepribadian, kepadatan, warna, huruf, sudut, ikon, gerak): `DESIGN.md`.
- Panduan merek, logo & warna: `docs/brand/entaris/README.md` (logo "Anyaman ∇" — tiga bilah menganyam segitiga terbalik; navy `#1B2B48`, biru `#3D8BE0`).
- Pengenal teknis lama `simple-erp` (nama proses pm2, nama project Docker Compose, prefiks file backup `simple_erp_*`) sengaja dipertahankan — jangan diganti tanpa migrasi di sisi deploy.

## Tech Stack

- **Frontend**: React 19 + TypeScript + Vite + TailwindCSS 4 + TanStack Query 5
- **Backend**: Node.js 20 + Express 5 + TypeScript + Prisma 7
- **Database**: PostgreSQL 16
- **Auth**: JWT di cookie httpOnly + CSRF token (double-submit `csrf-token` cookie → header `X-CSRF-Token`) + bcrypt, roles: Admin / Accountant / StaffProduksi / Viewer
- **Testing**: Vitest (unit), Playwright (E2E)
- **Deploy**: Docker Compose (multi-stage build)

## Project Structure

```
entaris/
├── server/           # Express API + Prisma ORM
│   ├── src/
│   │   ├── routes/       # 43 top-level route files (77 .ts total incl. subfolders)
│   │   ├── middleware/    # auth, auditTrail, rateLimiter
│   │   ├── utils/        # schemas (Zod), documentNumber, accountBalance
│   │   ├── ai/           # registry tool AIRA (aira-tool-router.json = SUMBER TUNGGAL katalog tool), types, validasi
│   │   │   └── catalog/  # inventori route statis, denylist, ekstraksi Zod, generator docs/ai-tools
│   │   ├── constants/    # system account numbers
│   │   └── lib/          # prisma client, logger (Pino)
│   ├── scripts/ai-tools/ # CLI katalog: inventory-routes.ts, generate-docs.ts (output scratch di out/, gitignored)
│   └── prisma/
│       ├── schema.prisma   # 111 models
│       ├── seed.ts
│       └── migrations/
├── client/           # React SPA
│   └── src/
│       ├── pages/        # 80 page files
│       ├── components/   # 147 components (modals, widgets, reports)
│       ├── contexts/     # CompanySettings, Theme
│       ├── hooks/        # useHotkeys
│       └── lib/          # api (Axios), exportExcel, pdf
├── scripts/          # backup, restore, setup-backup
└── docs/             # brand, audits, ERD, ai-tools (katalog tool AIRA/MCP — dibangkitkan)
```

## System Accounts (JANGAN DIHAPUS/DIUBAH)

Akun-akun berikut digunakan untuk auto GL posting. Defined in `server/src/constants/accountNumbers.ts`:

| Code | Nama | Fungsi |
|------|------|--------|
| 1.1.1-5 | Petty Cash, Bank BRI/Mandiri/BRI2/BCA | Cash/Bank accounts |
| 1.2.1 | Piutang Usaha (Dagang) | Auto-debit on sales invoice |
| 1.2.6 | Piutang Belum Ditagih | Role `UNBILLED_RECEIVABLE`: hanya diisi akrual akhir bulan Surat Jalan yang belum ditagih; tertutup untuk semua jurnal manual |
| 1.3 | Uang Muka Pembelian | Vendor deposit account |
| 1.4.0 | Persediaan (Umum) | Inventory account |
| 1.5.6 | Uang Muka Karyawan | Role EMPLOYEE_ADVANCE — debit saat Pengajuan Pembayaran uang muka/perjalanan dinas dibayar; tertutup untuk jurnal manual (hanya Pengajuan, baris kasbon Buku Kas, dan saldo awal per karyawan tanpa jurnal) |
| 2.1.1 | Hutang Usaha (Dagang) | Auto-credit on purchase invoice |
| 1.5.3 | PPN Masukan | Role `TAX_INPUT`: PPN pembelian yang dikreditkan (perusahaan PKP) |
| 2.2.1 | PPN Keluaran | Role `TAX_OUTPUT` |
| 2.2.8 | Hutang Reimburse Karyawan | Role `EMPLOYEE_REIMBURSE_PAYABLE`: reimbursement yang disetujui, belum dibayar |
| 2.2.3 | Hutang Pembelian Belum Ditagih | Role `ACCRUED_PAYABLE`: accrual saat STT/BPB submit, reversed saat PI submit (nomor ikut pemetaan Akun Sistem) |
| 4.1 | Penjualan | Auto-credit on sales revenue |
| 4.2 | Pendapatan Jasa | Service revenue |
| 5 | Beban Pokok Penjualan | Akun grup. Role `COGS` harus menunjuk akun rinci di bawahnya (mis. 5.1); akun grup ditolak saat posting |
| 5.11 | Selisih Harga Pembelian | Role `PURCHASE_PRICE_VARIANCE`: porsi selisih harga PI/revisi atas barang yang sudah keluar (porsi yang masih di stok masuk Persediaan), `services/purchasePriceVariance.ts` |
| 5.13 | Varians Produksi | Role `PRODUCTION_VARIANCE`: HPP yang diketik di bawah hitungan sistem |
| 6.18 / 6.42 / 6.43 | Sumbangan / Sampel dan Promosi / Penggantian Barang Rusak | Role `DONATION_EXPENSE`, `SAMPLE_EXPENSE`, `REPLACEMENT_EXPENSE`: biaya Surat Jalan jenis itu |
| 6.38 / 6.44 | Selisih Persediaan / Kehilangan Persediaan | Role `INVENTORY_VARIANCE` (opname lebih di atas batas wajar) dan `INVENTORY_LOSS` (opname kurang di atas batas wajar). Nomor seed instalasi baru; instalasi lama memetakan menurut arti akunnya (bisa 6.37), jangan menurut nomor |
| 3.1 | Ekuitas Saldo Awal | Opening balance contra account (import/setup) |
| 3.2 | Laba Ditahan | Retained earnings (year-end closing) |
| 3.4 | Laba Tahun Berjalan | Computed current year profit |

## Double-Entry Bookkeeping Rules

Every transaction MUST produce balanced debit/credit GL entries:
- **Surat Jalan submit** (`services/deliveryCost.ts`): HPP dijurnal saat barang keluar, bukan saat Invoice, di tanggal Surat Jalan. Penjualan: DR HPP (`COGS`) / CR Persediaan (`JV-COGS-<SJ>`). Sampel, Sumbangan, Pengganti: DR akun jenisnya / CR Persediaan, ditambah DR akun yang sama / CR PPN Keluaran atas biayanya bila kena PPN. Pindah gudang dan titipan mentah: tanpa jurnal
- **Sales Invoice submit**: DR Piutang (1.2.1) / CR Penjualan (4.1) / CR PPN Keluaran (2.2.1). Tidak memposting HPP; satu Surat Jalan bisa ditagih sebagian
- **Akrual akhir bulan** (`services/revenueAccrual.ts`, job 01.20 dan kunci periode): barang terkirim yang belum ditagih DR Piutang Belum Ditagih (1.2.6) / CR Penjualan / CR PPN Keluaran di hari terakhir bulan, dibalik tanggal 1. Mati selama `delivery_accrual_from` kosong
- **Tutup sisa Surat Jalan**: kurang diterima = tanpa jurnal, PPN gugur; diterima tapi tidak ditagih = DR HPP / CR PPN Keluaran
- **Retur sebelum ditagih** (dari Surat Jalan): DR Persediaan / CR akun yang dipakai Surat Jalannya; tanpa 4.3 dan tanpa piutang
- **Purchase Invoice submit** (legacy/standalone): DR Persediaan (1.4.0) / CR Hutang (2.1.1)
- **PPN Masukan** per baris (PO, Invoice Pembelian, aset): dikreditkan = DR 1.5.3; tidak dikreditkan = masuk harga barang atau aset; dipakai bersama = dibagi menurut persentase di Pengaturan. Non PKP: seluruhnya masuk harga
- **Stok opname**: kurang dalam batas wajar DR HPP, di atasnya DR 6.44; lebih dalam batas CR HPP, di atasnya CR 6.38; lawannya Persediaan. Batas wajar = rata-rata susut produksi 12 bulan
- **Produksi dengan HPP di bawah hitungan sistem**: selisihnya DR 5.13, dengan alasan dan persetujuan Super Admin
- **Reimbursement disetujui**: DR akun beban / CR 2.2.8 di tanggal nota; dibayar: DR 2.2.8 / CR Kas/Bank
- **Koreksi tahun yang sudah tidak bisa dibuka** (sesudah 30 April): lawan 3.2 Laba Ditahan (`services/correctionTarget.ts`)
- **STT/BPB submit** (Phase 2+): DR Persediaan (1.4.0) / CR Hutang Belum Tagih (`ACCRUED_PAYABLE`, default 2.2.3) — accrual
- **PI submit from STT** (Phase 3+): DR Hutang Belum Tagih (`ACCRUED_PAYABLE`) @ akrual yang dibalik + selisih harga (PI aktual − akrual) dibagi per item (E3-R10, `services/purchasePriceVariance.ts`): porsi barang masih di stok DR/CR Persediaan (Revaluation), porsi barang sudah keluar DR/CR 5.11 (`PURCHASE_PRICE_VARIANCE`), tidak pernah HPP / CR Hutang Usaha (2.1.1)
- **Payment receive**: DR Kas/Bank (1.1.x) / CR Piutang (1.2.1)
- **Payment pay**: DR Hutang (2.1.1) / CR Kas/Bank (1.1.x)
- **Journal Entry**: Manual balanced entries
- **Tagihan EAM diposting** (Pengajuan Pembayaran > tab Tagihan EAM, finance `payment_request` edit; pajak kendaraan / servis EAM / MR sparepart): JOURNAL = DR akun beban / CR Kas/Bank (lunas); PURCHASE_INVOICE = DR akun beban / CR Hutang Usaha (2.1.1), dilunasi lewat modul Pembayaran; batal posting = void jurnal/faktur. Service log `source='IMPORT'` TIDAK masuk antrian (sudah di GL). Satu-satunya jalur posting: `services/gaFinance.ts` via `services/gaBillQueue.ts`; alias `/api/ga/finance` dan modul RBAC `ga_finance` sudah dihapus (klien hanya mengalihkan bookmark `/ga/finance`)
- **Pengajuan Pembayaran dibayar**: DR akun beban per baris (atau DR Uang Muka Karyawan 1.5.6 utk CASH_ADVANCE/TRAVEL) / CR Kas/Bank (1.1.x); batal bayar = void jurnal
- **Pertanggungjawaban uang muka diposting** (realisasi R vs uang muka A): DR akun beban per baris (R) / CR Uang Muka Karyawan 1.5.6 (min(R,A)); R<A: + DR Kas/Bank (A−R) / CR 1.5.6 (A−R) (pengaju mengembalikan sisa); R>A: + CR Kas/Bank (R−A) (kurang bayar dibayar perusahaan); R=A tanpa baris kas. Satu jurnal seimbang; batal posting = void jurnal. Setiap uang muka yang dibayar (`kind` CASH_ADVANCE/TRAVEL) membuka pertanggungjawaban; jenis uang muka tanpa `requiresSettlement` ditolak saat disimpan.

Never create unbalanced GL entries. Always verify total debit === total credit.

## Purchase Flow (Phase 4+)

End-to-end procurement document chain:

```
PO (planning, no GL/stock)
  ↓ optional link
STT/BPB (stok masuk + accrual hutang)
  ↓ optional link
PI (harga aktual + variance + real AP)
  ↓
Payment Pay
```

Each step is **independent** — staff bisa skip PO, atau buat PI standalone
(legacy mode, masih jalan). Untuk PI yang ter-link ke STT:
- Stok TIDAK dibuat ulang (sudah dari STT)
- JV reverse accrual + selisih harga: porsi stok ke Persediaan, porsi terpakai ke 5.11
- Tagihan per baris STT dan qty (E5-R12): baris PI `billingMode` `partial` (tagihan bertahap, tanpa refaksi) atau `final`/kosong (penutup). Status tagihan STT = `goods_receipts.billing_status` (Unbilled/Partial/Billed) + `goods_receipt_items.qty_invoiced`, dihitung ulang oleh `services/purchaseBillingSync.ts` (satu-satunya penulis). `STT.invoiceId` hanya tampilan (PI aktif pertama), jangan dipakai sebagai filter tagihan.

Cancel cascade:
- PO cancel → STT tetap valid
- STT cancel → reverse stok + JV. Block kalau invoice link Paid, atau selama ada alokasi biaya perolehan aktif ke barisnya (`GR_LANDED_COST_ACTIVE`, 409)
- PI cancel → qty yang ditutupnya kembali ke sisa STT (qty_invoiced + billing_status dihitung ulang, invoiceId pindah ke PI aktif lain / kosong); tautan baris PI ke STT TETAP disimpan; STT-owned stok tidak terganggu. Ditolak `PI_LEGACY_REVISION_ACTIVE` (409) selama ada jurnal revisi harga lama tanpa `sourceKey` yang masih aktif; ditolak `PI_HAS_ACTIVE_RETURNS` selama ada Retur Pembelian aktif atas PI itu (juga untuk revisi harga)

Revisi harga PI (E5-R13, `services/purchaseInvoiceRevise.ts`): nilai baris dihitung ulang penuh (harga, diskon, PPN, PPh, potongan; qty tidak), delta = nilai baru − nilai terposting (`amount` + `landed_share` tersimpan; baris yang `amount`-nya tidak cocok dengan syaratnya sendiri ditolak `PI_REVISE_AMOUNT_DRIFT`), selisih barang lewat `postPurchaseVarianceInTx('PurchaseRevision')`; selisih baris biaya perolehan yang direvisi dibagi ke baris STT menurut DPP; satu jurnal `JV-<noPI>-REV-<n>` lewat `postJournal`, dicatat di `purchase_invoice_revisions`; sisa hutang lewat `setPurchaseInvoiceOutstandingInTx` (tanpa clamp; porsi revisi turun yang melebihi sisa hutang menjadi kredit Supplier: DR Uang Muka Pembelian ber-`partyId` di jurnal revisi, Payment `VendorDeposit` tanpa jurnal milik revisi (`credit_payment_id`) + baris alokasi negatif kredit itu di PI, `services/purchaseRevisionCredit.ts`; batal Pay/aplikasi UM atas PI itu hanya melepas dari kredit yang belum dipakai bagian yang membuat sisa hutang melebihi grand total (sebagian bila lebih besar) dengan jurnal `JV-<noPI>-REV-<n>-REL[-k]`; bila kredit yang belum dipakai tidak cukup ditolak `PI_REVISION_CREDIT_ACTIVE`, begitu juga batal PI; revisi di tengah pembatalan `PI_REVISION_CREDIT_RACE` 409). Antrean approval menyimpan `previewTotalDelta` + `previewToCredit` + `previewLines` (pratinjau dalam transaksi rollback); approve dengan selisih atau kredit beda > Rp 0,01 ditolak `REVISION_PREVIEW_CHANGED`. Invoice Rp 0 berstatus Paid tanpa pembayaran dan tetap bisa dibatalkan.

Batal Retur Pembelian (E5-R15, `services/purchaseReturnCancel.ts`): kunci Payment kredit retur (langkah 0) lalu PI (1a), klaim retur, mutasi keluar dibalik (`trueUp: 'replay'`, true-up ke HPP bila barang item sudah keluar lagi), `JV-<RB>` di-void, sisa hutang PI naik lagi, kredit Supplier dilepas (`releaseVendorCreditInTx`, ditolak bila sudah dipakai/di-refund), retur dari STT mengembalikan `qty_returned_unbilled`/`accrual_returned`. Batal UM yang merupakan kredit retur ditolak `DEPOSIT_FROM_PURCHASE_RETURN`; STT yang batch-nya diretur terblokir lewat `movementConsumers`.

Alokasi biaya perolehan (E5-R14, `services/purchaseLandedCost.ts`): tiap porsi baris `isLandedCost`/`biayaLain` tanpa akun per baris STT tercatat di `purchase_landed_cost_allocations` (submit: `revision_id` NULL; revisi: baris baru untuk selisihnya, baris lama tidak ditimpa), menunjuk Revaluation yang membawanya. Posting tetap di submit/revisi; batal PI hanya menandai `is_cancelled`. Voucher lintas Supplier (`services/purchaseLandedTargets.ts`): baris `isLandedCost` + `landedTargets` (baris STT Supplier mana pun, `landedBasis` DPP/QTY) diposting sebagai Revaluation `PurchaseLandedCost` atas mutasi STT tujuan (porsi terpakai ke 5.11), header STT tujuan dikunci bersama STT Invoice (langkah 1b); revisi Invoice seperti itu ditolak `PI_REVISE_LANDED_EXTERNAL`.

Historical PI (sebelum refactor) di-backfill jadi virtual STT (`isLegacyBackfill=true`).
JV asli tetap apa adanya, stockMovement tetap ref ke PurchaseInvoice.

## Approval Gate

- `needsApproval(role)` (role tanpa capability `approval.bypass`, default hanya Admin) → dokumen tidak dibuat saat submit; payload disimpan di `ApprovalRequest` dan dieksekusi saat approve (`services/approvalDecision.ts`, aktor = pengaju). Dibuat-baru: `PurchaseInvoice`, `ProductionRun`, `SalesReturn`, `DeliveryOrder`.
- Mutasi dokumen existing juga di-gate (`services/approvalEditRequests.ts`): `ProductionRunEdit` (PUT production-runs/:id → `editProductionRunInTx`), `PurchaseInvoiceRevisePrice` (POST invoices/:id/revise-price → `revisePurchaseInvoiceInTx`) dan `SalesInvoiceCloseRemainder` (POST sales/invoices/:id/close-remainder → `closeInvoiceRemainderInTx` sebesar sisa tagihan yang disimpan saat pengajuan, `services/arAdjustmentApproval.ts`). `documentId`/`documentNumber` terisi saat request; payload = body asli + `_before` (snapshot untuk perbandingan, dibuang sebelum validasi Zod). Satu pengajuan Pending per target (409). `GET /approvals/requests/:id[/context]` mengembalikan `comparison`; `GET /approvals/pending` untuk badge/disable tombol. Tipe baru tidak bisa "Minta Edit"/resubmit.
- **Input produksi = DRAFT dulu** (`production_run_drafts`, `services/productionRunDraft.ts`, `routes/inventory/productionRunDrafts.ts`): `POST /inventory/production-runs` selalu membuat draft (`DPR-YYYYMM-NNNN`, status `Draft`) tanpa efek stok/GL/WAC/COGS/laporan/OEE — draft tidak terhubung ke konsumen `ProductionRun`. Posting = `POST /production-runs/drafts/:id/post`: role bypass → `submitProductionRunInTx` langsung (201, draft `Posted` + `postedRunId`); non-bypass → `ApprovalRequest` `ProductionRun` (202, draft `PendingApproval`). Approve → run dibuat + draft `Posted` (`approvalDecision`); reject/minta-revisi → draft kembali `Draft` + `lastError`. Klaim draft atomik (`updateMany` where status `Draft`) → tak bisa dobel-posting. Cek stok terjadi saat posting; saat simpan hanya `warnings`. Antrian `ProductionRun` lama (tanpa draft) tetap bisa di-approve. Edit run yang sudah diposting tetap lewat `PUT /:id` (+ approval).
- Menambah aksi finansial baru pada dokumen existing → lewatkan `needsApproval` + tipe edit baru, jangan hanya `requireCap`.

## Katalog Tool AIRA/MCP (`docs/ai-tools/`)

- Registry tunggal: `server/src/ai/aira-tool-router.json` (default semua `enabled:true`; override per tool via `AiToolConfig` / `PATCH /api/ai/config/tools/:name`). Tiap route API baru **wajib** punya tool di registry **atau** entri di `server/src/ai/catalog/denylist.ts` (alasan wajib) — kalau tidak, test `aiToolsCatalog` / `npm run ai-tools:check` gagal.
- Tool write/critical wajib `confirm_template` + `postingEffect` + `draftCapable`; `params` diturunkan dari Zod/query; `toolset` salah satu dari 14 toolset (termasuk `obrolan`); tier: read=Auto, write=Draft/Approve, critical=Wajib-Approve.
- Setelah mengubah registry/panduan (`docs/ai-tools/_guides/*.md`): `cd server && npm run ai-tools:docs` lalu commit. Jangan edit `docs/ai-tools/*.md` hasil generate secara manual. Arsitektur MCP: `docs/ai-tools/ARSITEKTUR-MCP.md`; panduan klien MCP: `docs/ai-tools/PANDUAN-KLIEN-MCP.md`.

## AIRA sebagai MCP Server (`/mcp`)

- **Satu endpoint** `POST /mcp` (Streamable HTTP stateless; `server/src/mcp/`), dipasang SEBELUM auth `/api` di `index.ts`. Semua tool registry non-denylist + meta-tool `cari_tool`/`dokumen_tool`/`whoami`/`pratinjau_tool` (+ `panggil_tool` mode ringkas `X-Entaris-Tools: compact`). `pratinjau_tool({tool,args})` (`mcp/preview.ts`) memvalidasi seperti panggilan sungguhan (tier, RBAC, argumen) tanpa menjalankan apa pun dan mengembalikan `tindakan` (baca/draft/persetujuan/langsung), `perlu_konfirmasi`, teks `konfirmasi` dari `confirm_template`, `efek`, `rincian`; dipakai klien untuk kartu konfirmasi sebelum aksi tulis. Tidak ada endpoint per-toolset.
- **Identitas**: `Authorization: Bearer entmcp_…` (token per profil engine AIRA; hanya sha256 disimpan; signing secret AES-256-GCM, kunci dari env `MCP_SECRET_KEY` / fallback `JWT_SECRET`) + **actor assertion** bertanda tangan per panggilan (`X-Entaris-Actor` base64url JSON `{v,uid,ch,gf,ts,nonce,ref}` + `X-Entaris-Actor-Sig` HMAC-SHA256 hex; TTL 120 dtk; nonce sekali pakai di tabel `mcp_nonces`; boleh juga di `params.arguments._entaris_actor[_sig]`). Tanpa assertion = aktor default token atau 401. User wajib `airaEnabled`; level `airaTier` (`read`/`standard`/`direct`), `airaJabatan` untuk persona.
- **Eksekusi** = handler Express asli lewat loopback dengan JWT 120 dtk atas nama aktor (`via:'mcp'` → `audit_trail.via/via_meta`). Jangan membuat jalur eksekusi tool lain; RBAC/validasi/`needsApproval` harus tetap lewat handler normal.
- **Tier**: read langsung; write langsung hanya bila `draftCapable`; write non-draft + semua critical → `ApprovalRequest` `ai_tool:<nama>` (payload `{tool,args,handler,confirm,actor,via}`), dieksekusi sebagai PENGAJU asli saat disetujui (`mcp/approve.ts` dipanggil `services/approvalDecision.ts`). Level `direct` = langsung (tetap RBAC); `gf=true` menurunkan `direct`→`standard`.
- Kill switch `AiSetting.agenticEnabled` (503 tiap panggilan), rate limit per token (in-memory), body 256 KB, riwayat `mcp_call_logs` (hash argumen), `idempotencyKey` untuk tool tulis. Admin REST: `/api/ai/mcp/*` (`rbac.manage`); UI: Pengaturan → AIRA (MCP) + Manajemen Pengguna (Akses AIRA).
- Jalur lama sudah dipensiunkan sepenuhnya: `/api/ai/router`, A3 HMAC, `x-aira-service-token`, whitelist/kanal, proxy panel chat, serta tabel `ai_whitelist`, `ai_executed_runs` dan kolom lama `ai_settings` (migrasi `2026101500000`). Kanal dikelola engine AIRA; jejak panggilan ada di `mcp_call_logs`.
- `whoami` mengembalikan `identity_prompt` (blok identitas tepercaya; engine wajib menyuntikkannya tiap giliran untuk kanal non-panel). `mcp_call_logs` menyimpan `ref` (assertion) + `card` (petunjuk kartu hasil, juga ada di `structuredContent.card`).

## Panel Chat AIRA (`/aira`, `/api/ai/chat/*`)

- **Entaris menyimpan sesi & pesan sendiri** (`chat_sessions`, `chat_messages`, `chat_attachments`; migrasi loose `2026101400000_chat_sessions.sql`), per pengguna; kepemilikan ditegakkan di setiap query (sesi orang lain = 404). Agen dipanggil lewat API kompatibel-OpenAI (`POST {AIRA_ENGINE_URL}/v1/chat/completions`, stream) — ENV saja: `AIRA_ENGINE_URL`, `AIRA_ENGINE_KEY`, opsional `AIRA_ENGINE_MODEL`, `AIRA_ENGINE_TIMEOUT_MS`, `AIRA_ENGINE_TURN_SECRET`, `AIRA_CHAT_*` (lihat `docs/ai-tools/PANEL-CHAT.md`). Pengaturan > AIRA (MCP) hanya menampilkan status engine baca-saja.
- Kode: `server/src/services/chat/` (contextWindow murni, summaryService inkremental, engineClient, turnPrepare/turnRun, sessionService, messageStore, toolEvents, retention), `routes/ai/chat.ts` (tipis), `routes/chatHistory.ts` (handler tool MCP `chat_cari_riwayat`/`chat_ambil_sesi`, toolset `obrolan`, hanya sesi milik aktor), `ai/identityBlock.ts`.
- **Blok identitas tepercaya** disusun server dari DB pada SETIAP giliran dan dikirim sebagai pesan `system` pertama; konten `system`/`developer` dari browser dibuang, penanda palsu dinetralkan, blok tidak pernah disimpan/ditampilkan; `actorSnapshot` disimpan di pesan pengguna. Perubahan format blok → naikkan `IDENTITY_BLOCK_VERSION`.
- Durabilitas: pesan pengguna disimpan SEBELUM agen dipanggil; teks asisten di-flush bertahap dan difinalkan ok/aborted/error; satu giliran per sesi (lease DB, 409). Konteks agen = identitas + ringkasan inkremental + pesan terbaru dalam anggaran token; ringkasan gagal tidak pernah membuang pesan diam-diam.
- Tes: unit (`services/chat/__tests__`, `ai/__tests__/identityBlock`, `mcp/__tests__/cards|callToolRefCard`), integrasi DB (`__tests__/integration/chat*.integration.test.ts`, perlu `DATABASE_URL`) dengan agen tiruan reusable `src/__tests__/helpers/mockAgent.ts` (dapat memanggil `/mcp` dengan assertion bertanda tangan).
- Klien: `pages/AiraChat.tsx` + `components/aira/*` (daftar sesi, pesan + Markdown aman, kartu generik `CardParts`, composer, banner offline).
- **Kartu konfirmasi aksi tulis**: event engine `aira.confirm` → `parts.confirm` + tombol Ya/Batal (`ConfirmCard`); jawaban lewat `konfirmasi_id`/`konfirmasi_pilihan` di `/stream`, diklaim sekali per sesi (`services/chat/confirmCard.ts`) lalu diteruskan ke engine sebagai `metadata.konfirmasi`. Detail: `docs/ai-tools/PANEL-CHAT.md`.

## Buku Kas dari Nota (Draft Buku Kas)

- Foto/nota buku kas dibaca engine AIRA (atau ditempel/CSV di UI) -> **draft** `DKB-YYYYMM-NNNN` (`cash_book_drafts` + `cash_book_draft_rows`), TANPA efek GL. Kode: `utils/cashBookRules.ts` (aturan murni), `services/cashBookDraft.ts` (buat/ubah/buang), `services/cashBookDraftPost.ts` (posting + belajar), `services/cashBookDraftList.ts`, `routes/cashBookDrafts.ts` (`/api/cash-book-drafts`, izin modul `journal`), UI `pages/CashBookDrafts.tsx` + `pages/CashBookDraftReview.tsx` + `components/cash-book/`.
- Arah DR/CR **deterministik di kode**, tidak pernah dari LLM; arah = kolom masuk/keluar:

| txnType | arah | jurnal |
|---|---|---|
| `pengeluaran` | keluar | DR akun lawan (beban) / CR kas |
| `pemasukan` | masuk | DR kas / CR akun lawan |
| `uang_muka` | keluar | DR Uang Muka Karyawan (1.5.6, role `EMPLOYEE_ADVANCE`) / CR kas |
| `terima_kasbon` | masuk | DR kas / CR Uang Muka Karyawan |
| `lainnya` | keluar / masuk | DR akun usulan / CR kas (masuk: DR kas / CR akun usulan); selalu `needsReview` |

- Akun usulan default via Akun Sistem `OTHER_EXPENSE` (kas keluar) / `OTHER_INCOME` (kas masuk), kas = akun yang dipetakan role `CASH`, dicocokkan per id, tanpa cadangan awalan 1.1 (`assertCashAccount` -> `systemAccounts.isCashAccountId`, galat `CASH_ACCOUNT_NOT_MAPPED`; sama dengan Pengajuan Pembayaran, E2-R19). Jangan hardcode nomor akun.
- `needsReview`: keyakinan < 0,7, `lainnya`, jenis bertentangan dengan arah (jenis dikoreksi + akun engine dibuang), akun kosong/default/tak dikenal, kemungkinan duplikat. Baris tak valid secara struktur (nominal <= 0, masuk dan keluar sekaligus, tanggal salah, > 300 baris) menolak seluruh pembuatan dengan `rowErrors`.
- **Pola terpelajari** (`cash_book_learned_maps`): saat posting, baris yang akun/jenisnya dipilih atau ditegaskan manusia (`userEdited`) di-upsert (`hits`++; akun berbeda = timpa, `hits`=1); dipakai bila engine tak memberi akun / keyakinan rendah, tidak menimpa akun berkeyakinan tinggi dari engine.
- Posting = satu jurnal seimbang per baris via `postJournalInTx` (tahun buku terbuka per tanggal baris, atas nama pemosting), satu transaksi, klaim atomik; `partial=true` -> `PartiallyPosted`. MCP: tool `kas_*` (`kas_draft_posting` critical = antrian persetujuan untuk aktor Standar); `kas_buat_draft_dari_baris` mencatat `createdVia='mcp'`, `sourceRef` dari `ref` actor assertion.

## Coding Conventions

### Backend
- Routes in `server/src/routes/` — one file per domain
- Validation with Zod schemas in `server/src/utils/schemas.ts`
- All mutations must pass through `auditTrail` middleware
- Use Prisma ORM, avoid `$queryRaw` unless absolutely necessary
- Document numbers auto-generated via `server/src/utils/documentNumber.ts`
- Logger: use Pino (`server/src/lib/logger.ts`), never `console.log`

### Frontend
- Pages in `client/src/pages/`, components in `client/src/components/`
- API calls via Axios instance (`client/src/lib/api.ts`) with `withCredentials` (auth cookie) + CSRF header interceptor
- Server state with TanStack Query (useQuery/useMutation)
- UI: TailwindCSS utility classes, Lucide icons, Sonner toasts
- Reports support PDF export (@react-pdf/renderer) and Excel export

### Language
- **UI text**: Bahasa Indonesia
- **Code** (variables, functions, comments): English
- **Git commits**: English (conventional commits)

## Rilis & Versi

- Sumber kebenaran versi = `APP_VERSION` di `client/src/lib/version.ts`. `node scripts/bump-version.js patch|minor|major|X.Y.Z` menyinkronkan `version.ts` + `package.json` + `package-lock.json` (server & client). Teks changelog TETAP ditulis manual: `CHANGELOG.md` (`## [X.Y.Z] - tanggal`), entri `CHANGELOG` di `version.ts`, dan kembarannya di `changelog.en.ts`.
- `node scripts/bump-version.js --check` (juga job CI `version`) gagal bila ada yang tidak sinkron. `--notes X.Y.Z` mencetak catatan rilis dari CHANGELOG.md.
- Alur rilis: branch `release/X.Y.Z` -> bump + changelog -> PR -> merge -> `git tag -a vX.Y.Z <commit-merge> && git push origin vX.Y.Z`. Workflow `.github/workflows/release.yml` otomatis memverifikasi tag (harus di main & sama dengan APP_VERSION) lalu menerbitkan GitHub Release dari CHANGELOG.md.

## Development Commands

```bash
# Server (from server/)
npm run dev              # Dev server with hot reload
npm run build            # Compile TypeScript
npm run lint             # ESLint gate (--max-warnings 0): fails on any NEW violation not baselined in eslint-suppressions.json
npm run lint:prune       # Drop stale baseline entries after fixing violations (commit the JSON)
npm run test             # Run Vitest
npm run prisma:migrate   # Create new migration
npm run seed             # Seed database
npm run typecheck        # Type-check server termasuk test, per potongan (satu tsc penuh butuh > 6 GB)
npm run db:loose         # Jalankan migrasi .sql lepas yang belum tercatat (_loose_sql_migrations)
node prisma/upgrade-database.mjs  # Jalur upgrade lengkap (migrate deploy, SQL lepas, pemeriksaan); dipakai deploy.sh dan kedua entrypoint, aplikasi tidak dinyalakan bila gagal
npm run ai-tools:inventory  # Inventori STATIS semua route API (+guard) -> scripts/ai-tools/out/route-inventory.json
npm run ai-tools:docs       # Bangkitkan docs/ai-tools/ dari registry (idempoten; commit hasilnya)
npm run ai-tools:check      # Drift guard: docs mutakhir + test route<->registry (juga dijalankan CI setelah test)

# Client (from client/)
npm run dev              # Vite dev server :5173
npm run build            # Production build
npm run lint             # ESLint gate (--max-warnings 0): fails on any NEW violation or warning not baselined in eslint-suppressions.json
npm run lint:prune       # Drop stale baseline entries after fixing violations (commit the JSON)
npx tsc -b               # Type-check
npm test                 # Vitest

# CI: .github/workflows/ci.yml (PR + push to main)
#   client: npm ci, lint, tsc -b, test, build
#   server: npm ci, prisma generate, lint, tsc --noEmit, vitest (unit only; integration needs Postgres), ai-tools:check
# Lint baseline workflow: existing violations (mostly legacy `any`) live in
# {client,server}/eslint-suppressions.json (server baseline is mostly legacy `any`). NEW violations and
# ANY warning fail `npm run lint`. After fixing old ones run `npm run lint:prune` in that package and
# commit the JSON. Never re-run `--suppress-all` to silence new code; use a targeted
# `eslint-disable-next-line <rule> -- <reason>` only for justified false positives.

# API smoke test (from root; butuh server jalan, curl + jq)
API_PASSWORD=... ./test-api.sh           # baca-saja: auth, CSRF, bahasa, semua route GET tanpa parameter (dari inventori route)
API_PASSWORD=... ./test-api.sh --write   # + alur tulis yang membersihkan sendiri (dev/staging saja)

# Docker (from root)
docker compose up -d --build    # Full stack
docker compose logs -f app      # View logs
```

## Default Credentials (Dev/Seed)

| Email | Password | Role |
|-------|----------|------|
| admin@entaris.demo | Adminentaris123!dsw | Admin |
| staff@entaris.demo | Admin123! | Accountant |
| produksi@entaris.demo | Admin123! | StaffProduksi |
| viewer@entaris.demo | Admin123! | Viewer |

## Agent Workflow (Recommended)

1. **Planning**: Use `planner` agent for complex features
2. **TDD**: Use `tdd-guide` agent — write tests first
3. **Implementation**: Write code
4. **Review**: Use `typescript-reviewer` + `code-reviewer` agents
5. **Security**: Use `security-reviewer` agent (financial data!)
6. **Database**: Use `database-reviewer` agent for Prisma/SQL changes
7. **E2E**: Use `e2e-runner` agent with Playwright
8. **Commit**: Follow conventional commits format

## Out of Scope

- HRD (absensi, payroll) — handled by third-party app
