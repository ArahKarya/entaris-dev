# Toolset: Sistem (`sistem`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan edit manual. Panduan alur: `docs/ai-tools/_guides/`.

Endpoint MCP target: `/mcp/sistem` · 20 tool (read 15, write 4, critical 1)

## Tujuan

Toolset **sistem** memuat fungsi pendukung yang aman diakses agen: Jejak Audit, notifikasi pribadi, pencarian universal, profil perusahaan, diagnostik integritas data (health check), dan lampiran dokumen. Hampir semuanya read-only. Fungsi administratif yang berbahaya (login, user/role, backup, reset data, konfigurasi AI/Telegram) sengaja TIDAK tersedia sebagai tool; lihat bagian "Yang sengaja tidak dibuka" dan `DENYLIST.md`.

## ALUR BISNIS

### Peta tool

| Kebutuhan | Tool | Risiko | Izin |
|---|---|---|---|
| Siapa mengubah apa dan kapan | `audit_list`, `audit_get`, `audit_summary`, `audit_facets` | read | modul `audit` (view; default Admin) |
| Notifikasi saya | `notif_list`, `notif_types`, `notif_unread_count` | read | semua user login (milik sendiri) |
| Tandai notifikasi dibaca | `notif_read`, `notif_read_all` | write | semua user login (milik sendiri) |
| Cari dokumen/mitra/akun | `search_global` | read | semua user login, hasil difilter izin |
| Profil perusahaan | `set_company_get` | read | semua user login |
| Ubah profil perusahaan | `set_company_update` | critical | modul `settings` (edit; default Admin) |
| Cek integritas data | `hc_run`, `hc_preview` | read | modul `audit` (view; default Admin) |
| Metadata lampiran dokumen | `att_list`, `att_counts`, `att_invoice_related` | read | semua user login |
| Ambil isi lampiran | `att_download_link` | read | lihat dokumen induk |
| Lampirkan berkas ke dokumen | `att_upload` (sampai ±180 KB, atau dari panel chat), `att_upload_link` (sampai 5 MB) | write | edit dokumen induk |

### Jejak Audit

- Middleware `auditTrail` mencatat otomatis mutasi (`POST`, `PUT`, `PATCH`, `DELETE`) dari user yang login yang BERHASIL (status 2xx) dan dijawab dengan JSON; baris audit ditulis sebelum respons dikirim. Percobaan yang ditolak (4xx) atau gagal (5xx) tidak tercatat. Bila penulisan baris audit gagal, transaksinya tetap berhasil dan kegagalan dicatat di log server dengan request id. Reset data dan restore backup hanya dicatat di log server (beserta nama cadangan pengamannya), bukan di jejak audit. Baris audit tidak bisa diubah atau dihapus (trigger database). Satu baris berisi: `userId` (+ nama/email), `action` (`CREATE` untuk POST, `UPDATE` untuk PUT/PATCH, `DELETE`), `entityType` (segmen pertama URL, mis. `sales`, `purchase`, `payments`, `payment-requests`), `entityId` (id dari respons, atau dari snapshot sebelum perubahan, atau `N/A`), `oldValues` (snapshot sebelum perubahan untuk dokumen/master terdaftar), `newValues` (isi respons), `ipAddress`, `userAgent`, `createdAt`.
- Nilai rahasia (password, token, service token, bot token, dsb.) di-redact menjadi `[REDACTED]` sebelum disimpan, begitu juga tiket di tautan unduh dan unggah berkas.
- `audit_list` memfilter `userId`, `action`, `entityType`, `search` (ID entitas), `startDate`/`endDate`; paging default 50, maks. 200; urut terbaru. `audit_facets` memberi pilihan nilai filter; `audit_summary` menghitung per aksi dengan filter yang sama.
- Pembacaan (GET) tidak dicatat. Aksi AIRA lewat tool juga tercatat sebagai mutasi biasa pada user yang diwakili.
- Karena `entityType` berasal dari URL, penelusuran dokumen tertentu paling mudah dengan `search=<id dokumen>`.

### Notifikasi

- Notifikasi bersifat per user; tool hanya menyentuh milik pemanggil.
- Jenis yang dibuat sistem antara lain `invoice_overdue` (faktur jatuh tempo), `low_stock` (stok di bawah minimum), `guarantee_due` (jaminan proyek jatuh tempo), `po_overdue` (PO melewati tanggal kirim). Pemeriksaan harian berjalan 07:00 WIB lewat scheduler dengan dedup 24 jam; pemicu manual `POST /notifications/check` tidak dibuka sebagai tool.
- `notif_list` tanpa parameter = 50 terbaru + `unreadCount`; dengan `page/limit/isRead/type/search` = daftar berpaging (default 25, maks. 100).
- `notif_read` dan `notif_read_all` hanya membalik flag `isRead`; tidak ada efek GL/stok. Dua tool ini tetap risk write agar tercatat di audit dan tunduk pada kebijakan tier.

### Pencarian universal (`search_global`)

- Minimal 2 karakter (kurang dari itu = hasil kosong). `limit` default 10, maks. 20 per jenis.
- Selalu mencari mitra dan akun COA; faktur penjualan (no. faktur/catatan), faktur pembelian, pembayaran, dan jurnal hanya jika pemanggil punya izin view modulnya (`sales_invoice`, `purchase_invoice`, `payment`, `journal`). Pengecekan gagal = jenis itu dikosongkan (fail-closed).
- Gunakan sebagai langkah pertama untuk menerjemahkan nama/nomor yang disebut user menjadi ID, lalu panggil tool detail.

### Profil perusahaan

- `set_company_get` mengembalikan record tunggal (slug `default`): nama, alamat, kontak, NPWP, mata uang (`defaultCurrency`, selalu dikembalikan `IDR`), `fiscalYearStartMonth`, logo (base64, bisa berukuran MB), dan `invoiceSettings` (rekening bank/catatan kaki/tanda tangan pada cetak faktur).
- `set_company_update` adalah UPSERT PENUH, bukan patch: field yang tidak dikirim di-reset (alamat, telepon, email, NPWP menjadi kosong; `fiscalYearStartMonth` menjadi 1; `companyName` menjadi "Perusahaan Anda" bila kosong). Selalu ambil nilai sekarang dengan `set_company_get` lalu kirim ulang seluruh nilai, kecuali mata uang: jangan kirim `currency`. `dateFormat` diterima skema tetapi tidak disimpan.
- Pembukuan hanya rupiah: mata uang perusahaan selalu disimpan IDR. `currency` tidak perlu dikirim; nilai selain `IDR` ditolak 400. Hal yang sama berlaku untuk mata uang akun (`coa_create`, `coa_update`) dan pengajuan pembayaran (`payreq_create`, `payreq_update`: "Pengajuan hanya rupiah").
- Diklasifikasikan critical karena memengaruhi dokumen berikutnya (awal tahun fiskal, NPWP, rekening bank yang tercetak di faktur) dan merupakan konfigurasi global.

### Health check (diagnostik integritas)

`hc_run` menjalankan pemeriksaan paralel: `ALE vs JournalItem Sync` (baris ledger tiap jurnal vs baris jurnalnya, di seluruh buku; tiap temuan punya sebab: `no-ledger`, `ledger-without-journal`, `cancelled-active-ale`, `legacy-stt-pair` (STT yang dibatalkan dengan cara lama lewat jurnal `-CXL`), `draft-with-ale`, `amount-differs`; `warning` bila semua temuan `legacy-stt-pair` di tahun terbuka, menunggu skrip data STT lama `e1-stt-cancel-model` yang dijalankan atas persetujuan akuntan, selain itu `error`), `Account Balance Drift` (`account-balance-drift`: saldo tersimpan akun vs jumlah ledger aktif sepanjang masa, semua tahun buku; untuk akun laba rugi detail menyebut sumbangan tahun tertutup. Tutup dan buka tahun buku tidak mengubah saldo tersimpan), `Unbalanced Journal Entries` (jurnal terposting dengan debit != kredit), `Orphan ALE Entries` (entri ledger yang dokumen sumbernya sudah tidak ada), `Stock vs Movement Mismatch` (stok item vs jumlah pergerakan stok), `Drift Stok per Gudang` (stok total item vs jumlah stok per gudang), `Legacy COGS Queue` (sisa antrean HPP lama: `error` bila antrean milik Invoice batal masih terbuka atau jurnal penyelesaiannya yang punya baris nilai stok masih aktif dan masih bisa dikoreksi skrip; `warning` untuk antrean Invoice aktif, jurnal dari sebelum buku nilai, jurnal yang juga milik Invoice aktif, yang diputus lewati oleh akuntan, dan jurnal yang tidak bisa lagi dikoreksi skrip (barangnya sudah keluar atau periodenya terkunci); dibereskan skrip `e11-cogs-queue-legacy` atas persetujuan akuntan), `AR vs Subledger` (Piutang di Buku Besar vs sisa tagihan invoice per Customer), `Customer Deposit vs Subledger` (Uang Muka Customer di Buku Besar vs sisa uang muka per Customer), `Customer Deposit Counter` (saldo uang muka tersimpan Customer, yang ditawarkan "Gunakan Uang Muka", vs sisa uang muka), `AP vs Subledger` (Hutang di Buku Besar vs sisa tagihan invoice pembelian + saldo awal hutang + jurnal manual per Supplier, termasuk sisi hutang mitra Customer & Supplier; ketiga cek ini hanya deteksi, berstatus `warning`, dan memakai saldo hari ini; cek tutup buku `ap-subledger` memakai rumus yang sama dengan baseline), `Accrued Payable vs Receipts` (Hutang Belum Ditagih di Buku Besar per Supplier vs akrual STT Submitted bukan titipan yang belum ditagih: `round(qty x biaya terkunci, 2)` − akrual yang dibalik baris Invoice aktif − akrual yang diambil retur dari STT; STT backfill lama dianggap 0; selisih lama dari STT yang dibatalkan dengan cara lama juga muncul di sini dan sudah ditandai cek tutup buku `legacy-stt-cancel`), `Vendor Deposit vs Subledger` (Uang Muka Pembelian di Buku Besar per Supplier, dan saldo uang muka tersimpan mitra, masing-masing vs sisa uang muka: nilai − pemakaian aktif − refund; detail memuat `gl_difference` dan `counter_difference`); kedua cek pembelian ini hanya deteksi, berstatus `warning`, memakai saldo hari ini, dan belum menahan tutup buku, `ALE vs Fiscal Year` (baris ledger sebuah jurnal yang dibukukan ke Fiscal Year selain yang memuat hari bisnis WIB-nya; hanya deteksi, tanpa kode `hc_preview` dan tanpa perbaikan; `warning` selama semua tahun terkait masih terbuka, `error` begitu ada tahun yang sudah ditutup), `Fixed Assets vs GL` (per akun, saldo aset tetap dan akumulasi penyusutan di Buku Besar hari ini vs register aset menurut tanggal jurnal; baris `note` = `legacyDisposed` adalah harga dan akumulasi aset lama yang dilepas tanpa jurnal dan masih tertinggal di Buku Besar, hanya bila selisihnya memuat nilai penuh aset itu; baris tanpa `note` adalah selisih yang tidak bisa dipastikan berasal dari pelepasan lama, misalnya jurnal manual ke akun aset atau aset yang terdaftar tanpa jurnal; pesan menyebut jumlah aset lama yang belum dipastikan serta jumlah, nilai, dan nomor (paling banyak 5) semua aset yang dilepas tanpa jurnal, yang sendirinya bukan temuan: pelepasannya bisa sudah dijurnal manual, atau tertutup selisih berlawanan di akun yang sama, jadi minta akuntan memeriksa buku besar akunnya sebelum menjurnal pelepasan itu; `warning`), `Depreciation Journals` (jurnal penyusutan aktif yang tidak ditunjuk baris jadwal mana pun, biasanya bulan yang diposting dobel; dikoreksi akuntan, jangan dibalik sendiri; `warning`), `Fixed Asset Accumulated Drift` (akumulasi penyusutan tersimpan aset vs akumulasi awal + penyusutan yang jurnalnya aktif; `warning`), `Project Guarantees vs GL` (per akun Uang Jaminan Proyek, termasuk akun bekas perannya: saldo Buku Besar hari ini vs sisa jaminan di daftar jaminan; `difference` = `gl` − `register`; `warning`, hanya deteksi. Kolom `note`: `remapResidue` = jaminan atau settlement yang dibatalkan sesudah ikut terbawa pemindahan peran, atau yang bertanggal sesudah hari ini; sapu akun bekas perannya dengan `sysacct_sweep`. `sharedAccount` = akun itu juga dipakai peran Akun Sistem lain, jadi saldonya memuat jumlah peran itu; petakan Uang Jaminan ke akun tersendiri dan jangan daftarkan selisihnya. `accountUnknown` = jaminan tanpa akun tersimpan karena jurnal setornya tidak ditemukan; datanya perlu dibetulkan sebelum settlement. Tanpa `note`: `difference` positif biasanya jaminan lama yang belum didaftarkan, daftarkan dengan `pg_create` `registerOnly: true`; selain itu jurnal manual di akun jaminan, ditinjau akuntan), `Non-Journal Ledger Entries` (baris ledger bertipe dokumen seperti Sales Invoice, Purchase Invoice, atau Payment, bukan jurnal; per tipe, dengan jumlah dokumen yang juga tercatat lewat jurnalnya sendiri di tahun buku yang sama (JV-<nomor> atau jurnal pembayarannya) sehingga terhitung ganda, dan jumlah dokumen yang mungkin ganda karena semua barisnya mirip baris jurnal lain (akun, mitra, hari, nominal sama; hanya laporan); `warning`; daftar per dokumen ada di audit ledger, seksi `nonJournalAle`, dan dokumen ganda menahan tutup buku lewat cek `non-journal-ale-duplicate`), `Employee Advances vs GL` (saldo Uang Muka Karyawan 1.5.6 di Buku Besar vs uang muka per karyawan dari Pengajuan Dana dan kasbon Buku Kas, per akun, hari ini; `warning`; `note` = `remapResidue`: sisa di akun bekas peran, sapu dengan `sysacct_sweep`; `sharedAccount`: akun juga dipakai peran akun sistem lain; tanpa `note` = ada jurnal ke akun itu di luar kedua modul, atau saldo lama yang belum dirinci; rincian per karyawan lewat `payreq_advances_ledger`), `Party Outstanding Drift` (sisa saldo tersimpan mitra vs hitungan saldo awal + invoice + jurnal manual; `warning`), `Reimbursement Payable vs GL` (Hutang Reimburse Karyawan di Buku Besar per akun vs reimbursement yang sudah disetujui dan dibukukan tetapi belum dibayar + kelebihan belanja pertanggungjawaban yang belum dilunasi, saldo hari ini; `warning`; `note` = `remapResidue`: sisa pemindahan akun, sapu dengan `sysacct_sweep`; selisih lain berasal dari jurnal yang ditulis langsung ke akun itu), `Reports Agree` (laporan keuangan per hari ini dari Buku Besar saling cocok: Neraca seimbang, Laba Rugi dari awal tahun buku berjalan = Laba Tahun Berjalan di Neraca, kas awal + kenaikan bersih Arus Kas = kas akhir, dan kas akhir = baris akun kas (peran CASH) di Neraca; `error` bila ada yang beda; detail hanya perbandingan yang gagal, `comparison` = `balanceSheet` / `profitLoss` / `cashFlow` / `cashFlowClosing` dengan `value`, `counterpart`, `difference`. Laba Rugi = angka laporan Laba Rugi: semua jurnal di akun pendapatan/beban, tiap akun ditempatkan menurut hierarki laporan (akun pendapatan di bawah induk beban mengurangi laba, akun yang induknya bukan pendapatan/beban tidak terhitung); Neraca tanpa jurnal tutup buku dan per root type, jadi `profitLoss` beda bila jurnal tutup buku menyentuh akun laba rugi atau akun laba rugi berada di bawah induk root type lain), `Aging vs GL` (per mitra, Piutang dan Hutang: invoice + saldo awal + penyesuaian manual pada aging hari ini vs saldo Buku Besar mitra itu, termasuk baris tanpa mitra; `warning`, karena riwayat yang tidak bisa direkonstruksi memang masuk baris selisih aging), `Aging vs Stored Outstanding` (invoice penjualan dan pembelian yang sisa tagihan tersimpannya berbeda dengan sisa hasil rekonstruksi aging dari semua pembayaran, uang muka, retur, dan penyesuaian, termasuk yang bertanggal sesudah hari ini; invoice bertanggal sesudah hari ini ikut diperiksa; `warning`), `Required Database Triggers` (trigger append-only `audit_trail` ada dan aktif; hanya deteksi, tidak bisa diperbaiki dari aplikasi, pesannya menyebut langkah pemulihan), dan `Required Database Constraints` (constraint yang menolak total negatif di Invoice, Penawaran, Sales Order, dan Proforma: `error` bila hilang; `warning` dengan `problem` `not-validated` selama tabelnya belum divalidasi, artinya dokumen baru sudah dicek tetapi dokumen lama bertotal negatif mungkin masih ada. Dokumen itu dibatalkan dari menunya (Invoice yang ditolak menunya, atau yang jurnalnya di tahun buku tertutup atau periode terkunci: jangan ubah totalnya, tunggu keputusan akuntan), lalu tabelnya divalidasi operator lewat skrip `e11-sales-total-validate` atas persetujuan akuntan). Status keseluruhan: `ok`, `warning`, atau `error`. `count` tiap pemeriksaan adalah jumlah temuan seluruhnya; `details` paling banyak 20 baris. Semua pemeriksaan hanya mendeteksi; koreksi selisih lewat jurnal di periode berjalan atau skrip perbaikan. Satu-satunya perbaikan otomatis adalah hitung ulang saldo akun (`account-balance-drift`): `hc_preview` (`check` = `account-balance-drift`; check lain ditolak 400) menunjukkan apa yang akan diubah. Perbaikan (`POST /health-check/fix/:check`) sengaja tidak tersedia untuk agen: ia menimpa saldo tersimpan, hanya menulis akun yang selisih (baris ledger tidak berubah), dan butuh capability `doc.cancel` (tanpa itu 403); Admin menjalankannya setelah meninjau pratinjau. Ia hanya menulis selisih yang dijelaskan tutup/buka tahun buku (`class` = `closed-year` di pratinjau); selama ada baris `unexplained` (termasuk setiap selisih akun neraca) seluruh perbaikan ditolak dengan `STORED_BALANCE_REVIEW_REQUIRED`, dan baris itu ditinjau akuntan lewat skrip `e2-stored-balance-recalc` (`--include-unexplained`). Perbaikan massal ALE (`ale-sync`, `orphan-ale`) sudah dihapus.

### Lampiran

- `att_list(referenceType, referenceId)`: metadata berkas yang melekat pada satu dokumen. Jenis referensi yang diizinkan saat unggah: `payment`, `journal`, `purchase_invoice`, `sales_invoice`, `sales_order`, `delivery_order`, `goods_receipt`, `cash_book_draft_row`, `approval_request`, dan beberapa lainnya.
- **Lampiran yang ikut berpindah:** berkas pada baris Draft Buku Kas (`cash_book_draft_row`, `referenceId` = `rows[].id`) pindah ke jurnal barisnya saat diposting; bila drafnya dibuang, berkasnya tetap di baris itu dan tidak bisa ditambah. Berkas pada permintaan yang menunggu (`approval_request`, `referenceId` = `approvalId`) pindah ke dokumennya sesudah disetujui; permintaan yang tidak menghasilkan satu dokumen (data master, draft buku kas yang menjadi beberapa jurnal) tetap menyimpannya. Sesudah pindah, `att_list` pada baris atau permintaannya kosong: cari di dokumennya.
- `att_counts`: jumlah lampiran per daftar ID (POST hanya karena membawa array; tidak mengubah data, di katalog `safeNonGet`).
- `att_invoice_related(type=sales|purchase, id)`: lampiran faktur + bukti pembayaran/deposit yang dialokasikan ke faktur itu.
- `att_upload_link(referenceType, referenceId, fileName, mimeType)`: untuk foto nota atau PDF yang terlalu besar bagi `att_upload`. Jawabannya url yang berlaku 5 menit dan sekali pakai; kirim isi berkas mentah ke sana dengan HTTP PUT. Berkas baru terlampir sesudah unggahan dijawab 201. Unggahan yang ditolak (terlalu besar, jenis salah, terputus) tidak menyimpan apa pun dan url yang sama masih bisa dicoba selama belum kedaluwarsa. Bila jawabannya tidak sampai atau berupa 410 (`UPLOAD_LINK_USED`), berkasnya mungkin sudah terlampir: periksa `att_list` dulu, jangan langsung meminta tautan baru. Tautan mengikuti setelan Admin untuk `att_upload` (pengajuan pembayaran: `payreq_attachment_add`). Tool ini tidak bisa lewat persetujuan: bila disetel wajib disetujui, jawabannya `UPLOAD_LINK_NOT_DELIVERABLE` dan pengguna mengunggah sendiri di layar Entaris. Juga untuk bukti pengajuan pembayaran: `referenceType` `payment_request` atau `payment_request_settlement`.
- Saat berkas datang, izin diperiksa ulang: AIRA menyala, token belum dicabut, Akses AIRA dan level pengguna, dan izin edit dokumennya. Unggahan yang berhasil tercatat di Jejak Audit dengan `via` = `mcp`.
- `att_download_link(attachmentId)`: url unduh yang berlaku 5 menit, sekali pakai.
- Menghapus lampiran dokumen tidak tersedia sebagai tool. Respons metadata juga memuat path internal berkas; abaikan, jangan diteruskan ke pengguna akhir.

### PDF dokumen dan laporan

`doc_pdf_get` membuat PDF yang sama dengan tombol PDF di aplikasi dan menjawab tautan yang berlaku 5 menit, sekali pakai: ambil dengan HTTP GET, lalu teruskan berkasnya, bukan tautannya. Tautan habis: panggil lagi.

- Dokumen: `docId` = ID dokumennya, bukan nomornya. `docType` proforma_invoice untuk tagihan uang muka, delivery_order untuk Surat Jalan, goods_receipt untuk STT.
- Laporan: `docId` = periodenya. Laba rugi, neraca saldo, dan arus kas `YYYY-MM-DD..YYYY-MM-DD`; neraca dan laporan harian `YYYY-MM-DD`; umur piutang atau hutang `Customer@YYYY-MM-DD` atau `Supplier@YYYY-MM-DD`.
- Haknya sama dengan membuka dokumen atau laporannya, dan diperiksa lagi saat PDF dibuat.

### Yang sengaja tidak dibuka

Autentikasi (`/api/auth/*`), administrasi user dan role (`/api/users`, `/api/roles`), backup/restore, reset & data dummy, impor massal, konfigurasi AIRA/Telegram, endpoint publik (QR aset, formulir inquiry), hapus lampiran, probe `/health` dan `/api/version`, `GET /api/settings/runtime` (info server), `GET /api/settings/check-update` (menjalankan git fetch), ekspor `.xlsx`, dan pemicu job notifikasi. Alasan tiap entri ada di `DENYLIST.md`.

### Jebakan umum

- Jejak audit memuat `oldValues`/`newValues` yang bisa berisi data sensitif (nama, email, nilai transaksi). Ringkas, jangan menempelkan seluruh JSON ke chat grup.
- `audit_*` dan `hc_*` default hanya untuk Admin; Accountant mendapat 403 kecuali izin `audit` diberikan.
- `att_list` tidak memeriksa izin per jenis dokumen (semua user login boleh membaca metadata) sehingga hormati kebijakan data-access AIRA pada lapisan atas.
- `set_company_update` tanpa membaca nilai lama akan menghapus data profil (lihat di atas).

### Peta istilah

| Istilah Indonesia | Istilah kode/sistem |
|---|---|
| Jejak Audit | `AuditLog` / tabel `audit_trail` |
| Notifikasi | `Notification` |
| Profil perusahaan | `CompanySettings` (slug `default`) |
| Tahun fiskal | `fiscalYearStartMonth` |
| Lampiran | `TransactionAttachment` |
| Cek kesehatan data | health check (`/api/health-check`) |
| ALE | `AccountingLedgerEntry` (entri buku besar) |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`att_counts`](#att_counts) | read | - | `POST /api/attachments/counts` |
| [`att_download_link`](#att_download_link) | read | - | `POST /api/attachments/download-link` |
| [`att_invoice_related`](#att_invoice_related) | read | - | `GET /api/attachments/invoice/:type/:id/related` |
| [`att_list`](#att_list) | read | - | `GET /api/attachments/:referenceType/:referenceId` |
| [`att_upload`](#att_upload) | write | ya | `POST /api/attachments/json` |
| [`att_upload_link`](#att_upload_link) | write | ya | `POST /api/attachments/upload-link` |
| [`audit_facets`](#audit_facets) | read | - | `GET /api/audit-logs/facets` |
| [`audit_get`](#audit_get) | read | - | `GET /api/audit-logs/:id` |
| [`audit_list`](#audit_list) | read | - | `GET /api/audit-logs` |
| [`audit_summary`](#audit_summary) | read | - | `GET /api/audit-logs/summary` |
| [`hc_preview`](#hc_preview) | read | - | `GET /api/health-check/preview/:check` |
| [`hc_run`](#hc_run) | read | - | `GET /api/health-check` |
| [`notif_list`](#notif_list) | read | - | `GET /api/notifications` |
| [`notif_read`](#notif_read) | write | tidak | `PATCH /api/notifications/:id/read` |
| [`notif_read_all`](#notif_read_all) | write | tidak | `PATCH /api/notifications/read-all` |
| [`notif_types`](#notif_types) | read | - | `GET /api/notifications/types` |
| [`notif_unread_count`](#notif_unread_count) | read | - | `GET /api/notifications/unread-count` |
| [`search_global`](#search_global) | read | - | `GET /api/search` |
| [`set_company_get`](#set_company_get) | read | - | `GET /api/settings/company` |
| [`set_company_update`](#set_company_update) | critical | tidak | `PUT /api/settings/company` |

## Rincian tool

### att_counts

**Ringkasan:** Hitung jumlah lampiran per dokumen secara batch (POST hanya karena body berisi daftar ID; tidak mengubah data).

- **Risk / tier:** `read` / Auto (POST murni baca)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `view`)
- **Catatan akses:** Tanpa guard modul/dokumen: semua user login dapat membaca metadata lampiran (tidak ada cek izin per jenis dokumen). Isi berkas tidak diekspos sebagai tool.
- **Handler:** `POST /api/attachments/counts` (src/routes/attachments.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `referenceType` | body | `string` | ya | Jenis dokumen induk, mis. sales_invoice |
| `referenceIds` | body | `array<string>` | ya | Daftar ID dokumen induk |

**Contoh pemanggilan**

```json
{
  "tool": "att_counts",
  "args": {
    "referenceType": "<referenceType>",
    "referenceIds": []
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<Objek {referenceId: jumlah}; {} bila input kosong.>"
}
```

**Isi hasil:** Objek {referenceId: jumlah}; {} bila input kosong.

**Tool terkait:** [`att_list`](#att_list)

### att_download_link

**Ringkasan:** Buat TAUTAN UNDUH isi satu lampiran (PDF/JPG/PNG/WebP). Mengembalikan url bertanda tangan (berlaku 5 menit, sekali pakai), fileName, mimeType, size. Agen mengunduh url itu dengan HTTP GET biasa tanpa header otorisasi. Izin = membaca dokumen induk lampiran. Cari id lampiran lewat att_list / payreq_get.

- **Risk / tier:** `read` / Auto (POST murni baca)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `view`)
- **Catatan akses:** Pemeriksaan view dokumen induk saat membuat tautan DAN saat mengunduh.
- **Handler:** `POST /api/attachments/download-link` (src/routes/attachmentLinks.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `attachmentId` | body | `string` | ya | ID lampiran (UUID) dari att_list / payreq_get. |

**Contoh pemanggilan**

```json
{
  "tool": "att_download_link",
  "args": {
    "attachmentId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{url, fileName, mimeType, size, expiresInSeconds, oneTimeUse, warning?}. url sudah absolut>"
}
```

**Isi hasil:** {url, fileName, mimeType, size, expiresInSeconds, oneTimeUse, warning?}. url sudah absolut bila PUBLIC_BASE_URL terisi.

**Tool terkait:** [`att_list`](#att_list), [`att_counts`](#att_counts), [`payreq_get`](pengajuan-pembayaran.md#payreq_get)

### att_invoice_related

**Ringkasan:** Semua lampiran terkait satu faktur: lampiran faktur sendiri + lampiran tiap pembayaran/deposit yang dialokasikan ke faktur tersebut (bukti transfer).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `view`)
- **Catatan akses:** Tanpa guard modul/dokumen: semua user login dapat membaca metadata lampiran (tidak ada cek izin per jenis dokumen). Isi berkas tidak diekspos sebagai tool.
- **Handler:** `GET /api/attachments/invoice/:type/:id/related` (src/routes/attachments.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `type` | path | `string` | ya | sales atau purchase |
| `id` | path | `string` | ya | ID faktur |

**Contoh pemanggilan**

```json
{
  "tool": "att_invoice_related",
  "args": {
    "type": "<type>",
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{invoice[] (source=invoice), payments[] (source=payment + info {paymentNumber, paymentType>"
}
```

**Isi hasil:** {invoice[] (source=invoice), payments[] (source=payment + info {paymentNumber, paymentType, date, status})}.

**Error umum**

- 400: type harus 'sales' atau 'purchase'

**Tool terkait:** [`att_list`](#att_list)

### att_list

**Ringkasan:** Daftar metadata lampiran (nama berkas, tipe, ukuran, pengunggah, waktu) untuk satu dokumen. referenceType: payment, journal, purchase_invoice, sales_invoice, sales_order, delivery_order, goods_receipt, cash_book_draft_row, approval_request, dll.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `view`)
- **Catatan akses:** Tanpa guard modul/dokumen: semua user login dapat membaca metadata lampiran (tidak ada cek izin per jenis dokumen). Isi berkas tidak diekspos sebagai tool.
- **Handler:** `GET /api/attachments/:referenceType/:referenceId` (src/routes/attachments.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `referenceType` | path | `string` | ya | Jenis dokumen induk, mis. sales_invoice \| purchase_invoice \| payment \| journal \| sales_order \| delivery_order \| goods_receipt |
| `referenceId` | path | `string` | ya | ID dokumen induk |

**Contoh pemanggilan**

```json
{
  "tool": "att_list",
  "args": {
    "referenceType": "<referenceType>",
    "referenceId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<Array lampiran {id, referenceType, referenceId, fileName, mimeType, fileSize, createdAt, u>"
}
```

**Isi hasil:** Array lampiran {id, referenceType, referenceId, fileName, mimeType, fileSize, createdAt, user{fullName}}. Catatan: ikut membawa filePath/storedName internal.

**Tool terkait:** [`att_counts`](#att_counts), [`att_invoice_related`](#att_invoice_related)

### att_upload

**Ringkasan:** Melampirkan SATU berkas (JPG/PNG/WebP/PDF, maks. 5 MB, maks. 5 berkas per dokumen) ke dokumen transaksi apa pun. referenceType: payment, journal, purchase_invoice, sales_invoice, sales_order, delivery_order, goods_receipt, quotation, proforma_invoice, purchase_order, sales_return, purchase_return, stock_transfer, stock_opname, production_run, fixed_asset, cash_book_draft_row, approval_request. Dua cara: (1) tanpa contentBase64 → salin lampiran dari panel chat Entaris pengguna ini (default: lampiran pada pesan chat saat ini, atau pilih dengan chatAttachmentId); (2) contentBase64+fileName → isi berkas dibawa langsung (batas body MCP 256 KB ≈ 180 KB berkas; lebih besar pakai att_upload_link). Jenis berkas ditentukan dari isi, bukan nama. Nota satu baris Draft Buku Kas: cash_book_draft_row + id barisnya (rows[].id); berkasnya pindah ke jurnal saat baris diposting. Permintaan yang menunggu persetujuan: approval_request + approvalId; berkasnya tampil bagi pemutus dan pindah ke dokumennya sesudah disetujui. Izin = edit pada modul dokumen induk. Untuk pengajuan pembayaran pakai payreq_attachment_add.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `edit`)
- **Catatan akses:** Butuh izin edit modul dokumen induk (approval_request: hanya pengaju). Lampiran chat harus milik pengguna yang sama.
- **Handler:** `POST /api/attachments/json` (src/routes/attachments.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `referenceType` | body | `string` | ya | Jenis dokumen induk: payment, journal, purchase_invoice, sales_invoice, sales_order, delivery_order, goods_receipt, quotation, proforma_invoice, purchase_order, sales_return, purchase_return, stock_transfer, stock_opname, production_run, fixed_asset, cash_book_draft_row, approval_request. |
| `referenceId` | body | `string` | ya | ID dokumen induk (UUID). |
| `fileName` | body | `string` | tidak | Nama berkas (wajib bila contentBase64 diisi; opsional untuk mengganti nama lampiran chat). |
| `contentBase64` | body | `string` | tidak | Isi berkas base64 (tanpa/dengan prefix data:). Maks. ±180 KB karena batas body MCP; kosongkan untuk memakai lampiran panel chat. |
| `mimeType` | body | `string` | tidak | Petunjuk jenis (image/jpeg, image/png, image/webp, application/pdf); ditolak bila tak cocok dengan isi berkas. |
| `chatAttachmentId` | body | `string` | tidak | ID lampiran panel chat milik pengguna ini. Kosong → lampiran pada pesan chat yang sedang berjalan. |

**Contoh pemanggilan**

```json
{
  "tool": "att_upload",
  "args": {
    "referenceType": "<referenceType>",
    "referenceId": "<id>"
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
  "confirm": "Lampirkan berkas ke <referenceType> <id>?"
}
```

**Isi hasil:** Metadata lampiran tersimpan (array 1 elemen: id, fileName, mimeType, fileSize, referenceType, referenceId).

**Efek pembukuan/stok:** Tidak ada efek GL/stok; berkas tersimpan sebagai lampiran pengajuan.

**Teks konfirmasi:** Lampirkan berkas ke {referenceType} {referenceId}?

**Error umum**

- 400: Tidak ada lampiran pada pesan chat ini
- 400: Maksimal 10 lampiran per pengajuan
- 400: File tidak dikenali sebagai JPG/PNG/WebP/PDF
- 400: Ukuran file maksimal 5 MB
- 400: pengajuan tidak bisa diedit
- 413: body MCP > 256 KB (pakai att_upload_link atau lampiran chat)

**Tool terkait:** [`att_list`](#att_list), [`att_counts`](#att_counts), [`att_download_link`](#att_download_link), [`payreq_attachment_add`](pengajuan-pembayaran.md#payreq_attachment_add)

### att_upload_link

**Ringkasan:** Buat TAUTAN UNGGAH untuk melampirkan SATU berkas (JPG/PNG/WebP/PDF, maks. 5 MB) ke satu dokumen. Pakai ini untuk foto nota atau PDF di atas ±180 KB yang tidak muat di att_upload / payreq_attachment_add. Mengembalikan url bertanda tangan (berlaku 5 menit, sekali pakai). Kirim isi berkas mentah ke url itu dengan HTTP PUT tanpa header otorisasi (bukan formulir, bukan base64); jawaban 201 memuat id lampirannya, dan baru saat itu berkas terlampir. Url hanya ditampilkan sekali: bila hilang, minta tautan baru dengan idempotencyKey baru. Bila jawaban unggahannya tidak sampai atau berupa 410, periksa att_list (pengajuan pembayaran: payreq_get) sebelum mengirim lagi. Izin = edit pada modul dokumen induk (pengajuan pembayaran: hanya pengajunya, selama masih bisa diedit), diperiksa saat tautan dibuat DAN saat berkas datang.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `attachments` / `edit`)
- **Catatan akses:** Hanya untuk agen (panggilan lewat token MCP). Saat berkas datang diperiksa ulang: AIRA menyala, token belum dicabut, Akses AIRA dan level pengguna, dan izin edit dokumen induk. Tidak bisa lewat persetujuan: bila Admin menyetel tool ini ke wajib disetujui, panggilannya ditolak (UPLOAD_LINK_NOT_DELIVERABLE), karena tautannya tidak bisa dikirim ke agen sesudah disetujui.
- **Handler:** `POST /api/attachments/upload-link` (src/routes/attachmentLinks.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `referenceType` | body | enum: `payment`, `journal`, `purchase_invoice`, `sales_invoice`, `sales_order`, `delivery_order`, `goods_receipt`, `quotation`, `proforma_invoice`, `purchase_order`, `sales_return`, `purchase_return`, `stock_transfer`, `stock_opname`, `production_run`, `fixed_asset`, `cash_book_draft_row`, `approval_request`, `payment_request`, `payment_request_settlement` | ya | Jenis dokumen induk: payment, journal, purchase_invoice, sales_invoice, sales_order, delivery_order, goods_receipt, quotation, proforma_invoice, purchase_order, sales_return, purchase_return, stock_transfer, stock_opname, production_run, fixed_asset, cash_book_draft_row, approval_request, payment_request, payment_request_settlement (bukti pertanggungjawaban uang muka). |
| `referenceId` | body | `string` | ya | ID dokumen induk (UUID). |
| `fileName` | body | `string` | ya | Nama berkas yang tampil di Entaris, mis. nota-bensin.jpg. |
| `mimeType` | body | enum: `image/jpeg`, `image/png`, `image/webp`, `application/pdf` | ya | Jenis berkas; harus cocok dengan isinya, kalau tidak unggahan ditolak. |
| `fileSize` | body | `number` | tidak | Ukuran berkas dalam byte. Bila diisi menjadi batas tautan ini; kosong = 5 MB. |

**Contoh pemanggilan**

```json
{
  "tool": "att_upload_link",
  "args": {
    "referenceType": "payment",
    "referenceId": "<id>",
    "fileName": "<fileName>",
    "mimeType": "image/jpeg"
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
  "confirm": "Buat tautan unggah berkas <fileName> untuk payment <id>?"
}
```

**Isi hasil:** {url, method:PUT, fileName, mimeType, maxBytes, expiresInSeconds, oneTimeUse, warning?}. url sudah absolut bila PUBLIC_BASE_URL terisi. Foto disimpan dalam ukuran yang diperkecil (WebP).

**Efek pembukuan/stok:** Tidak ada efek GL/stok; tautan hanya bisa menambah satu lampiran pada dokumen itu.

**Teks konfirmasi:** Buat tautan unggah berkas {fileName} untuk {referenceType} {referenceId}?

**Error umum**

- 400: Ukuran file maksimal 5 MB
- 403: Akses ditolak: Tidak memiliki izin
- 404: dokumen induk tidak ditemukan
- Saat mengunggah: 401 UPLOAD_LINK_INVALID (kedaluwarsa), 410 UPLOAD_LINK_USED, 413 UPLOAD_TOO_LARGE, 415 UPLOAD_NOT_RAW, 400 UPLOAD_TYPE_MISMATCH, 403/503 UPLOAD_NOT_ALLOWED
- 403 UPLOAD_LINK_NOT_DELIVERABLE: Admin menyetel tool ini ke wajib disetujui; minta pengguna mengunggah di layar Entaris

**Tool terkait:** [`att_upload`](#att_upload), [`payreq_attachment_add`](pengajuan-pembayaran.md#payreq_attachment_add), [`att_list`](#att_list), [`att_download_link`](#att_download_link)

### audit_facets

**Ringkasan:** Opsi filter audit: daftar aksi, jenis entitas, dan user yang muncul di log (untuk mengisi parameter audit_list).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `audit` / `view`)
- **Handler:** `GET /api/audit-logs/facets` (src/routes/audit.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "audit_facets",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{actions[], entityTypes[], users[{id, fullName}]}.>"
}
```

**Isi hasil:** {actions[], entityTypes[], users[{id, fullName}]}.

**Tool terkait:** [`audit_list`](#audit_list)

### audit_get

**Ringkasan:** Satu catatan audit lengkap (nilai lama/baru, IP, user agent) berdasarkan ID — untuk deep link dari audit_list.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `audit` / `view`)
- **Handler:** `GET /api/audit-logs/:id` (src/routes/audit.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID catatan audit (UUID) |

**Contoh pemanggilan**

```json
{
  "tool": "audit_get",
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
  "data": "<Satu record audit + user.>"
}
```

**Isi hasil:** Satu record audit + user.

**Error umum**

- 404: catatan audit tidak ditemukan

**Tool terkait:** [`audit_list`](#audit_list)

### audit_list

**Ringkasan:** Jejak audit (siapa mengubah apa kapan) berpaging dengan filter pelaku/aksi/entitas/tanggal. Setiap mutasi POST/PUT/PATCH/DELETE tercatat otomatis dengan nilai lama/baru (rahasia di-redact). Default 50 baris, maks. 200, terbaru dulu.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `audit` / `view`)
- **Catatan akses:** Izin modul audit (view) — default hanya Admin.
- **Handler:** `GET /api/audit-logs` (src/routes/audit.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `sort` | query | `string` | tidak | Urutan: createdAt \| action \| entityType (awalan - atau :desc untuk menurun) |
| `userId` | query | `string` | tidak | Filter pelaku (ID user) |
| `action` | query | `string` | tidak | Filter aksi, mis. CREATE \| UPDATE \| DELETE |
| `entityType` | query | `string` | tidak | Filter jenis entitas (segmen pertama URL, mis. sales, purchase, payments) |
| `search` | query | `string` | tidak | Cari berdasarkan ID entitas |
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |
| `page` | query | `number` | tidak | Halaman |
| `limit` | query | `number` | tidak | Ukuran halaman (maks. 200) |

**Contoh pemanggilan**

```json
{
  "tool": "audit_list",
  "args": {
    "sort": "<sort>",
    "userId": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{data[] {id, userId, user{fullName,email}, action, entityType, entityId, oldValues, newVal>"
}
```

**Isi hasil:** {data[] {id, userId, user{fullName,email}, action, entityType, entityId, oldValues, newValues, ipAddress, userAgent, createdAt}, total, page, limit}.

**Error umum**

- 400: filter/tanggal tidak valid

**Tool terkait:** [`audit_get`](#audit_get), [`audit_summary`](#audit_summary), [`audit_facets`](#audit_facets)

### audit_summary

**Ringkasan:** Jumlah catatan audit per aksi (CREATE/UPDATE/DELETE) dengan filter yang sama seperti audit_list.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `audit` / `view`)
- **Handler:** `GET /api/audit-logs/summary` (src/routes/audit.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `userId` | query | `string` | tidak | Filter pelaku (ID user) |
| `action` | query | `string` | tidak | Filter aksi, mis. CREATE \| UPDATE \| DELETE |
| `entityType` | query | `string` | tidak | Filter jenis entitas (segmen pertama URL, mis. sales, purchase, payments) |
| `search` | query | `string` | tidak | Cari berdasarkan ID entitas |
| `startDate` | query | `date` | tidak | Tanggal awal periode (inklusif) (format YYYY-MM-DD) |
| `endDate` | query | `date` | tidak | Tanggal akhir periode (inklusif, hari bisnis WIB) (format YYYY-MM-DD) |

**Contoh pemanggilan**

```json
{
  "tool": "audit_summary",
  "args": {
    "userId": "<id>",
    "action": "<action>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<Agregat jumlah per aksi + total.>"
}
```

**Isi hasil:** Agregat jumlah per aksi + total.

**Error umum**

- 400: filter tidak valid

**Tool terkait:** [`audit_list`](#audit_list)

### hc_preview

**Ringkasan:** Pratinjau (tanpa mengubah data) perbaikan otomatis hitung ulang saldo akun. Hanya untuk check: account-balance-drift; pemeriksaan lain hanya mendeteksi (ditolak 400). Saldo tersimpan dibandingkan dengan jumlah ledger aktif sepanjang masa (semua tahun buku); count = semua akun yang selisih, details paling banyak 50 baris (saldo tersimpan, saldo ledger, selisih, sumbangan tahun tertutup untuk akun laba rugi, class closed-year bila selisihnya dijelaskan tutup/buka tahun buku atau unexplained, dan penjelasannya). Perbaikan itu sendiri (fix) tidak tersedia sebagai tool: ia menimpa kolom saldo tersimpan akun yang selisih (baris ledger tidak berubah), butuh capability doc.cancel, dan ditolak seluruhnya (STORED_BALANCE_REVIEW_REQUIRED) selama ada baris unexplained; baris itu ditinjau akuntan lewat skrip e2-stored-balance-recalc.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `audit` / `view`)
- **Handler:** `GET /api/health-check/preview/:check` (src/routes/healthCheck.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `check` | path | enum: `account-balance-drift` | ya | Kode check: account-balance-drift |

**Contoh pemanggilan**

```json
{
  "tool": "hc_preview",
  "args": {
    "check": "account-balance-drift"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{success, data:{check, description, count, details[], warning?}}.>"
}
```

**Isi hasil:** {success, data:{check, description, count, details[], warning?}}.

**Error umum**

- 400: pemeriksaan ini hanya mendeteksi (check selain account-balance-drift)

**Tool terkait:** [`hc_run`](#hc_run)

### hc_run

**Ringkasan:** Jalankan diagnostik integritas data secara paralel: sinkron ledger per jurnal dengan sebab (ALE vs JournalItem Sync), selisih saldo akun, jurnal tak seimbang, ledger yatim, selisih stock movement, selisih stok gudang, sisa antrean HPP lama (Legacy COGS Queue: error bila antrean atau jurnal penyelesaian milik Invoice batal masih aktif dan masih bisa dikoreksi skrip, warning untuk antrean Invoice aktif dan yang dilewati akuntan atau tidak bisa lagi dikoreksi skrip; dibereskan skrip e11-cogs-queue-legacy atas persetujuan akuntan), Piutang di Buku Besar vs sisa tagihan invoice per Customer (AR vs Subledger), Uang Muka Customer di Buku Besar vs sisa uang muka per Customer (Customer Deposit vs Subledger), saldo uang muka tersimpan Customer vs sisa uang muka (Customer Deposit Counter), Hutang di Buku Besar vs sisa tagihan invoice pembelian + saldo awal hutang per Supplier (AP vs Subledger), Hutang Belum Ditagih di Buku Besar vs STT yang belum ditagih per Supplier (Accrued Payable vs Receipts), Uang Muka Pembelian di Buku Besar dan saldo uang muka tersimpan mitra vs sisa uang muka per Supplier (Vendor Deposit vs Subledger), entri Buku Besar jurnal yang tercatat di Tahun Buku berbeda dengan tanggalnya (ALE vs Fiscal Year), akun lama role neraca akun sistem yang masih bersaldo setelah pemindahan pemetaan (Former Role Accounts, pindahkan lewat sysacct_sweep), saldo akun aset tetap dan akumulasi penyusutan di Buku Besar vs register aset (Fixed Assets vs GL, warning; note legacyDisposed = aset lama yang dilepas tanpa jurnal, tanpa note = selisih lain; pesan juga menyebut jumlah aset lama yang belum dipastikan dan semua aset yang dilepas tanpa jurnal, keduanya bukan temuan), jurnal penyusutan aktif yang tidak ditunjuk jadwal aset mana pun, biasanya bulan yang diposting dobel (Depreciation Journals, warning), akumulasi penyusutan tersimpan aset vs saldo awal + penyusutan yang diposting (Fixed Asset Accumulated Drift, warning), saldo Buku Besar tiap akun uang jaminan vs daftar jaminan hari ini (Project Guarantees vs GL, warning; kolom note: remapResidue = sisa pemindahan peran, sapu lewat sysacct_sweep; sharedAccount = akun juga dipakai peran lain; accountUnknown = akun jaminan tidak tersimpan; tanpa note = biasanya jaminan lama yang belum didaftarkan, pg_create dengan registerOnly true), Hutang Reimburse Karyawan di Buku Besar vs reimbursement disetujui yang belum dibayar dan kelebihan belanja pertanggungjawaban yang belum dilunasi (Reimbursement Payable vs GL, warning; note remapResidue = sapu lewat sysacct_sweep), saldo Uang Muka Karyawan di Buku Besar vs uang muka per karyawan dari Pengajuan Dana dan kasbon Buku Kas (Employee Advances vs GL, warning; rinciannya payreq_advances_ledger; note remapResidue = sapu akun bekas peran, sharedAccount = akun juga dipakai peran lain), baris Buku Besar bertipe dokumen di luar jurnal per tipe dan berapa dokumen yang juga tercatat lewat jurnal (Non-Journal Ledger Entries), sisa saldo tersimpan mitra vs hitungannya (Party Outstanding Drift), laporan keuangan per hari ini saling cocok: Neraca seimbang, Laba Rugi tahun buku berjalan = Laba Tahun Berjalan di Neraca, kas awal + arus kas = kas akhir = kas di Neraca (Reports Agree, error bila beda; detail comparison balanceSheet/profitLoss/cashFlow/cashFlowClosing dengan value, counterpart, difference), mitra yang aging-nya (invoice + saldo awal + penyesuaian) berbeda dengan Piutang/Hutang di Buku Besar, termasuk baris tanpa mitra (Aging vs GL, warning), invoice penjualan/pembelian yang sisa tagihan tersimpannya berbeda dengan hitungan aging hari ini (Aging vs Stored Outstanding, warning), trigger database wajib (jejak audit hanya-tambah), dan constraint total dokumen penjualan (Required Database Constraints: error bila hilang; warning dengan problem not-validated bila tabelnya belum divalidasi, jadi dokumen lama bertotal negatif mungkin masih ada: batalkan dokumennya dari menu (Invoice yang ditolak menunya, atau yang jurnalnya di tahun buku tertutup atau periode terkunci: jangan ubah totalnya, tunggu keputusan akuntan), lalu operator menjalankan skrip e11-sales-total-validate atas persetujuan akuntan). Semua cek selain selisih saldo akun hanya deteksi (tanpa perbaikan otomatis). Sinkron ledger: warning bila semua temuan adalah STT yang dibatalkan dengan cara lama (jurnal -CXL) di tahun terbuka, error untuk sebab lain atau tahun tertutup; detail memuat sebab (no-ledger, ledger-without-journal, cancelled-active-ale, legacy-stt-pair, draft-with-ale, amount-differs). Cek Tahun Buku berstatus error bila melibatkan tahun buku tertutup; cek AR, Uang Muka Customer, AP, Hutang Belum Ditagih, dan Uang Muka Pembelian memakai saldo hari ini; dua cek pembelian hanya peringatan dan belum menahan tutup buku. count adalah jumlah temuan seluruhnya; details paling banyak 20 baris. Hanya membaca.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin (modul `audit` / `view`)
- **Catatan akses:** Izin modul audit (view) — default hanya Admin.
- **Handler:** `GET /api/health-check` (src/routes/healthCheck.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "hc_run",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{success, data:{status: ok|warning|error, checks[] {id, status, ringkasan, jumlah masalah}>"
}
```

**Isi hasil:** {success, data:{status: ok|warning|error, checks[] {id, status, ringkasan, jumlah masalah}}}.

**Tool terkait:** [`hc_preview`](#hc_preview)

### notif_list

**Ringkasan:** Notifikasi milik user pemanggil. Tanpa parameter: 50 terbaru + unreadCount. Dengan page/limit/isRead/type/search: daftar berpaging (default 25, maks. 100).

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `notifications` / `view`)
- **Catatan akses:** Semua user login; hanya notifikasi MILIK pemanggil. Modul "notifications" bukan modul RBAC (tanpa matriks izin).
- **Handler:** `GET /api/notifications` (src/routes/notifications.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `number` | tidak | Halaman |
| `limit` | query | `number` | tidak | Ukuran halaman (maks. 100) |
| `isRead` | query | enum: `true`, `false` | tidak | Filter status baca |
| `type` | query | `string` | tidak | Filter jenis notifikasi (lihat notif_types) |
| `search` | query | `string` | tidak | Cari di judul/pesan |

**Contoh pemanggilan**

```json
{
  "tool": "notif_list",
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
  "kind": "read",
  "data": "<{data[] notifikasi, total, page, limit, unreadCount}.>"
}
```

**Isi hasil:** {data[] notifikasi, total, page, limit, unreadCount}.

**Error umum**

- 400: filter status baca tidak valid

**Tool terkait:** [`notif_types`](#notif_types), [`notif_unread_count`](#notif_unread_count)

### notif_read

**Ringkasan:** Tandai satu notifikasi milik sendiri sebagai sudah dibaca.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `notifications` / `edit`)
- **Catatan akses:** Semua user login; hanya notifikasi MILIK pemanggil. Modul "notifications" bukan modul RBAC (tanpa matriks izin).
- **Handler:** `PATCH /api/notifications/:id/read` (src/routes/notifications.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID notifikasi |

**Contoh pemanggilan**

```json
{
  "tool": "notif_read",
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
  "confirm": "Tandai notifikasi <id> sebagai sudah dibaca?"
}
```

**Isi hasil:** {message}.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya flag isRead notifikasi pemanggil.

**Teks konfirmasi:** Tandai notifikasi {id} sebagai sudah dibaca?

**Error umum**

- 404: notifikasi tidak ditemukan (bukan milik pemanggil)

### notif_read_all

**Ringkasan:** Tandai SEMUA notifikasi belum dibaca milik user pemanggil sebagai sudah dibaca.

- **Risk / tier:** `write` / Draft/Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `notifications` / `edit`)
- **Catatan akses:** Semua user login; hanya notifikasi MILIK pemanggil. Modul "notifications" bukan modul RBAC (tanpa matriks izin).
- **Handler:** `PATCH /api/notifications/read-all` (src/routes/notifications.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "notif_read_all",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "action",
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Tandai semua notifikasi sebagai sudah dibaca?"
}
```

**Isi hasil:** {message}.

**Efek pembukuan/stok:** Tidak ada efek GL/stok; hanya flag isRead seluruh notifikasi pemanggil.

**Teks konfirmasi:** Tandai semua notifikasi sebagai sudah dibaca?

### notif_types

**Ringkasan:** Jenis notifikasi yang ada pada user pemanggil beserta jumlahnya (untuk filter type di notif_list), mis. stok rendah, faktur lewat jatuh tempo, pemeliharaan.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `notifications` / `view`)
- **Catatan akses:** Semua user login; hanya notifikasi MILIK pemanggil. Modul "notifications" bukan modul RBAC (tanpa matriks izin).
- **Handler:** `GET /api/notifications/types` (src/routes/notifications.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "notif_types",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{data[{type, count}]}.>"
}
```

**Isi hasil:** {data[{type, count}]}.

**Tool terkait:** [`notif_list`](#notif_list)

### notif_unread_count

**Ringkasan:** Jumlah notifikasi belum dibaca milik user pemanggil.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `notifications` / `view`)
- **Catatan akses:** Semua user login; hanya notifikasi MILIK pemanggil. Modul "notifications" bukan modul RBAC (tanpa matriks izin).
- **Handler:** `GET /api/notifications/unread-count` (src/routes/notifications.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "notif_unread_count",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<{count}.>"
}
```

**Isi hasil:** {count}.

### search_global

**Ringkasan:** Pencarian universal (min. 2 karakter) lintas mitra, akun COA, faktur penjualan/pembelian, pembayaran, dan jurnal; maks. 20 hasil per jenis (default 10). Jenis dokumen hanya dikembalikan bila pemanggil punya izin view modulnya.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `parties` / `view`)
- **Catatan akses:** Semua user login. Mitra & akun COA selalu dicari; faktur/pembayaran/jurnal difilter izin sales_invoice/purchase_invoice/payment/journal (view) per jenis (gagal-tertutup).
- **Handler:** `GET /api/search` (src/routes/search.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `q` | query | `string` | ya | Kata kunci (min. 2 karakter; kosong/terlalu pendek = hasil kosong) |
| `limit` | query | `number` | tidak | Maks. hasil per jenis (default 10, maks. 20) |

**Contoh pemanggilan**

```json
{
  "tool": "search_global",
  "args": {
    "q": "<q>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<Array hasil {type, id, label/nomor, info} lintas entitas.>"
}
```

**Isi hasil:** Array hasil {type, id, label/nomor, info} lintas entitas.

**Tool terkait:** [`party_search`](master-data.md#party_search)

### set_company_get

**Ringkasan:** Profil perusahaan: nama, alamat, kontak, NPWP, mata uang, bulan awal tahun fiskal, logo (base64, bisa besar), dan pengaturan cetak faktur.

- **Risk / tier:** `read` / Auto
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `settings` / `view`)
- **Catatan akses:** GET terbuka untuk semua user login (dipakai header/cetak); hanya perubahan butuh izin settings edit.
- **Handler:** `GET /api/settings/company` (src/routes/settings.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "set_company_get",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "kind": "read",
  "data": "<Record CompanySettings (slug default) atau null bila belum diisi. openingCutover = { day (>"
}
```

**Isi hasil:** Record CompanySettings (slug default) atau null bila belum diisi. openingCutover = { day (YYYY-MM-DD), stored } tanggal cut-over saldo awal (stored false = turunan dari awal tahun buku terbuka paling awal), null bila tidak ada tahun buku terbuka.

### set_company_update

**Ringkasan:** Simpan profil perusahaan (upsert penuh): companyName, alamat, kontak, NPWP, fiscalYearStartMonth (1-12), logo, dan invoiceSettings (rekening bank & catatan kaki faktur). PERHATIAN: bukan patch — field yang tidak dikirim di-reset (alamat/telepon/email/NPWP jadi kosong, fiscalYearStartMonth jadi 1). Kirim ulang semua nilai yang ada kecuali mata uang: jangan kirim currency (server selalu menyimpan IDR, pembukuan hanya rupiah); nilai selain 'IDR' ditolak 400.

- **Risk / tier:** `critical` / Wajib-Approve
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `PUT /api/settings/company` (src/routes/settings.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `companyName` | body | `string` | tidak | Nama perusahaan |
| `address` | body | `string` | tidak |  |
| `phone` | body | `string` | tidak |  |
| `email` | body | `email` | tidak |  |
| `taxId` | body | `string` | tidak | NPWP perusahaan |
| `logoUrl` | body | `string` | tidak |  |
| `logoUrlDark` | body | `string` | tidak |  |
| `currency` | body | enum: `IDR` | tidak | Jangan dikirim: server selalu menyimpan IDR (pembukuan hanya rupiah). Bila dikirim, hanya 'IDR'. |
| `dateFormat` | body | `string` | tidak | Diterima skema tetapi TIDAK disimpan oleh endpoint |
| `fiscalYearStartMonth` | body | `number` | tidak | Bulan awal tahun fiskal 1-12 |
| `smallBalanceLimit` | body | `number` | tidak | Batas tutup sisa kecil Invoice Penjualan (Rp, >= 0; bawaan 10.000): sisa tagihan sebesar ini atau kurang boleh ditutup dengan si_close_remainder. |
| `invoiceSettings` | body | `object` | tidak | Pengaturan cetak faktur {sales{bankAccounts,footerNote,showSignature,signatureLabels}, purchase{...}} |
| `invoiceSettings.sales` | body | `object` | tidak |  |
| `invoiceSettings.sales.bankAccounts` | body | `string` | tidak |  |
| `invoiceSettings.sales.footerNote` | body | `string` | tidak |  |
| `invoiceSettings.sales.showSignature` | body | `boolean` | tidak |  |
| `invoiceSettings.sales.signatureLabels` | body | `array<string>` | tidak |  |
| `invoiceSettings.purchase` | body | `object` | tidak |  |
| `invoiceSettings.purchase.footerNote` | body | `string` | tidak |  |
| `invoiceSettings.purchase.showSignature` | body | `boolean` | tidak |  |
| `invoiceSettings.purchase.signatureLabels` | body | `array<string>` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "set_company_update",
  "args": {
    "companyName": "<companyName>",
    "address": "<address>"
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
  "confirm": "Ubah profil perusahaan menjadi \"<companyName>\" (mata uang Rupiah, awal tahun fiskal bulan {fiscalYearStartMonth}). Setujui?"
}
```

**Isi hasil:** Record CompanySettings terbaru.

**Efek pembukuan/stok:** Tidak ada jurnal. Mengubah konfigurasi global: awal tahun fiskal, NPWP, rekening bank pada faktur, logo — berdampak ke dokumen/laporan berikutnya.

**Teks konfirmasi:** Ubah profil perusahaan menjadi "{companyName}" (mata uang Rupiah, awal tahun fiskal bulan {fiscalYearStartMonth}). Setujui?

**Error umum**

- 400: validasi (email, bulan 1-12, mata uang selain IDR) atau logo > ~4MB

**Tool terkait:** [`set_company_get`](#set_company_get)

