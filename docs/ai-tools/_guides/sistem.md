Toolset **sistem** memuat fungsi pendukung yang aman diakses agen: Jejak Audit, notifikasi pribadi, pencarian universal, profil perusahaan, diagnostik integritas data (health check), dan metadata lampiran. Hampir semuanya read-only. Fungsi administratif yang berbahaya (login, user/role, backup, reset data, konfigurasi AI/Telegram, unggah berkas) sengaja TIDAK tersedia sebagai tool; lihat bagian "Yang sengaja tidak dibuka" dan `DENYLIST.md`.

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

### Jejak Audit

- Middleware `auditTrail` mencatat otomatis mutasi (`POST`, `PUT`, `PATCH`, `DELETE`) dari user yang login yang BERHASIL (status 2xx) dan dijawab dengan JSON; baris audit ditulis sebelum respons dikirim. Percobaan yang ditolak (4xx) atau gagal (5xx) tidak tercatat. Bila penulisan baris audit gagal, transaksinya tetap berhasil dan kegagalan dicatat di log server dengan request id. Reset data dan restore backup hanya dicatat di log server (beserta nama cadangan pengamannya), bukan di jejak audit. Baris audit tidak bisa diubah atau dihapus (trigger database). Satu baris berisi: `userId` (+ nama/email), `action` (`CREATE` untuk POST, `UPDATE` untuk PUT/PATCH, `DELETE`), `entityType` (segmen pertama URL, mis. `sales`, `purchase`, `payments`, `payment-requests`), `entityId` (id dari respons, atau dari snapshot sebelum perubahan, atau `N/A`), `oldValues` (snapshot sebelum perubahan untuk dokumen/master terdaftar), `newValues` (isi respons), `ipAddress`, `userAgent`, `createdAt`.
- Nilai rahasia (password, token, service token, bot token, dsb.) di-redact menjadi `[REDACTED]` sebelum disimpan.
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

`hc_run` menjalankan pemeriksaan paralel: `ALE vs JournalItem Sync` (baris ledger tiap jurnal vs baris jurnalnya, di seluruh buku; tiap temuan punya sebab: `no-ledger`, `ledger-without-journal`, `cancelled-active-ale`, `legacy-stt-pair` (STT yang dibatalkan dengan cara lama lewat jurnal `-CXL`), `draft-with-ale`, `amount-differs`; `warning` bila semua temuan `legacy-stt-pair` di tahun terbuka, menunggu skrip data STT lama `e1-stt-cancel-model` yang dijalankan atas persetujuan akuntan, selain itu `error`), `Account Balance Drift` (`account-balance-drift`: saldo tersimpan akun vs jumlah ledger aktif sepanjang masa, semua tahun buku; untuk akun laba rugi detail menyebut sumbangan tahun tertutup. Tutup dan buka tahun buku tidak mengubah saldo tersimpan), `Unbalanced Journal Entries` (jurnal terposting dengan debit != kredit), `Orphan ALE Entries` (entri ledger yang dokumen sumbernya sudah tidak ada), `Stock vs Movement Mismatch` (stok item vs jumlah pergerakan stok), `Drift Stok per Gudang` (stok total item vs jumlah stok per gudang), `AR vs Subledger` (Piutang di Buku Besar vs sisa tagihan invoice per Customer), `Customer Deposit vs Subledger` (Uang Muka Customer di Buku Besar vs sisa uang muka per Customer), `Customer Deposit Counter` (saldo uang muka tersimpan Customer, yang ditawarkan "Gunakan Uang Muka", vs sisa uang muka), `AP vs Subledger` (Hutang di Buku Besar vs sisa tagihan invoice pembelian + saldo awal hutang + jurnal manual per Supplier, termasuk sisi hutang mitra Customer & Supplier; ketiga cek ini hanya deteksi, berstatus `warning`, dan memakai saldo hari ini; cek tutup buku `ap-subledger` memakai rumus yang sama dengan baseline), `Accrued Payable vs Receipts` (Hutang Belum Ditagih di Buku Besar per Supplier vs akrual STT Submitted bukan titipan yang belum ditagih: `round(qty x biaya terkunci, 2)` − akrual yang dibalik baris Invoice aktif − akrual yang diambil retur dari STT; STT backfill lama dianggap 0; selisih lama dari STT yang dibatalkan dengan cara lama juga muncul di sini dan sudah ditandai cek tutup buku `legacy-stt-cancel`), `Vendor Deposit vs Subledger` (Uang Muka Pembelian di Buku Besar per Supplier, dan saldo uang muka tersimpan mitra, masing-masing vs sisa uang muka: nilai − pemakaian aktif − refund; detail memuat `gl_difference` dan `counter_difference`); kedua cek pembelian ini hanya deteksi, berstatus `warning`, memakai saldo hari ini, dan belum menahan tutup buku, `ALE vs Fiscal Year` (baris ledger sebuah jurnal yang dibukukan ke Fiscal Year selain yang memuat hari bisnis WIB-nya; hanya deteksi, tanpa kode `hc_preview` dan tanpa perbaikan; `warning` selama semua tahun terkait masih terbuka, `error` begitu ada tahun yang sudah ditutup), `Fixed Assets vs GL` (per akun, saldo aset tetap dan akumulasi penyusutan di Buku Besar hari ini vs register aset menurut tanggal jurnal; baris `note` = `legacyDisposed` adalah harga dan akumulasi aset lama yang dilepas tanpa jurnal dan masih tertinggal di Buku Besar, hanya bila selisihnya memuat nilai penuh aset itu; baris tanpa `note` adalah selisih yang tidak bisa dipastikan berasal dari pelepasan lama, misalnya jurnal manual ke akun aset atau aset yang terdaftar tanpa jurnal; pesan menyebut jumlah aset lama yang belum dipastikan serta jumlah, nilai, dan nomor (paling banyak 5) semua aset yang dilepas tanpa jurnal, yang sendirinya bukan temuan: pelepasannya bisa sudah dijurnal manual, atau tertutup selisih berlawanan di akun yang sama, jadi minta akuntan memeriksa buku besar akunnya sebelum menjurnal pelepasan itu; `warning`), `Depreciation Journals` (jurnal penyusutan aktif yang tidak ditunjuk baris jadwal mana pun, biasanya bulan yang diposting dobel; dikoreksi akuntan, jangan dibalik sendiri; `warning`), `Fixed Asset Accumulated Drift` (akumulasi penyusutan tersimpan aset vs akumulasi awal + penyusutan yang jurnalnya aktif; `warning`), `Non-Journal Ledger Entries` (baris ledger bertipe dokumen seperti Sales Invoice, Purchase Invoice, atau Payment, bukan jurnal; per tipe, dengan jumlah dokumen yang juga tercatat lewat jurnalnya sendiri di tahun buku yang sama (JV-<nomor> atau jurnal pembayarannya) sehingga terhitung ganda, dan jumlah dokumen yang mungkin ganda karena semua barisnya mirip baris jurnal lain (akun, mitra, hari, nominal sama; hanya laporan); `warning`; daftar per dokumen ada di audit ledger, seksi `nonJournalAle`, dan dokumen ganda menahan tutup buku lewat cek `non-journal-ale-duplicate`), `Party Outstanding Drift` (sisa saldo tersimpan mitra vs hitungan saldo awal + invoice + jurnal manual; `warning`), `Reports Agree` (laporan keuangan per hari ini dari Buku Besar saling cocok: Neraca seimbang, Laba Rugi dari awal tahun buku berjalan = Laba Tahun Berjalan di Neraca, kas awal + kenaikan bersih Arus Kas = kas akhir, dan kas akhir = baris akun kas (peran CASH) di Neraca; `error` bila ada yang beda; detail hanya perbandingan yang gagal, `comparison` = `balanceSheet` / `profitLoss` / `cashFlow` / `cashFlowClosing` dengan `value`, `counterpart`, `difference`. Laba Rugi = angka laporan Laba Rugi: semua jurnal di akun pendapatan/beban, tiap akun ditempatkan menurut hierarki laporan (akun pendapatan di bawah induk beban mengurangi laba, akun yang induknya bukan pendapatan/beban tidak terhitung); Neraca tanpa jurnal tutup buku dan per root type, jadi `profitLoss` beda bila jurnal tutup buku menyentuh akun laba rugi atau akun laba rugi berada di bawah induk root type lain), `Aging vs GL` (per mitra, Piutang dan Hutang: invoice + saldo awal + penyesuaian manual pada aging hari ini vs saldo Buku Besar mitra itu, termasuk baris tanpa mitra; `warning`, karena riwayat yang tidak bisa direkonstruksi memang masuk baris selisih aging), `Aging vs Stored Outstanding` (invoice penjualan dan pembelian yang sisa tagihan tersimpannya berbeda dengan sisa hasil rekonstruksi aging dari semua pembayaran, uang muka, retur, dan penyesuaian, termasuk yang bertanggal sesudah hari ini; invoice bertanggal sesudah hari ini ikut diperiksa; `warning`), dan `Required Database Triggers` (trigger append-only `audit_trail` ada dan aktif; hanya deteksi, tidak bisa diperbaiki dari aplikasi, pesannya menyebut langkah pemulihan). Status keseluruhan: `ok`, `warning`, atau `error`. `count` tiap pemeriksaan adalah jumlah temuan seluruhnya; `details` paling banyak 20 baris. Semua pemeriksaan hanya mendeteksi; koreksi selisih lewat jurnal di periode berjalan atau skrip perbaikan. Satu-satunya perbaikan otomatis adalah hitung ulang saldo akun (`account-balance-drift`): `hc_preview` (`check` = `account-balance-drift`; check lain ditolak 400) menunjukkan apa yang akan diubah. Perbaikan (`POST /health-check/fix/:check`) sengaja tidak tersedia untuk agen: ia menimpa saldo tersimpan, hanya menulis akun yang selisih (baris ledger tidak berubah), dan butuh capability `doc.cancel` (tanpa itu 403); Admin menjalankannya setelah meninjau pratinjau. Ia hanya menulis selisih yang dijelaskan tutup/buka tahun buku (`class` = `closed-year` di pratinjau); selama ada baris `unexplained` (termasuk setiap selisih akun neraca) seluruh perbaikan ditolak dengan `STORED_BALANCE_REVIEW_REQUIRED`, dan baris itu ditinjau akuntan lewat skrip `e2-stored-balance-recalc` (`--include-unexplained`). Perbaikan massal ALE (`ale-sync`, `orphan-ale`) sudah dihapus.

### Lampiran (metadata saja)

- `att_list(referenceType, referenceId)`: metadata berkas yang melekat pada satu dokumen. Jenis referensi yang diizinkan saat unggah: `payment`, `journal`, `purchase_invoice`, `sales_invoice`, `sales_order`, `delivery_order`, `goods_receipt`, `approval_request`, dan beberapa lainnya.
- `att_counts`: jumlah lampiran per daftar ID (POST hanya karena membawa array; tidak mengubah data, di katalog `safeNonGet`).
- `att_invoice_related(type=sales|purchase, id)`: lampiran faktur + bukti pembayaran/deposit yang dialokasikan ke faktur itu.
- Unggah, unduh isi berkas, dan hapus lampiran tidak tersedia sebagai tool (berkas biner). Respons metadata juga memuat path internal berkas; abaikan, jangan diteruskan ke pengguna akhir.

### Yang sengaja tidak dibuka

Autentikasi (`/api/auth/*`), administrasi user dan role (`/api/users`, `/api/roles`), backup/restore, reset & data dummy, impor massal, konfigurasi AIRA/Telegram, endpoint publik (QR aset, formulir inquiry), unggah/unduh berkas, probe `/health` dan `/api/version`, `GET /api/settings/runtime` (info server), `GET /api/settings/check-update` (menjalankan git fetch), ekspor `.xlsx`, dan pemicu job notifikasi. Alasan tiap entri ada di `DENYLIST.md`.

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
