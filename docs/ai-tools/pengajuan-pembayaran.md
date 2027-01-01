# Toolset: Pengajuan Pembayaran (`pengajuan-pembayaran`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

33 tool (read 10, write 11, critical 12)

## Tujuan

Toolset Pengajuan Pembayaran memungkinkan AIRA membantu seluruh siklus permintaan pembayaran internal: karyawan mengajukan reimburse, pembayaran Supplier, uang muka, atau perjalanan dinas; atasan, Keuangan, dan direktur menyetujui; Keuangan membayar dari kas/bank; lalu uang muka dipertanggungjawabkan. Toolset ini juga memuat antrean Tagihan EAM (pajak kendaraan, servis, sparepart MR) yang diposting ke akuntansi oleh Keuangan, serta master Jenis Pengajuan. Tool yang membuat draft atau mengajukan bersifat draft-capable; tool keputusan, pembayaran, dan pembatalan bersifat critical karena menggerakkan uang dan jurnal.

## ALUR BISNIS

### Alur bisnis

**Siklus pengajuan** (`PaymentRequest`, nomor `PP-…`):

```
DRAFT --submit--> SUBMITTED (atasan) --> PENDING_FINANCE --> [PENDING_DIRECTOR] --> APPROVED (Siap Dibayar) --pay--> PAID
          (pengaju tanpa atasan aktif: langsung PENDING_FINANCE)
Tiap tahap persetujuan bisa REJECT (REJECTED, final) atau RETURN (REVISION: pengaju edit lalu submit ulang)
Pengaju bisa CANCEL sebelum PAID (CANCELLED). Keuangan bisa cancel-payment (PAID -> APPROVED).
Reimbursement yang sudah dibukukan saat disetujui: CANCEL butuh hak doc.cancel (pengaju atau Keuangan).
```

Siapa yang memutuskan per tahap:
- `SUBMITTED`: atasan langsung pengaju (snapshot `supervisorId`).
- `PENDING_FINANCE`: pengguna dengan izin `payment_request` ubah (Keuangan). Pada tahap ini Keuangan menetapkan akun biaya per baris (`payreq_set_accounts` atau `lineAccounts` saat approve). Saat Keuangan menyetujui, sistem mencari aturan persetujuan aktif documentType `PaymentRequest` dengan `minAmount` tertinggi yang ≤ total; ada → `PENDING_DIRECTOR` (`directorRole` dari aturan), tidak ada → `APPROVED`.
- `PENDING_DIRECTOR`: peran dari aturan (atau super-admin).
- Tidak seorang pun, termasuk super-admin, boleh memproses pengajuannya sendiri. Jadwal (AIRA Otomatis) tidak bisa membuat, memutus, membayar, atau mengatur akun Pengajuan Pembayaran siapa pun: 403 `SERVICE_ACCOUNT_FIXED`.

**Langkah AIRA yang umum:** `payreqtype_list` (pilih jenis) → `payreq_create` (draft) → `payreq_update` bila perlu → `payreq_submit` → pemantauan `payreq_get`/`payreq_list scope=approvals` → penyetuju `payreq_approve` / `payreq_reject` / `payreq_return` → Keuangan `payreq_pay`. Sebelum memutus, tunjukkan isinya dari `payreq_get` dan putuskan hanya pengajuan yang disebut pengguna.

**Jenis pengajuan** (`kind`): `REIMBURSEMENT`, `VENDOR_PAYMENT` (butuh `partyId` Supplier), `CASH_ADVANCE`, `TRAVEL` (butuh tujuan dan tanggal; baris dirinci per kategori tarif × jumlah), `OTHER`. Jenis dapat mewajibkan lampiran (`requiresAttachment`). `CASH_ADVANCE` dan `TRAVEL` selalu wajib dipertanggungjawabkan: `requiresSettlement` false ditolak `ADVANCE_TYPE_NEEDS_SETTLEMENT`.

**Tab / scope daftar:** `mine`, `approvals` (menunggu keputusan saya, termasuk pertanggungjawaban), `payable` (hanya Keuangan), `advances` (uang muka belum dipertanggungjawabkan), `all` (butuh izin `payment_request` view).

**Pertanggungjawaban uang muka** (`settlementStatus` pada setiap pengajuan PAID jenis uang muka/perjalanan):

```
OPEN --submit--> SUBMITTED (atasan) --approve--> PENDING_FINANCE --post--> SETTLED
 (tanpa atasan aktif: langsung PENDING_FINANCE)
Atasan atau Keuangan bisa RETURN (REVISION). Keuangan bisa cancel-posting (SETTLED -> PENDING_FINANCE).
```

Langkah: `payreq_settlement_save` (draft realisasi) → `payreq_settlement_submit` → atasan `payreq_settlement_approve` → Keuangan `payreq_settlement_preview` lalu `payreq_settlement_post`. Uang muka yang lebih dari 14 hari sejak dibayar dianggap terlambat (`payreq_advances_summary`).

**Saldo uang muka karyawan:** `payreq_advances_ledger` (`asOf`, `search`) menunjukkan siapa memegang uang muka berapa pada akhir suatu hari: uang muka Pengajuan Pembayaran ditambah kasbon Buku Kas dan saldo awal kasbon (`source` `OPENING`), dihitung dari tanggal jurnal, dengan `accounts` yang membandingkannya dengan saldo 1.5.6 di Buku Besar. `payreq_advances_summary` hanya memuat pengajuan yang pertanggungjawabannya masih terbuka sekarang. Contoh: uang muka pengajuan 5 jt dan 3 jt ditambah kasbon Buku Kas 2 jt = `totals.balance` 10 jt. Bila `difference` tidak 0, sebutkan akun, selisih, dan `note`-nya; jangan menyarankan jurnal koreksi (1.5.6 tertutup untuk jurnal manual). Saldo dari sebelum go-live yang belum bernama didaftarkan manusia pemegang `journal.control` sebagai saldo awal kasbon per karyawan, tanpa jurnal dan paling banyak sebesar saldo yang belum terdaftar pada setiap hari sejak tanggalnya; agen tidak punya tool untuk itu (di Entaris: Pengajuan Pembayaran, tab **Saldo Uang Muka**, tombol "Saldo awal karyawan"). Selama saldo awal itu aktif, jurnal yang memuat saldonya tidak bisa dibatalkan dan saldo awal akunnya tidak bisa diturunkan di bawahnya (`ADVANCE_OPENING_UNCOVERED`). Saldo awal dikembalikan lewat `terima_kasbon` seperti kasbon Buku Kas. Pemeriksaan Sistem memuat cek yang sama (`Employee Advances vs GL`).

**Tagihan EAM** (`/payment-requests/eam`, hanya Keuangan): antrean biaya dari modul EAM (jenis `VEHICLE_TAX`, `SERVICE_LOG`, `MATERIAL_REQUEST`). `eambill_list`/`eambill_summary` untuk melihat, `eambill_pay` untuk memposting (`date` wajib dan harus tanggal kalender yang benar; server tidak lagi memakai tanggal dokumen sebagai pengganti, kecuali `SERVICE_LOG` metode JOURNAL yang selalu bertanggal service log), `eambill_cancel` untuk membatalkan posting. Servis berasal dari impor (`source='IMPORT'`) tidak masuk antrean karena sudah ada di buku besar. Satu-satunya jalur posting adalah `services/gaFinance.ts` via `gaBillQueue`; alias lama `/api/ga/finance` dan modul `ga_finance` sudah dihapus.

### Aturan posting

| Peristiwa | Debit | Kredit |
|-----------|-------|--------|
| `payreq_approve` persetujuan terakhir REIMBURSEMENT (akrual, lihat di bawah) | Akun biaya per baris (dikelompokkan per akun) | Hutang Reimburse Karyawan |
| `payreq_pay` REIMBURSEMENT yang sudah diakrualkan | Hutang Reimburse Karyawan | Kas/Bank (akun CASH) yang dipilih |
| `payreq_pay` jenis biasa (REIMBURSEMENT tanpa akrual, VENDOR_PAYMENT, OTHER) | Akun biaya per baris (dikelompokkan per akun) | Kas/Bank (akun CASH) yang dipilih |
| `payreq_pay` untuk Invoice Pembelian (`purchaseInvoiceId`) | Hutang Usaha | Kas/Bank (akun CASH); Payment `PAY-…` dialokasikan ke Invoice itu |
| `payreq_pay` CASH_ADVANCE / TRAVEL | Uang Muka Karyawan 1.5.6 | Kas/Bank (akun CASH) |
| `payreq_cancel_payment` | (batalkan jurnal pembayaran) | (batalkan jurnal pembayaran) |
| `payreq_settlement_post`, realisasi R vs uang muka A | Akun biaya per baris (R) | Uang Muka Karyawan 1.5.6 sebesar min(R, A) |
| R < A (sisa) | Kas/Bank (A−R) | Uang Muka Karyawan 1.5.6 (A−R); karyawan mengembalikan sisa |
| R > A (kurang bayar) | (tidak ada tambahan debit) | Kas/Bank (R−A); perusahaan membayar kekurangan |
| R = A | tanpa baris kas | — |
| `payreq_settlement_cancel_posting` | (void semua jurnal pertanggungjawaban) | (void semua jurnal pertanggungjawaban) |
| `eambill_pay` method JOURNAL | Akun beban | Kas/Bank (lunas) |
| `eambill_pay` method PURCHASE_INVOICE | Akun beban | Hutang Usaha (akun AP terpetakan di Akun Sistem, bawaan 2.1.1; dilunasi lewat modul Pembayaran) |
| `eambill_cancel` | batalkan jurnal / batalkan Invoice | — |

**Akrual reimbursement.** Bila akun sistem Hutang Reimburse Karyawan (`EMPLOYEE_REIMBURSE_PAYABLE`) dipetakan, persetujuan terakhir jenis REIMBURSEMENT membukukan satu jurnal per tanggal nota (`expenseDate`), bertanggal nota itu. Nota di bulan yang dikunci atau ditutup dibukukan di hari persetujuan, dengan hari asal di narasi, dan Keuangan mendapat notifikasi. Nota di bulan tahun buku yang dibuka kembali, pada hari yang dibuka dan sebelum batasnya, tetap dibukukan di bulan nota itu. Contoh: belanja 25 Sep, disetujui 2 Okt, dibayar 5 Okt: beban 25 Sep, kas keluar 5 Okt, hutang 0. `payreq_get` lalu memuat `accrual` (`account`, `payFrom`) dan jurnal `ACCRUAL` di `journals`. Akibatnya:
- Semua baris wajib punya akun biaya sejak tahap Keuangan, dan akunnya tidak bisa diganti sesudah dibukukan (`PR_ACCRUED`).
- `payreq_pay` sebelum `accrual.payFrom` ditolak `PAYMENT_BEFORE_ACCRUAL`.
- `payreq_cancel_payment` hanya membatalkan jurnal pembayaran; akrualnya tetap. `payreq_cancel` membatalkan semua jurnal akrual, atau ditolak bila periodenya tertutup atau terkunci.

Tanpa akrual (akun belum dipetakan, ada baris tanpa tanggal, atau disetujui sebelum fitur ini ada) beban dibukukan pada tanggal bayar; `payreq_get` memberi `warnings` kepada Keuangan.

**Pertanggungjawaban per bulan belanja.** Tabel di atas adalah gabungannya; `payreq_settlement_post` memposting satu jurnal per bulan belanja (`expenseDate`). Uang muka menutup bulan tertua lebih dulu:

| Bulan belanja | Tanggal beban | Kredit |
|---------------|---------------|--------|
| Sama dengan bulan `settlementDate` | `settlementDate` | Uang Muka Karyawan, kelebihannya Kas/Bank |
| Sebelumnya, berakhir pada atau sesudah tanggal bayar uang muka | Akhir bulan belanja | Uang Muka Karyawan; kelebihannya Hutang Reimburse Karyawan, dibayar di `settlementDate` |
| Berakhir sebelum uang muka dibayar | Akhir bulan belanja | Hutang Reimburse Karyawan, ditutup uang muka di tanggal bayar |

Tanpa pemetaan akun sistem Hutang Reimburse Karyawan (`EMPLOYEE_REIMBURSE_PAYABLE`), belanja sebelum uang muka dibayar dibebankan di tanggal bayar dan kelebihan belanja di `settlementDate`; pratinjau memberi `warnings` "terlambat n bulan". Baris berakun aset tetap tidak dipecah ke dua jurnal, supaya asetnya bisa ditautkan utuh: uang muka menutupnya lebih dulu, dan bila tidak cukup, baris itu dibukukan utuh di `settlementDate`. Bulan yang sudah dikunci atau ditutup dibukukan di hari pertama periode terbuka, dengan "(periode asal YYYY-MM-DD)" di narasi, dan Keuangan mendapat notifikasi. Pengajuan lama yang barisnya tanpa tanggal memakai `settlementDate`.

Bila akun Uang Muka Karyawan dipindah beserta saldonya sesudah uang muka dibayar, setiap jurnal mengkredit akun yang memegang uang muka itu pada tanggal jurnalnya. Untuk jurnal yang bertanggal sebelum hari pemindahan, ada satu jurnal tambahan di hari pemindahan (Dr akun lama / Cr akun baru, "Koreksi pindah akun uang muka"). Jurnal itu ikut di pratinjau dan `journals` dengan `advanceAmount` 0, dan ikut batal.

Aturan penting: setiap jurnal seimbang; hanya pertanggungjawaban dan akrual reimbursement yang bisa memposting lebih dari satu jurnal; akun kas/bank tidak boleh sama dengan akun biaya; tahun buku harus terbuka. Posting uang muka mengikuti `kind` jenis (akun 1.5.6) dan selalu membuka pertanggungjawaban, satu-satunya cara menutupnya. Pengajuan lama yang dibayar tanpa pertanggungjawaban (`settlementStatus` null) dibatalkan pembayarannya lalu dibayar ulang; bila sudah ditutup jurnal manual ke 1.5.6, jurnal itu dibatalkan dulu (`je_cancel`), kalau tidak uang mukanya tertutup dua kali. Pengajuan dan pengembalian TIDAK membuat jurnal, begitu juga persetujuan selain akrual reimbursement; jurnal lain hanya dari `pay`, `settlement/post`, dan `eambill_pay`. `payreq_get` memuat `journals`: jurnal akrual dan pertanggungjawaban yang masih aktif, dengan `advanceAmount` = seluruh uang muka yang ditutup termasuk sisa yang dikembalikan (bukan jumlah belanja); `originDay` = hari asal jurnal. `settlementJournal` hanya jurnal pertanggungjawaban terakhir.

### Persetujuan

- Mount `/api/payment-requests` tidak punya gate modul: semua pengguna login boleh membuat, melihat pengajuan sendiri, dan (bila berwenang) memutuskan. Izin `payment_request` (edit) menentukan "Keuangan": verifikasi akun, approve tahap Keuangan, bayar, batalkan bayar, posting pertanggungjawaban, seluruh `/eam`. Izin `payment_request` (view) membuka tab "Semua". Bawaan: Admin dan Accountant.
- Tahap atasan memakai relasi supervisor pengguna; tahap direktur memakai aturan persetujuan documentType `PaymentRequest` (dikelola di toolset Persetujuan).
- Pengajuan yang sudah PAID tidak bisa dibatalkan pengaju; Keuangan harus membatalkan pembayaran dulu, dan itu ditolak bila pertanggungjawaban sudah SETTLED atau sedang berjalan.
- Pada AIRA: aksi pengaju (create/update/submit/save penyelesaian) tier draft; keputusan, bayar, batal, dan posting tier critical.

### Tagihan Supplier dan tagihan ganda

- **Nomor tagihan** (`vendorInvoiceNo`) = nomor yang tertulis di tagihan Supplier. `payreq_submit` jenis VENDOR_PAYMENT menolak pengajuan tanpa Supplier (`VENDOR_PAYEE_REQUIRED`) atau tanpa nomor (`VENDOR_INVOICE_NO_REQUIRED`); draft boleh tanpa keduanya. Satu nomor hanya untuk satu pengajuan aktif per Supplier, termasuk draft, tanpa membedakan huruf besar dan kecil (`VENDOR_INVOICE_NO_USED`). Nomor bebas lagi sesudah pengajuannya ditolak atau dibatalkan.
- **Kemungkinan tagihan ganda**: pengajuan ke Supplier yang masih punya Invoice Pembelian terbuka dengan nominal ±1% (terhadap total atau sisa Invoice) dan tanggal dari 60 hari sebelum tanggal belanja pertama sampai 60 hari sesudah tanggal belanja terakhir. Pengaju hanya mendapat `warnings`. Keuangan melihat Invoice-nya di `payreq_get` `duplicateBills`, dan `payreq_approve` tahap Keuangan serta `payreq_pay` ditolak 409 `VENDOR_BILL_DUPLICATE` sampai dikonfirmasi.
- **Konfirmasi**: tampilkan `duplicateBills` kepada pengguna dan tanyakan apakah tagihannya sama. Bila sama, jangan dilanjutkan: kembalikan (`payreq_return`) supaya pengaju mengubahnya menjadi pembayaran Invoice itu (di bawah), atau tolak pengajuannya dan bayar Invoice lewat `pay_record`. Bila berbeda, kirim `duplicateReason` (alasan dari pengguna) dan `duplicateInvoices` (semua nomor di `duplicateBills`). Alasannya tersimpan di riwayat. Invoice yang sudah dikonfirmasi saat disetujui tidak ditanyakan lagi saat dibayar; Invoice baru yang mirip ditanyakan. Pengajuan yang dikembalikan lalu diajukan ulang dikonfirmasi dari awal.

### Membayar Invoice Pembelian lewat pengajuan

- **Kapan**: tagihannya sudah dicatat sebagai Invoice Pembelian dan pembayarannya perlu persetujuan. Bebannya sudah dibukukan di Invoice, jadi pengajuan ini hanya melunasi hutang.
- **Cara**: `payreq_create` jenis VENDOR_PAYMENT dengan `payeeKind` VENDOR, `partyId` Supplier Invoice itu, `purchaseInvoiceId` (dari `pi_list`), `invoiceAmount` maksimal sisa Invoice, dan `lines` []. Nomor tagihan, tanggal belanja, dan akun biaya tidak diperlukan. Pengaju butuh izin melihat Invoice Pembelian (`PR_INVOICE_FORBIDDEN`). Satu Invoice boleh dibayar bertahap lewat beberapa pengajuan; `warnings` menyebut pengajuan lain untuk Invoice yang sama.
- **Pemeriksaan sisa**: saat disimpan, diajukan, disetujui Keuangan, dan dibayar. Invoice yang sudah lunas ditolak `PR_INVOICE_NOT_OPEN`; sisa yang lebih kecil dari nominal ditolak `PR_INVOICE_OVER_OUTSTANDING`. Pengajuan yang sudah APPROVED tidak bisa diubah: pengaju membatalkannya lalu mengajukan sebesar sisanya.
- **Bayar**: `payreq_pay` membuat Payment `PAY-…` dan jurnalnya; `payreq_get` memuatnya di `payment` dan `journalEntry`. Jangan mencatatnya lagi lewat `pay_record`.
- **Batal**: hanya `payreq_cancel_payment` (butuh `doc.cancel`); Payment batal, sisa Invoice kembali, dan pengajuan kembali ke APPROVED. `pay_cancel` menolak Payment ini (`PAYMENT_OF_REQUEST`).

### Jebakan umum

- **Lampiran** (nota/kuitansi): dari panel chat atau di bawah ±180 KB lewat `payreq_attachment_add`; lebih besar (foto dari HP) lewat `att_upload_link` dengan `referenceType` `payment_request` (bukti pertanggungjawaban: `payment_request_settlement`), hanya oleh pengajunya dan selama masih bisa diubah. Jenis yang mewajibkan lampiran gagal di `payreq_submit` bila belum ada.
- **Akun biaya wajib** pada semua baris sebelum `payreq_pay` (kecuali jenis uang muka dan pengajuan untuk Invoice Pembelian); "Akun biaya baris N belum diisi" berarti Keuangan harus memanggil `payreq_set_accounts` atau menyertakan `lineAccounts` saat approve. Akun harus akun detail aktif dan bukan akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, akumulasi penyusutan (1.7.x), uang jaminan proyek (1.8), uang muka karyawan (1.5.6), atau hutang reimburse karyawan; akun aset tetap (1.6.x) boleh untuk membeli aset. Akun yang tidak boleh ditolak `ACCOUNT_CONTROL` saat dipilih dan saat posting, juga untuk Admin. Akun bawaan jenis yang tidak boleh dipakai ditolak saat jenisnya disimpan ("Akun biaya bawaan jenis pengajuan"); jenis lama yang masih memakainya tidak menahan pengaju: baris pengajuan atau pertanggungjawaban dibiarkan kosong, Keuangan mengisinya, dan Admin mengganti akun bawaan lewat `payreqtype_update`. Membayar Invoice Pembelian memakai `pay_record` atau pengajuan dengan `purchaseInvoiceId`, bukan baris biaya.
- **Tanggal belanja wajib saat diajukan** (`PR_EXPENSE_DATE_REQUIRED`): `payreq_submit` jenis REIMBURSEMENT, VENDOR_PAYMENT, OTHER, dan `payreq_settlement_submit` semua jenis menolak baris tanpa `expenseDate`. Draft boleh disimpan tanpa tanggal; rencana uang muka dan perjalanan tidak memerlukannya.
- **Status stale**: perubahan status bersamaan menghasilkan "Status pengajuan sudah berubah, muat ulang"; ambil ulang `payreq_get` sebelum mencoba lagi.
- **Self-approval**: pengaju yang juga atasan/Keuangan tetap tidak boleh memutuskan atau membayar pengajuannya sendiri.
- **Alasan wajib** (min 3 karakter) untuk reject, return, cancel-payment, settlement return dan cancel-posting.
- **`payreq_settlement_approve`** hanya untuk tahap atasan; tahap Keuangan diselesaikan dengan `payreq_settlement_post`. Tanggal pertanggungjawaban tidak boleh sebelum tanggal bayar uang muka atau tanggal belanja, dan tidak boleh sesudah hari ini. Jalankan pratinjau dengan `settlementDate` yang sama dan sampaikan `warnings`-nya.
- **`payreq_settlement_cancel_posting`** butuh hak `doc.cancel` dan membatalkan semua jurnalnya atau tidak sama sekali: satu jurnal di periode tertutup atau terkunci menolak seluruhnya.
- **`payreq_settlement_preview`** adalah POST yang murni baca (tanpa simpan); aman dipanggil otomatis.
- **Akun sistem Uang Muka Karyawan (1.5.6)** harus terpetakan, jika tidak pembayaran/pertanggungjawaban jenis uang muka gagal ("belum dipetakan").
- **Hak `permAction` tool**: tool aksi pengaju sebenarnya terbuka bagi semua pengguna login; field modul `payment_request` pada katalog hanya acuan batas AIRA. Lihat `accessNote` tiap tool.
- **Jenis pengajuan** dibuat dengan `payreqtype_create`. Yang sudah dipakai tidak bisa dihapus (`payreqtype_delete`); nonaktifkan lewat `payreqtype_update`, yang hanya mengubah field yang dikirim.
- **Salah lampiran**: `payreq_attachment_delete` selama pengajuannya masih bisa diubah. **Pertanggungjawaban yang kurang**: atasan atau Keuangan mengembalikannya dengan `payreq_settlement_return` (alasan wajib).

### Peta istilah

| Istilah bisnis | Kode / field |
|----------------|--------------|
| Pengajuan Pembayaran (PP) | `PaymentRequest`, nomor `PP-…` |
| Draft / Menunggu atasan / Menunggu Keuangan / Menunggu direktur | `DRAFT` / `SUBMITTED` / `PENDING_FINANCE` / `PENDING_DIRECTOR` |
| Siap Dibayar / Dibayar | `APPROVED` / `PAID` |
| Ditolak / Perlu Revisi / Dibatalkan | `REJECTED` / `REVISION` / `CANCELLED` |
| Jenis pengajuan | `PaymentRequestType` (`kind`, `requiresAttachment`, `requiresSettlement`) |
| Reimburse / Pembayaran Supplier / Uang muka / Perjalanan dinas | `REIMBURSEMENT` / `VENDOR_PAYMENT` / `CASH_ADVANCE` / `TRAVEL` |
| Penerima | `payeeKind` `EMPLOYEE` / `VENDOR`, `payeeName`, `partyId` |
| Nomor tagihan Supplier | `vendorInvoiceNo` |
| Bayar Invoice Pembelian | `purchaseInvoiceId`, `invoiceAmount`; sesudah dibayar `payment` |
| Rincian biaya | `PaymentRequestLine` (`expenseAccountId`, `category`) |
| Verifikasi Keuangan | `payreq_set_accounts`, izin `payment_request` ubah |
| Uang Muka Karyawan | akun sistem 1.5.6 (`EMPLOYEE_ADVANCE`) |
| Hutang Reimburse Karyawan | akun sistem `EMPLOYEE_REIMBURSE_PAYABLE` (tanpa bawaan) |
| Pertanggungjawaban uang muka | `settlementStatus` `OPEN` / `SUBMITTED` / `PENDING_FINANCE` / `REVISION` / `SETTLED` |
| Sisa / kurang bayar | mode `RETURN` / `REIMBURSE` (R < A / R > A); `EXACT` bila sama |
| Tagihan EAM | antrean `GaBill` (`VEHICLE_TAX`, `SERVICE_LOG`, `MATERIAL_REQUEST`) |
| Pajak kendaraan / STNK / KIR | `VEHICLE_TAX` |
| MR (Permintaan Barang) sparepart | `MATERIAL_REQUEST` |
| Hutang Usaha | akun 2.1.1 |
| Aturan direktur | `ApprovalRule` documentType `PaymentRequest` |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`eambill_cancel`](#eambill_cancel) | critical | tidak | `POST /api/payment-requests/eam/:kind/:id/cancel` |
| [`eambill_list`](#eambill_list) | read | - | `GET /api/payment-requests/eam` |
| [`eambill_pay`](#eambill_pay) | critical | tidak | `POST /api/payment-requests/eam/:kind/:id/pay` |
| [`eambill_summary`](#eambill_summary) | read | - | `GET /api/payment-requests/eam/summary` |
| [`payreq_advances_ledger`](#payreq_advances_ledger) | read | - | `GET /api/payment-requests/advances` |
| [`payreq_advances_summary`](#payreq_advances_summary) | read | - | `GET /api/payment-requests/advances/summary` |
| [`payreq_approve`](#payreq_approve) | critical | tidak | `POST /api/payment-requests/:id/approve` |
| [`payreq_attachment_add`](#payreq_attachment_add) | write | ya | `POST /api/payment-requests/:id/attachments/json` |
| [`payreq_attachment_delete`](#payreq_attachment_delete) | write | tidak | `DELETE /api/payment-requests/:id/attachments/:attId` |
| [`payreq_cancel`](#payreq_cancel) | critical | tidak | `POST /api/payment-requests/:id/cancel` |
| [`payreq_cancel_payment`](#payreq_cancel_payment) | critical | tidak | `POST /api/payment-requests/:id/cancel-payment` |
| [`payreq_create`](#payreq_create) | write | ya | `POST /api/payment-requests` |
| [`payreq_get`](#payreq_get) | read | - | `GET /api/payment-requests/:id` |
| [`payreq_list`](#payreq_list) | read | - | `GET /api/payment-requests` |
| [`payreq_meta`](#payreq_meta) | read | - | `GET /api/payment-requests/meta` |
| [`payreq_pay`](#payreq_pay) | critical | tidak | `POST /api/payment-requests/:id/pay` |
| [`payreq_reject`](#payreq_reject) | critical | tidak | `POST /api/payment-requests/:id/reject` |
| [`payreq_return`](#payreq_return) | critical | tidak | `POST /api/payment-requests/:id/return` |
| [`payreq_set_accounts`](#payreq_set_accounts) | write | tidak | `PUT /api/payment-requests/:id/accounts` |
| [`payreq_settlement_approve`](#payreq_settlement_approve) | critical | tidak | `POST /api/payment-requests/:id/settlement/approve` |
| [`payreq_settlement_cancel_posting`](#payreq_settlement_cancel_posting) | critical | tidak | `POST /api/payment-requests/:id/settlement/cancel-posting` |
| [`payreq_settlement_post`](#payreq_settlement_post) | critical | tidak | `POST /api/payment-requests/:id/settlement/post` |
| [`payreq_settlement_preview`](#payreq_settlement_preview) | read | - | `POST /api/payment-requests/:id/settlement/preview` |
| [`payreq_settlement_return`](#payreq_settlement_return) | critical | tidak | `POST /api/payment-requests/:id/settlement/return` |
| [`payreq_settlement_save`](#payreq_settlement_save) | write | ya | `PUT /api/payment-requests/:id/settlement` |
| [`payreq_settlement_submit`](#payreq_settlement_submit) | write | ya | `POST /api/payment-requests/:id/settlement/submit` |
| [`payreq_submit`](#payreq_submit) | write | ya | `POST /api/payment-requests/:id/submit` |
| [`payreq_summary`](#payreq_summary) | read | - | `GET /api/payment-requests/summary` |
| [`payreq_update`](#payreq_update) | write | ya | `PUT /api/payment-requests/:id` |
| [`payreqtype_create`](#payreqtype_create) | write | tidak | `POST /api/payment-request-types` |
| [`payreqtype_delete`](#payreqtype_delete) | write | tidak | `DELETE /api/payment-request-types/:id` |
| [`payreqtype_list`](#payreqtype_list) | read | - | `GET /api/payment-request-types` |
| [`payreqtype_update`](#payreqtype_update) | write | tidak | `PUT /api/payment-request-types/:id` |

## Rincian tool

### eambill_cancel

**Ringkasan:** Membatalkan posting Tagihan EAM: jurnal dibatalkan (JOURNAL) atau Invoice Pembelian dibatalkan (PURCHASE_INVOICE) sehingga tagihan kembali ke antrean.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya Keuangan: izin payment_request edit pada seluruh endpoint /payment-requests/eam. Membatalkan Invoice Pembelian tagihan (semua jenis) juga butuh capability doc.cancel (sama dengan batal Invoice di modul Pembelian).
- **Handler:** `POST /api/payment-requests/eam/:kind/:id/cancel` (src/routes/paymentRequestEam.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `kind` | path | `string` | ya | Jenis rekaman (nilai valid mengikuti skema/endpoint). |
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan (maks. 500 karakter), disimpan di jurnal yang dibatalkan. |

**Contoh pemanggilan**

```json
{
  "tool": "eambill_cancel",
  "args": {
    "kind": "<kind>",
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
  "confirm": "Batalkan posting Tagihan EAM <kind> (<id>)"
}
```

**Isi hasil:** { success, data }.

**Efek pembukuan/stok:** Batalkan jurnal / pembatalan Invoice Pembelian yang dibuat saat posting; saldo akun kembali. Invoice yang sudah dibayar tidak dapat dibatalkan sebelum pembayaran dibatalkan.

**Teks konfirmasi:** Batalkan posting Tagihan EAM[ {kind}][ ({id})]

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 403 GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN: tagihan jenis apa pun yang ditagih lewat Invoice Pembelian, pengguna tanpa doc.cancel
- 400: tagihan belum diposting
- 400: Invoice sudah dibayar (sebagian/lunas, ada alokasi pembayaran atau alokasi uang muka aktif)
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`eambill_pay`](#eambill_pay)

### eambill_list

**Ringkasan:** Antrean Tagihan EAM yang menunggu diposting ke akuntansi (pajak kendaraan, servis kendaraan, MR sparepart) beserta yang sudah diposting bila posting=posted/all. Servis berasal dari impor (source=IMPORT) tidak masuk antrean karena sudah ada di buku besar.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya Keuangan: izin payment_request edit pada seluruh endpoint /payment-requests/eam.
- **Handler:** `GET /api/payment-requests/eam` (src/routes/paymentRequestEam.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `kind` | query | enum: `ALL`, `VEHICLE_TAX`, `SERVICE_LOG`, `MATERIAL_REQUEST` | tidak | Jenis tagihan: pajak/STNK/KIR kendaraan, service kendaraan, atau permintaan sparepart (MR). Bawaan ALL. |
| `posting` | query | enum: `pending`, `posted`, `all` | tidak | Status posting; bawaan pending (belum diposting). |
| `search` | query | `string` | tidak | Cari teks pada tagihan. |
| `startDate` | query | `date` | tidak | Tanggal tagihan mulai (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal tagihan sampai (YYYY-MM-DD). |
| `sort` | query | `string` | tidak | Kolom urut. |
| `page` | query | `number` | tidak | Halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 500). |

**Contoh pemanggilan**

```json
{
  "tool": "eambill_list",
  "args": {
    "kind": "ALL",
    "posting": "pending"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: tagihan[] (jenis, id, tanggal, nominal, status posting), total, page, limit }.>"
}
```

**Isi hasil:** { data: tagihan[] (jenis, id, tanggal, nominal, status posting), total, page, limit }.

**Tool terkait:** [`eambill_summary`](#eambill_summary), [`eambill_pay`](#eambill_pay)

### eambill_pay

**Ringkasan:** Memposting satu Tagihan EAM ke akuntansi lewat services/gaFinance: method JOURNAL = jurnal langsung lunas dari kas/bank; method PURCHASE_INVOICE = faktur pembelian ke Supplier (dilunasi lewat modul Pembayaran). Tagihan dibayar sekali penuh, tidak bisa sebagian; untuk bayar bertahap pakai PURCHASE_INVOICE dengan nilai penuh lalu pay_record.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya Keuangan: izin payment_request edit pada seluruh endpoint /payment-requests/eam.
- **Handler:** `POST /api/payment-requests/eam/:kind/:id/pay` (src/routes/paymentRequestEam.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `kind` | path | `string` | ya | VEHICLE_TAX \| SERVICE_LOG \| MATERIAL_REQUEST. |
| `id` | path | `string` | ya | ID dokumen EAM sumber. |
| `method` | body | enum: `JOURNAL`, `PURCHASE_INVOICE` | ya | JOURNAL atau PURCHASE_INVOICE. |
| `accountId` | body | `string` | tidak | Akun beban atau biaya dibayar dimuka (coa_flat rule=purchase_line); SERVICE_LOG JOURNAL hanya akun beban. Bawaan per jenis bila kosong. |
| `creditAccountId` | body | `string` | tidak | Akun kas/bank yang dipetakan ke peran CASH di Akun Sistem (coa_flat rule=payment_account); hanya JOURNAL. Kosong = akun CASH pertama. |
| `partyId` | body | `string` | tidak | Supplier (wajib untuk PURCHASE_INVOICE). |
| `amount` | body | `number` | tidak | Nominal yang benar-benar dibayar (bawaan: nilai dokumen EAM). Tagihan langsung selesai dengan nominal ini, jadi nominal lain ditolak tanpa confirmFinalAmount. SERVICE_LOG JOURNAL selalu memakai biaya service log; nilai lain ditolak. |
| `confirmFinalAmount` | body | `boolean` | tidak | Hanya bila amount berbeda dari nilai tagihan: true = pengguna memastikan amount adalah nilai akhir dan selisihnya tidak ditagih lagi. Tanyakan dulu, jangan diisi tanpa penegasan pengguna. Bukan untuk bayar sebagian. |
| `date` | body | `date` | tidak | Tanggal pembayaran/Invoice (YYYY-MM-DD), wajib: tanyakan bila belum disebut, jangan memakai tanggal dokumen tanpa konfirmasi. Hanya SERVICE_LOG JOURNAL boleh kosong; jurnalnya selalu bertanggal service log, tanggal lain ditolak. |
| `dueDate` | body | `date` | tidak | Jatuh tempo Invoice; sebelum tanggal Invoice ditolak DATE_ORDER_INVALID. |
| `notes` | body | `string` | tidak | Catatan. |

**Contoh pemanggilan**

```json
{
  "tool": "eambill_pay",
  "args": {
    "kind": "<kind>",
    "id": "<id>",
    "method": "JOURNAL"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting Tagihan EAM <kind> (<id>), cara: jurnal, langsung lunas"
}
```

**Isi hasil:** { success, data: hasil posting (jurnal/faktur) }.

**Efek pembukuan/stok:** JOURNAL: DR akun beban (accountId atau bawaan per jenis) / CR Kas/Bank (creditAccountId atau pemetaan bawaan) — lunas. PURCHASE_INVOICE: DR akun beban / CR Hutang Usaha (akun AP terpetakan di Akun Sistem, bawaan 2.1.1; butuh partyId Supplier), hutang dilunasi kemudian via Pembayaran. Dokumen EAM ditandai sudah diposting.

**Teks konfirmasi:** Posting Tagihan EAM[ {kind}][ ({id})][, cara: {method}][, Rp {amount}]

**Prasyarat**

- Tagihan belum diposting.
- Tahun buku terbuka.
- Supplier ada bila PURCHASE_INVOICE.

**Error umum**

- 400: Jenis tagihan tidak dikenal
- 400: akun debit = akun kredit
- 400: Supplier wajib untuk PURCHASE_INVOICE
- 400: date kosong atau bukan tanggal kalender (mis. 2026-02-31), kecuali SERVICE_LOG JOURNAL; dueDate bukan tanggal kalender
- 400: sudah diposting
- 409 GA_TAX_PAID_MANUALLY: pajak PAID yang dicatat manual di keuangan; memposting lagi menggandakan beban
- 400 ACCOUNT_MAPPING_MISSING: peran AP (PURCHASE_INVOICE) atau CASH (JOURNAL tanpa akun sumber) belum dipetakan di Akun Sistem
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 PARTY_TYPE_MISMATCH: Supplier PURCHASE_INVOICE bertipe Customer tidak punya sisi Hutang; pilih Supplier atau Both
- 400 ACCOUNT_ROOT_TYPE / ACCOUNT_CONTROL / ACCOUNT_GROUP / ACCOUNT_INACTIVE / ACCOUNT_NOT_FOUND / PURCHASE_LINE_INVENTORY: accountId bukan akun beban atau biaya dibayar dimuka yang aktif dan rinci. Aset tetap, akumulasi penyusutan, uang jaminan, uang muka, hutang reimburse, pajak, dan akun kontrol ditolak; pilih dari coa_flat rule=purchase_line. SERVICE_LOG JOURNAL hanya akun beban (EXPENSE)
- 400 ACCOUNT_ROLE_REQUIRED: JOURNAL dengan creditAccountId yang tidak dipetakan sebagai Kas & Bank (CASH) di Akun Sistem; pilih dari coa_flat rule=payment_account
- 400 GA_VEHICLE_JOURNAL_VALUE_FIXED: SERVICE_LOG JOURNAL dengan amount/date selain biaya/tanggal service log; ubah service log-nya atau pakai PURCHASE_INVOICE
- 409 GA_BILL_AMOUNT_DIFFERS: amount berbeda dari nilai tagihan (pesan menyebut keduanya dan selisihnya); tidak ada yang diposting. Tanyakan ke pengguna apakah itu nilai akhir, lalu kirim ulang dengan confirmFinalAmount: true; bila bayar bertahap, pakai PURCHASE_INVOICE dengan nilai penuh

**Tool terkait:** [`eambill_list`](#eambill_list), [`eambill_cancel`](#eambill_cancel)

### eambill_summary

**Ringkasan:** Ringkasan antrean Tagihan EAM: jumlah dan nominal yang belum diposting serta yang cocok dengan filter (badge tab).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya Keuangan: izin payment_request edit pada seluruh endpoint /payment-requests/eam.
- **Handler:** `GET /api/payment-requests/eam/summary` (src/routes/paymentRequestEam.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `kind` | query | enum: `ALL`, `VEHICLE_TAX`, `SERVICE_LOG`, `MATERIAL_REQUEST` | tidak | Jenis tagihan: pajak/STNK/KIR kendaraan, service kendaraan, atau permintaan sparepart (MR). Bawaan ALL. |
| `posting` | query | enum: `pending`, `posted`, `all` | tidak | Status posting; bawaan pending (belum diposting). |
| `search` | query | `string` | tidak | Cari teks pada tagihan. |
| `startDate` | query | `date` | tidak | Tanggal tagihan mulai (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal tagihan sampai (YYYY-MM-DD). |

**Contoh pemanggilan**

```json
{
  "tool": "eambill_summary",
  "args": {
    "kind": "ALL",
    "posting": "pending"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ pendingCount, pendingAmount, matchedCount, matchedAmount }.>"
}
```

**Isi hasil:** { pendingCount, pendingAmount, matchedCount, matchedAmount }.

**Tool terkait:** [`eambill_list`](#eambill_list)

### payreq_advances_ledger

**Ringkasan:** Buku pembantu uang muka karyawan per tanggal: siapa memegang uang muka berapa pada akhir hari asOf, dari Pengajuan Pembayaran (uang muka dan perjalanan dinas, dikurangi pertanggungjawaban) ditambah kasbon Buku Kas (uang_muka dikurangi terima_kasbon) dan saldo awal kasbon per karyawan, dan perbandingannya dengan saldo akun Uang Muka Karyawan (1.5.6) di Buku Besar. Dihitung dari tanggal jurnal yang masih aktif. Pakai untuk pertanyaan sisa kasbon seseorang, umur uang muka, atau posisi per akhir bulan/tahun. Baris employeeId null = baris kasbon lama tanpa karyawan; tetapkan lewat kas_baris_tetapkan_karyawan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `view`)
- **Catatan akses:** Keuangan/penampil semua melihat seluruh karyawan; pengguna lain hanya uang muka sendiri.
- **Handler:** `GET /api/payment-requests/advances` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `asOf` | query | `date` | tidak | Posisi per akhir hari ini (YYYY-MM-DD). Bawaan hari ini. |
| `search` | query | `string` | tidak | Cari sebagian nama karyawan. |
| `page` | query | `number` | tidak | Halaman karyawan (mulai 1). |
| `limit` | query | `number` | tidak | Karyawan per halaman (bawaan 50, maksimal 200). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_advances_ledger",
  "args": {
    "asOf": "2026-01-31",
    "search": "<search>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data[{employeeId, name, isActive, balance, requestBalance, cashBookBalance, oldestDays, >"
}
```

**Isi hasil:** { data[{employeeId, name, isActive, balance, requestBalance, cashBookBalance, oldestDays, documents[{source REQUEST|CASH_BOOK|OPENING, id, number, journalEntryId, day, description, amount, remaining, ageDays, settlementStatus}]}], total, page, limit, asOf, totals{balance, requestBalance, cashBookBalance}, accounts[{accountId, accountNumber, name, gl, register, difference, note}] }. documents hanya yang masih bersisa pada asOf; jumlah remaining = balance. Pengembalian kasbon menutup kasbon tertua dulu, saldo awal termasuk. OPENING = saldo awal kasbon (number dan journalEntryId null), termasuk dalam cashBookBalance. settlementStatus adalah status SEKARANG (bisa SETTLED walau pada asOf belum), null pada REQUEST = dibayar tanpa pertanggungjawaban. totals mencakup semua karyawan yang cocok, bukan hanya halaman ini. accounts: difference = gl - register, note remapResidue = sapu akun bekas peran (sysacct_sweep), sharedAccount = akun juga dipakai peran lain; accounts null bila pemanggil hanya boleh melihat miliknya.

**Error umum**

- 400: format asOf bukan YYYY-MM-DD

**Tool terkait:** [`payreq_advances_summary`](#payreq_advances_summary), [`kas_daftar_karyawan`](kas-bank.md#kas_daftar_karyawan), [`kas_baris_tetapkan_karyawan`](kas-bank.md#kas_baris_tetapkan_karyawan), [`hc_run`](sistem.md#hc_run)

### payreq_advances_summary

**Ringkasan:** Ringkasan uang muka/perjalanan dinas yang sudah dibayar tetapi belum dipertanggungjawabkan, keadaan sekarang: jumlah, total nominal, yang lewat batas (14 hari sejak bayar), dan rincian per karyawan. Hanya Pengajuan Pembayaran, tanpa kasbon Buku Kas dan tanpa pengajuan yang dibayar tanpa pertanggungjawaban; untuk saldo uang muka karyawan seluruhnya, per tanggal, atau yang dicocokkan dengan Buku Besar pakai payreq_advances_ledger.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `view`)
- **Catatan akses:** Keuangan/penampil semua melihat seluruh karyawan; pengguna lain hanya uang muka sendiri.
- **Handler:** `GET /api/payment-requests/advances/summary` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "payreq_advances_summary",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ count, amount, overdueCount, overdueAmount, byEmployee[] }.>"
}
```

**Isi hasil:** { count, amount, overdueCount, overdueAmount, byEmployee[] }.

**Tool terkait:** [`payreq_settlement_save`](#payreq_settlement_save), [`payreq_advances_ledger`](#payreq_advances_ledger)

### payreq_approve

**Ringkasan:** Menyetujui pengajuan pada tahap sekarang: SUBMITTED → PENDING_FINANCE; PENDING_FINANCE → PENDING_DIRECTOR bila ada aturan PaymentRequest yang cocok ambang nominalnya, selain itu APPROVED (Siap Dibayar); PENDING_DIRECTOR → APPROVED. Pada tahap Keuangan boleh menyertakan lineAccounts (akun biaya per baris). Persetujuan terakhir REIMBURSEMENT langsung membukukan bebannya di tanggal tiap nota (lihat postingEffect); untuk itu semua baris wajib punya akun biaya sejak tahap Keuangan. Tahap Keuangan ditolak bila pengajuan mirip Invoice Pembelian terbuka Supplier yang sama, sampai dikonfirmasi dengan duplicateReason + duplicateInvoices. Pengajuan yang membayar Invoice Pembelian ditolak di tahap Keuangan bila Invoice-nya sudah lunas atau sisanya kurang dari nominal.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hak memutuskan bergantung tahap: SUBMITTED = atasan langsung pengaju; PENDING_FINANCE = user dengan izin payment_request edit (Keuangan); PENDING_DIRECTOR = role dari aturan persetujuan PaymentRequest (atau super-admin). Tidak ada yang boleh memproses pengajuannya sendiri.
- **Handler:** `POST /api/payment-requests/:id/approve` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `note` | body | `string` | tidak | Catatan persetujuan (opsional). |
| `lineAccounts` | body | `array<object>` | tidak | Hanya tahap Keuangan: [{id (id baris rincian), expenseAccountId}] untuk menetapkan akun biaya. |
| `lineAccounts[].id` | body | `string` | ya |  |
| `lineAccounts[].expenseAccountId` | body | `string` | ya |  |
| `duplicateReason` | body | `string` | tidak | Alasan pengguna bahwa ini bukan tagihan yang sama dengan Invoice di duplicateInvoices (min 3 karakter). Jangan mengarang alasan. |
| `duplicateInvoices` | body | `array<string>` | tidak | Nomor semua Invoice Pembelian di payreq_get duplicateBills yang sudah diperiksa pengguna. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_approve",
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
  "confirm": "Setujui Pengajuan Pembayaran <id>"
}
```

**Isi hasil:** Pengajuan dengan status tahap berikutnya.

**Efek pembukuan/stok:** Tidak ada efek stok. Persetujuan terakhir jenis REIMBURSEMENT, bila akun sistem Hutang Reimburse Karyawan (EMPLOYEE_REIMBURSE_PAYABLE) dipetakan dan semua baris bertanggal: satu jurnal JV-… per tanggal nota, DR akun biaya / CR Hutang Reimburse Karyawan, bertanggal hari nota itu; periode terkunci/tertutup pindah ke hari pertama periode terbuka. Selain itu tidak ada jurnal: beban dibukukan saat payreq_pay. Menentukan direktur penyetuju dan membuat pengajuan siap dibayar.

**Teks konfirmasi:** Setujui Pengajuan Pembayaran {id}

**Prasyarat**

- Reimbursement: bukti (nota atau kuitansi) sudah dilampirkan.

**Error umum**

- 400: tidak sedang menunggu persetujuan
- 400: tidak dapat memproses pengajuan sendiri
- 400: bukan atasan/Keuangan/direktur yang berwenang
- 400: akun biaya baris N belum diisi (reimbursement yang akan dibukukan); sertakan lineAccounts
- 400: tanggal belanja baris N sesudah hari ini; kembalikan untuk direvisi (payreq_return)
- 400 FISCAL_YEAR_MISSING: belum ada tahun buku untuk bulan belanjanya
- 400 PERIOD_LOCKED: hari pertama periode terbuka belum tiba
- 409 VENDOR_BILL_DUPLICATE: ada Invoice Pembelian terbuka dari Supplier yang sama dengan nominal ±1% dan tanggal ±60 hari. Tampilkan payreq_get duplicateBills kepada pengguna; ulangi dengan duplicateReason dan duplicateInvoices hanya bila pengguna menyatakan tagihannya berbeda dan memberi alasannya
- 400 PR_INVOICE_NOT_OPEN: Invoice Pembelian tidak ditemukan, sudah lunas, draft, atau dibatalkan; kembalikan atau tolak pengajuannya
- 400 PR_INVOICE_OVER_OUTSTANDING: nominal melebihi sisa Invoice Pembelian (pesan menyebut sisanya); kembalikan untuk direvisi (payreq_return)
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal
- 400 PR_ATTACHMENT_REQUIRED: reimbursement tanpa bukti; kembalikan untuk direvisi (payreq_return), pengaju melampirkan notanya

**Tool terkait:** [`payreq_reject`](#payreq_reject), [`payreq_return`](#payreq_return), [`payreq_set_accounts`](#payreq_set_accounts), [`payreq_pay`](#payreq_pay)

### payreq_attachment_add

**Ringkasan:** Melampirkan SATU berkas (JPG/PNG/WebP/PDF, maks. 5 MB) ke pengajuan yang masih editable (DRAFT/REVISION; scope=settlement untuk pertanggungjawaban). Dua cara: (1) tanpa contentBase64 → salin lampiran dari panel chat Entaris pengguna ini (bawaan: lampiran pada pesan chat saat ini, atau pilih dengan chatAttachmentId); (2) contentBase64+fileName → isi berkas dibawa langsung (batas body MCP 256 KB ≈ 180 KB berkas; lebih besar lewat cara 1 atau att_upload_link dengan referenceType payment_request / payment_request_settlement). Jenis berkas ditentukan dari isi, bukan nama. Jenis pengajuan yang mewajibkan lampiran (requiresAttachment) baru bisa diajukan setelah ini.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Pengaju, hanya saat pengajuan (atau pertanggungjawaban bila scope=settlement) masih bisa diubah. Lampiran chat harus milik pengguna yang sama.
- **Handler:** `POST /api/payment-requests/:id/attachments/json` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID pengajuan (UUID). |
| `fileName` | body | `string` | tidak | Nama berkas (wajib bila contentBase64 diisi; opsional untuk mengganti nama lampiran chat). |
| `contentBase64` | body | `string` | tidak | Isi berkas base64 (tanpa/dengan prefix data:). Maks. ±180 KB karena batas body MCP; kosongkan untuk memakai lampiran panel chat. |
| `mimeType` | body | `string` | tidak | Petunjuk jenis (image/jpeg, image/png, image/webp, application/pdf); ditolak bila tak cocok dengan isi berkas. |
| `chatAttachmentId` | body | `string` | tidak | ID lampiran panel chat milik pengguna ini. Kosong → lampiran pada pesan chat yang sedang berjalan. |
| `scope` | body | `string` | tidak | 'request' (bawaan, bukti pengajuan) atau 'penyelesaian' (bukti pertanggungjawaban). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_attachment_add",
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
  "data": "<Metadata lampiran yang tersimpan (id, fileName, mimeType, fileSize, scope).>"
}
```

**Isi hasil:** Metadata lampiran yang tersimpan (id, fileName, mimeType, fileSize, scope).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; berkas tersimpan sebagai lampiran pengajuan.

**Teks konfirmasi:** Lampirkan berkas ke Pengajuan Pembayaran {id}

**Error umum**

- 400: Tidak ada lampiran pada pesan chat ini
- 400: Maksimal 10 lampiran per pengajuan
- 400: File tidak dikenali sebagai JPG/PNG/WebP/PDF
- 400: Ukuran file maksimal 5 MB
- 400: pengajuan tidak bisa diubah
- 413: body MCP > 256 KB (pakai att_upload_link atau lampiran chat)

**Tool terkait:** [`payreq_get`](#payreq_get), [`payreq_submit`](#payreq_submit), [`payreq_attachment_delete`](#payreq_attachment_delete)

### payreq_attachment_delete

**Ringkasan:** Menghapus satu lampiran (nota/kuitansi) dari pengajuan yang masih editable. Hanya metadata/berkas lampiran. Untuk menambah lampiran gunakan payreq_attachment_add; unduh berkas tidak tersedia sebagai tool.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Pengaju, hanya saat pengajuan/pertanggungjawaban masih bisa diubah.
- **Handler:** `DELETE /api/payment-requests/:id/attachments/:attId` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `attId` | path | `string` | ya | ID lampiran. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_attachment_delete",
  "args": {
    "id": "<id>",
    "attId": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Hapus lampiran Pengajuan Pembayaran <id>"
}
```

**Isi hasil:** Konfirmasi penghapusan.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; lampiran dihapus permanen.

**Teks konfirmasi:** Hapus lampiran Pengajuan Pembayaran {id}

**Tool terkait:** [`payreq_get`](#payreq_get)

### payreq_cancel

**Ringkasan:** Pengaju membatalkan pengajuannya selama belum PAID/ditolak/dibatalkan (DRAFT, REVISION, SUBMITTED, PENDING_FINANCE, PENDING_DIRECTOR, APPROVED). Status CANCELLED, final. Alasan (reason) opsional, tetapi wajib untuk reimbursement APPROVED yang bebannya sudah dibukukan (payreq_get accrual terisi): itu hanya bisa dibatalkan pemegang hak doc.cancel, yaitu pengajunya sendiri atau Keuangan, dan jurnal akrualnya ikut dibatalkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya pengaju; reimbursement yang sudah dibukukan: pemegang hak doc.cancel (pengaju atau Keuangan).
- **Handler:** `POST /api/payment-requests/:id/cancel` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | tidak | Alasan pembatalan (maks 1000 karakter); wajib min 3 karakter bila accrual terisi. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_cancel",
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
  "confirm": "Batalkan Pengajuan Pembayaran <id>"
}
```

**Isi hasil:** Pengajuan berstatus CANCELLED.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok, kecuali reimbursement yang bebannya sudah dibukukan saat disetujui: semua jurnal akrualnya dibatalkan, atau ditolak utuh bila salah satu periodenya tertutup atau terkunci. Pengajuan yang sudah PAID tidak bisa dibatalkan di sini: Keuangan harus membatalkan pembayaran dulu.

**Teks konfirmasi:** Batalkan Pengajuan Pembayaran {id}

**Error umum**

- 400: hanya pengaju
- 400: sudah dibayar/ditolak/dibatalkan
- 400: beban sudah dibukukan sebagai hutang reimburse, butuh hak doc.cancel
- 400 PERIOD_CLOSED: tahun buku jurnal akrualnya tertutup
- 400 PERIOD_LOCKED: periode jurnal akrualnya dikunci (period_lock_get)

**Tool terkait:** [`payreq_cancel_payment`](#payreq_cancel_payment)

### payreq_cancel_payment

**Ringkasan:** Keuangan membatalkan pembayaran: jurnal pembayaran dibatalkan dan pengajuan kembali ke APPROVED (Siap Dibayar). Jurnal akrual reimbursement tetap ada, jadi hutangnya terbuka lagi. Ditolak bila pertanggungjawaban uang muka sudah berjalan/selesai atau tahun buku jurnal sudah ditutup. Alasan wajib. Pengajuan yang membayar Invoice Pembelian: Payment-nya ikut dibatalkan dan sisa Invoice kembali; butuh hak doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Keuangan (payment_request edit); ditambah doc.cancel bila pengajuannya membayar Invoice Pembelian.
- **Handler:** `POST /api/payment-requests/:id/cancel-payment` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | ya | Alasan (wajib untuk audit). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_cancel_payment",
  "args": {
    "id": "<id>",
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
  "confirm": "Batalkan pembayaran atas Pengajuan Pembayaran <id>. Jurnalnya dibatalkan"
}
```

**Isi hasil:** Pengajuan berstatus APPROVED.

**Efek pembukuan/stok:** Membalik jurnal pembayaran (void): akun biaya/Uang Muka Karyawan/Hutang Reimburse Karyawan dan Kas/Bank kembali ke saldo sebelum bayar. Pengajuan untuk Invoice Pembelian: sama dengan pay_cancel (Hutang Usaha dan sisa Invoice naik kembali).

**Teks konfirmasi:** Batalkan pembayaran atas Pengajuan Pembayaran {id}. Jurnalnya dibatalkan

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: belum dibayar
- 400: pertanggungjawaban uang muka sudah berjalan
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 JOURNAL_LINKED_FIXED_ASSET: jurnalnya adalah jurnal perolehan aset tetap yang masih terdaftar (pesan menyebut nomor FA); batalkan pendaftaran asetnya dulu (fa_cancel_registration)
- 400: butuh hak doc.cancel (pengajuan yang membayar Invoice Pembelian)
- 400 PAYMENT_HAS_ACTIVE_REFUND: Payment-nya punya refund aktif; batalkan refund itu dulu lewat pay_cancel
- 400 PAYMENT_HAS_REPAIR_CREDIT: kelebihan bayar Payment-nya sudah dijadikan uang muka oleh skrip perbaikan data lama, atau sudah ikut dalam uang muka dari pembayaran lain pihak yang sama; minta operator meng-undo run perbaikannya dulu dengan persetujuan akuntan

**Tool terkait:** [`payreq_pay`](#payreq_pay)

### payreq_create

**Ringkasan:** Membuat Pengajuan Pembayaran berstatus DRAFT (nomor PP-… otomatis) oleh pengguna login sebagai pengaju. Belum masuk antrean persetujuan sampai diajukan. Jenis TRAVEL memakai tujuan/tanggal/peserta dan rincian per kategori. Pembayaran Supplier: tanyakan nomor tagihannya (vendorInvoiceNo); satu nomor hanya untuk satu pengajuan aktif per Supplier. Membayar Invoice Pembelian yang sudah dicatat: isi purchaseInvoiceId (dari pi_list) dan invoiceAmount, lines [] kosong; jenisnya harus VENDOR_PAYMENT dan partyId = Supplier Invoice itu.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Semua pengguna login boleh (tanpa gate modul di mount); hanya pengaju yang bisa mengubah/membatalkan, pengaju dan pihak terkait yang bisa melihat. Catatan: modul payment_request dipakai sebagai acuan dokumentasi/batas AIRA, bukan syarat endpoint.
- **Handler:** `POST /api/payment-requests` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `typeId` | body | `string` | ya | ID jenis pengajuan aktif (payreqtype_list). |
| `costCenterId` | body | `string` | tidak | ID cost center (opsional). |
| `department` | body | `string` | tidak | Departemen pengaju. |
| `payeeKind` | body | enum: `EMPLOYEE`, `VENDOR` | ya | EMPLOYEE = karyawan; VENDOR = Supplier (wajib partyId). |
| `partyId` | body | `string` | tidak | ID Supplier bila payeeKind=VENDOR. |
| `payeeName` | body | `string` | ya | Nama penerima. |
| `vendorInvoiceNo` | body | `string` | tidak | Nomor tagihan/invoice yang tertulis di tagihan Supplier (payeeKind=VENDOR; diabaikan untuk karyawan, uang muka, dan perjalanan). Wajib saat submit jenis VENDOR_PAYMENT tanpa purchaseInvoiceId. |
| `purchaseInvoiceId` | body | `string` | tidak | ID Invoice Pembelian terbuka yang dibayar pengajuan ini (pi_list). Beban sudah dibukukan di Invoice, jadi lines harus [] dan vendorInvoiceNo diabaikan. |
| `invoiceAmount` | body | `number` | tidak | Nominal yang dibayar, maksimal sisa Invoice (outstanding). Wajib bila purchaseInvoiceId diisi, selain itu diabaikan. |
| `bankName` | body | `string` | tidak | Nama bank penerima. |
| `bankAccountNo` | body | `string` | tidak | Nomor rekening penerima. |
| `bankAccountHolder` | body | `string` | tidak | Nama pemilik rekening. |
| `purpose` | body | `string` | ya | Keperluan/tujuan (min 3 karakter). |
| `neededBy` | body | `string` | tidak | Tanggal dibutuhkan (YYYY-MM-DD). |
| `travelDestination` | body | `string` | tidak | Tujuan (wajib saat submit jenis TRAVEL). |
| `travelStartDate` | body | `date` | tidak | Tanggal berangkat. |
| `travelEndDate` | body | `date` | tidak | Tanggal pulang. |
| `travelParticipants` | body | `string` | tidak | Peserta perjalanan. |
| `lines` | body | `array<object>` | ya | Rincian biaya: array {description*, amount*, expenseAccountId, costCenterId, expenseDate, category (TRANSPORT\|LODGING\|PER_DIEM\|MEALS\|OTHER hanya jenis TRAVEL), quantity, unitAmount}. Maks 100 baris. Tanpa expenseAccountId dipakai akun bawaan jenis; bila akun itu tidak boleh dipakai, baris dibiarkan kosong dan Keuangan mengisinya.  expenseDate = tanggal belanja (YYYY-MM-DD): boleh kosong di draft, tetapi wajib di semua baris saat payreq_submit untuk jenis REIMBURSEMENT, VENDOR_PAYMENT, dan OTHER. |
| `lines[].description` | body | `string` | ya |  |
| `lines[].amount` | body | `number` | ya |  |
| `lines[].expenseAccountId` | body | `string` | tidak |  |
| `lines[].costCenterId` | body | `string` | tidak |  |
| `lines[].expenseDate` | body | `string` | tidak |  |
| `lines[].category` | body | enum: `TRANSPORT`, `LODGING`, `PER_DIEM`, `MEALS`, `OTHER` | tidak | Perjalanan dinas: kategori + tarif × jumlah (amount = quantity × unitAmount). |
| `lines[].quantity` | body | `number` | tidak |  |
| `lines[].unitAmount` | body | `number` | tidak |  |
| `currency` | body | enum: `IDR` | tidak | Hanya 'IDR': pengajuan hanya rupiah, semua nominal dalam Rupiah. Pengajuan valas belum didukung (ditolak 400). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_create",
  "args": {
    "typeId": "<id>",
    "payeeKind": "EMPLOYEE",
    "payeeName": "<payeeName>",
    "purpose": "<purpose>",
    "lines": [
      {
        "description": "<description>",
        "amount": 1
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
  "data": "<Pengajuan draft (id, number, status DRAFT, totalAmount).>"
}
```

**Isi hasil:** Pengajuan draft (id, number, status DRAFT, totalAmount).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (draft).

**Teks konfirmasi:** Buat draft Pengajuan Pembayaran

**Prasyarat**

- Jenis pengajuan aktif.
- Supplier ada bila payeeKind=VENDOR.
- Akun biaya (bila diisi) adalah akun detail aktif.

**Error umum**

- 400: jenis tidak aktif
- 400: pilih Supplier
- 400: akun biaya tidak valid
- 400: Pengajuan hanya rupiah (currency selain IDR)
- 400 VENDOR_INVOICE_NO_USED: nomor tagihan Supplier ini sudah dipakai pengajuan lain yang masih aktif (pesan menyebut nomornya); periksa pengajuan itu, jangan mengubah nomor tagihan supaya lolos
- 400 PR_INVOICE_REQUEST_INVALID: purchaseInvoiceId hanya untuk jenis VENDOR_PAYMENT, Supplier Invoice yang sama, invoiceAmount > 0, dan lines kosong
- 400 PR_INVOICE_NOT_OPEN: Invoice Pembelian tidak ditemukan, sudah lunas, draft, atau dibatalkan
- 400 PR_INVOICE_OVER_OUTSTANDING: nominal melebihi sisa Invoice Pembelian (pesan menyebut sisanya)
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa mengajukan dana; pengajuannya harus atas nama orang yang mempertanggungjawabkannya
- 403 PR_INVOICE_FORBIDDEN: purchaseInvoiceId butuh izin melihat Invoice Pembelian (purchase_invoice view)
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka

**Tool terkait:** [`payreqtype_list`](#payreqtype_list), [`payreq_submit`](#payreq_submit), [`coa_flat`](akuntansi.md#coa_flat), [`pi_list`](pembelian.md#pi_list)

### payreq_get

**Ringkasan:** Detail satu pengajuan: header, rincian biaya, lampiran, riwayat tahap (history), jurnal pembayaran, data pertanggungjawaban uang muka, daftar jurnal selain pembayaran yang masih aktif (journals: jenis PENYELESAIAN/ACCRUAL, hari asal (originDay; tanggal jurnalnya lebih akhir bila periodenya sudah ditutup), jumlah uang muka yang ditutup), hutang reimburse yang sudah dibukukan (accrual: akun dan payFrom = tanggal bayar paling awal), peringatan (warnings: kemungkinan tagihan ganda, atau Invoice Pembelian yang sama juga diajukan di pengajuan lain; untuk Keuangan juga mengapa beban reimbursement baru dibukukan saat dibayar), Invoice Pembelian terbuka yang mirip dan belum dikonfirmasi (duplicateBills, khusus Keuangan: invoiceNumber, date, grandTotal, outstanding), nomor tagihan Supplier (vendorInvoiceNo), Invoice Pembelian yang dibayar pengajuan ini (purchaseInvoice: invoiceNumber, status, grandTotal, outstanding) dan Payment-nya sesudah dibayar (payment.paymentNumber), umur uang muka, dan daftar aksi yang boleh dilakukan pengguna saat ini (ubah, decide, verify, pay, cancel, cancelPayment, penyelesaian.*).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `view`)
- **Catatan akses:** Semua pengguna login boleh (tanpa gate modul di mount); hanya pengaju yang bisa mengubah/membatalkan, pengaju dan pihak terkait yang bisa melihat. Catatan: modul payment_request dipakai sebagai acuan dokumentasi/batas AIRA, bukan syarat endpoint.
- **Handler:** `GET /api/payment-requests/:id` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_get",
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
  "data": "<Pengajuan lengkap + advanceAge + actions.>"
}
```

**Isi hasil:** Pengajuan lengkap + advanceAge + actions.

**Error umum**

- 404: tidak ditemukan / tidak boleh dilihat

**Tool terkait:** [`payreq_approve`](#payreq_approve), [`payreq_pay`](#payreq_pay)

### payreq_list

**Ringkasan:** Daftar Pengajuan Pembayaran per tab (scope): mine (milik saya, bawaan), approvals (menunggu keputusan saya), payable (siap dibayar, khusus Keuangan), advances (uang muka belum dipertanggungjawabkan), all (semua, perlu izin payment_request view). Filter: status, settlementStatus, typeId, startDate/endDate, search, sort, page, limit (maks 500).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `view`)
- **Catatan akses:** Semua pengguna login boleh (tanpa gate modul di mount); hanya pengaju yang bisa mengubah/membatalkan, pengaju dan pihak terkait yang bisa melihat. Catatan: modul payment_request dipakai sebagai acuan dokumentasi/batas AIRA, bukan syarat endpoint.
- **Handler:** `GET /api/payment-requests` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `scope` | query | enum: `mine`, `approvals`, `payable`, `advances`, `all` | tidak | Tab daftar; bawaan mine. |
| `status` | query | enum: `DRAFT`, `SUBMITTED`, `PENDING_FINANCE`, `PENDING_DIRECTOR`, `APPROVED`, `PAID`, `REJECTED`, `REVISION`, `CANCELLED` | tidak | Filter status pengajuan. |
| `settlementStatus` | query | enum: `OPEN`, `SUBMITTED`, `PENDING_FINANCE`, `REVISION`, `SETTLED` | tidak | Filter status pertanggungjawaban uang muka. |
| `typeId` | query | `string` | tidak | ID jenis pengajuan. |
| `startDate` | query | `date` | tidak | Tanggal pengajuan dibuat mulai (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal pengajuan dibuat sampai (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor, keperluan, penerima, atau nama pengaju. |
| `sort` | query | `string` | tidak | Kolom urut; awalan - = menurun. |
| `page` | query | `number` | tidak | Halaman (bawaan 1). |
| `limit` | query | `number` | tidak | Baris per halaman (bawaan 25, maks 500). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_list",
  "args": {
    "scope": "mine",
    "status": "DRAFT"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: pengajuan[] (number, status, purpose, payeeName, totalAmount, tipe, pengaju), tota>"
}
```

**Isi hasil:** { data: pengajuan[] (number, status, purpose, payeeName, totalAmount, tipe, pengaju), total, page, limit }.

**Error umum**

- 403: scope all/payable tanpa izin payment_request

**Tool terkait:** [`payreq_get`](#payreq_get), [`payreq_summary`](#payreq_summary)

### payreq_meta

**Ringkasan:** Konteks pengguna untuk form & tab Pengajuan Pembayaran: atasan langsung, rekening/departemen terakhir yang dipakai, apakah pengguna Keuangan/dapat melihat semua/super-admin, badge jumlah antrean persetujuan & siap-bayar, dan ringkasan uang muka milik sendiri yang belum dipertanggungjawabkan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `view`)
- **Catatan akses:** Semua pengguna login boleh (tanpa gate modul di mount); hanya pengaju yang bisa mengubah/membatalkan, pengaju dan pihak terkait yang bisa melihat. Catatan: modul payment_request dipakai sebagai acuan dokumentasi/batas AIRA, bukan syarat endpoint.
- **Handler:** `GET /api/payment-requests/meta` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "payreq_meta",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ openAdvances, overdueDays, me, role, isFinance, canViewAll, isSuperAdmin, lastPayee, bad>"
}
```

**Isi hasil:** { openAdvances, overdueDays, me, role, isFinance, canViewAll, isSuperAdmin, lastPayee, badges }.

**Tool terkait:** [`payreq_list`](#payreq_list), [`payreq_create`](#payreq_create)

### payreq_pay

**Ringkasan:** Keuangan membayar pengajuan berstatus APPROVED (Siap Dibayar): memposting satu jurnal seimbang dari akun kas/bank yang dipilih pada paymentDate dan mengubah status menjadi PAID. Reimbursement yang bebannya sudah dibukukan saat disetujui (payreq_get accrual terisi) melunasi hutangnya; paymentDate paling awal = accrual.payFrom. Jenis uang muka/perjalanan dinas selalu membuka pertanggungjawaban (settlementStatus OPEN). Kemungkinan tagihan ganda diperiksa lagi: Invoice Pembelian mirip yang belum dikonfirmasi saat persetujuan menahan pembayaran. Pengajuan yang membayar Invoice Pembelian (payreq_get purchaseInvoice terisi) dibayar sebagai Pembayaran Supplier (PAY-…) yang dialokasikan ke Invoice itu, bukan beban baru; jangan mencatatnya lagi dengan pay_record.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Keuangan (payment_request edit); bukan pengaju.
- **Handler:** `POST /api/payment-requests/:id/pay` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `cashAccountId` | body | `string` | ya | Akun kas/bank sumber dana: akun detail aktif yang dipetakan Kas & Bank (CASH) di Akun Sistem, dicocokkan per id; bukan akun biaya. |
| `paymentDate` | body | `date` | ya | Tanggal bayar (YYYY-MM-DD) di tahun buku terbuka. |
| `reference` | body | `string` | tidak | Referensi/bukti transfer (opsional). |
| `duplicateReason` | body | `string` | tidak | Alasan pengguna bahwa ini bukan tagihan yang sama dengan Invoice di duplicateInvoices (min 3 karakter). Jangan mengarang alasan. |
| `duplicateInvoices` | body | `array<string>` | tidak | Nomor semua Invoice Pembelian di payreq_get duplicateBills yang sudah diperiksa pengguna. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_pay",
  "args": {
    "id": "<id>",
    "cashAccountId": "<id>",
    "paymentDate": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Bayar Pengajuan Pembayaran <id> dari <id> tanggal 31 Jan 2026"
}
```

**Isi hasil:** Pengajuan berstatus PAID + nomor jurnal pembayaran (paymentId bila membayar Invoice Pembelian).

**Efek pembukuan/stok:** Jurnal JV-… (status Submitted): jenis biasa → DR akun biaya per baris (dikelompokkan per akun) / CR Kas/Bank (akun CASH); reimbursement ber-accrual → DR Hutang Reimburse Karyawan (akun yang memegang saldonya) / CR Kas/Bank; CASH_ADVANCE & TRAVEL → DR Uang Muka Karyawan (1.5.6) / CR Kas/Bank. Pengajuan untuk Invoice Pembelian → Payment tipe Pay dengan jurnal JV-PAY-…: DR Hutang Usaha / CR Kas/Bank, sisa Invoice turun, beban tidak berubah. Tahun buku harus terbuka. Tidak ada efek stok.

**Teks konfirmasi:** Bayar Pengajuan Pembayaran {id}[ dari {cashAccountId}][ tanggal {paymentDate}]

**Prasyarat**

- Status APPROVED.
- Semua baris sudah punya akun biaya (kecuali jenis uang muka dan pengajuan untuk Invoice Pembelian).
- Akun sistem Uang Muka Karyawan terpetakan untuk jenis uang muka.

**Error umum**

- 400: hanya Keuangan
- 400: sudah dibayar
- 400: akun biaya baris N belum diisi
- 400: akun kas sama dengan akun biaya
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem
- 400: tahun buku ditutup
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 PAYMENT_BEFORE_ACCRUAL: tanggal bayar sebelum hutang reimburse dibukukan; pakai accrual.payFrom atau sesudahnya
- 409 VENDOR_BILL_DUPLICATE: ada Invoice Pembelian terbuka dari Supplier yang sama dengan nominal ±1% dan tanggal ±60 hari. Tampilkan payreq_get duplicateBills kepada pengguna; ulangi dengan duplicateReason dan duplicateInvoices hanya bila pengguna menyatakan tagihannya berbeda dan memberi alasannya
- 400 PR_INVOICE_NOT_OPEN: Invoice Pembelian tidak ditemukan, sudah lunas, draft, atau dibatalkan (misalnya dibayar lebih dulu lewat modul Pembayaran); pengajuannya dibatalkan pengaju
- 400 PR_INVOICE_OVER_OUTSTANDING: nominal melebihi sisa Invoice Pembelian (pesan menyebut sisanya); ajukan ulang sebesar sisanya
- 400 PAYMENT_ALLOCATION_AFTER_PAYMENT: paymentDate sebelum tanggal Invoice Pembelian
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`payreq_set_accounts`](#payreq_set_accounts), [`payreq_cancel_payment`](#payreq_cancel_payment), [`coa_flat`](akuntansi.md#coa_flat)

### payreq_reject

**Ringkasan:** Menolak pengajuan pada tahap persetujuan (status REJECTED, final). Alasan wajib (min 3 karakter).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hak memutuskan bergantung tahap: SUBMITTED = atasan langsung pengaju; PENDING_FINANCE = user dengan izin payment_request edit (Keuangan); PENDING_DIRECTOR = role dari aturan persetujuan PaymentRequest (atau super-admin). Tidak ada yang boleh memproses pengajuannya sendiri.
- **Handler:** `POST /api/payment-requests/:id/reject` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | ya | Alasan (wajib untuk audit). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_reject",
  "args": {
    "id": "<id>",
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
  "confirm": "Tolak Pengajuan Pembayaran <id>"
}
```

**Isi hasil:** Pengajuan berstatus REJECTED.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Tolak Pengajuan Pembayaran {id}

**Error umum**

- 400: Alasan wajib diisi (minimal 3 karakter)
- 400: tidak berwenang / pengajuan sendiri
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`payreq_approve`](#payreq_approve), [`payreq_return`](#payreq_return)

### payreq_return

**Ringkasan:** Mengembalikan pengajuan ke pengaju untuk direvisi (status REVISION; pengaju mengedit lalu submit ulang). Alasan wajib (min 3 karakter).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hak memutuskan bergantung tahap: SUBMITTED = atasan langsung pengaju; PENDING_FINANCE = user dengan izin payment_request edit (Keuangan); PENDING_DIRECTOR = role dari aturan persetujuan PaymentRequest (atau super-admin). Tidak ada yang boleh memproses pengajuannya sendiri.
- **Handler:** `POST /api/payment-requests/:id/return` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | ya | Alasan (wajib untuk audit). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_return",
  "args": {
    "id": "<id>",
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
  "confirm": "Minta revisi Pengajuan Pembayaran <id>"
}
```

**Isi hasil:** Pengajuan berstatus REVISION.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Minta revisi Pengajuan Pembayaran {id}

**Error umum**

- 400: Alasan wajib diisi
- 400: tidak berwenang / pengajuan sendiri
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`payreq_update`](#payreq_update), [`payreq_submit`](#payreq_submit)

### payreq_set_accounts

**Ringkasan:** Keuangan menetapkan/mengubah akun biaya per baris rincian pada tahap PENDING_FINANCE, PENDING_DIRECTOR atau APPROVED (sebelum dibayar). Akun harus akun detail aktif. Reimbursement yang bebannya sudah dibukukan saat disetujui tidak bisa diganti akunnya.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Keuangan (payment_request edit), bukan pengaju.
- **Handler:** `PUT /api/payment-requests/:id/accounts` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `lineAccounts` | body | `array<object>` | ya | Array {id (id baris rincian), expenseAccountId (akun biaya atau null)}. |
| `lineAccounts[].id` | body | `string` | ya |  |
| `lineAccounts[].expenseAccountId` | body | `string` | ya |  |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_set_accounts",
  "args": {
    "id": "<id>",
    "lineAccounts": [
      {
        "id": "<id>",
        "expenseAccountId": "<id>"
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
  "confirm": "Atur akun biaya 1 baris Pengajuan Pembayaran <id>"
}
```

**Isi hasil:** Pengajuan dengan akun biaya terbaru.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; menentukan akun DR jurnal saat dibayar, atau saat disetujui untuk reimbursement.

**Teks konfirmasi:** Atur akun biaya[ {lineAccounts} baris] Pengajuan Pembayaran {id}

**Error umum**

- 400: hanya Keuangan
- 400: tahap tidak sesuai
- 400: akun bukan akun detail aktif
- 400 PR_ACCRUED: beban sudah dibukukan; batalkan pengajuannya lalu ajukan ulang
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`coa_flat`](akuntansi.md#coa_flat), [`payreq_approve`](#payreq_approve), [`payreq_pay`](#payreq_pay)

### payreq_settlement_approve

**Ringkasan:** Atasan menyetujui pertanggungjawaban (SUBMITTED → PENDING_FINANCE). Tahap Keuangan TIDAK lewat endpoint ini, tetapi memposting pertanggungjawaban.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Tahap atasan: atasan langsung pengaju (snapshot settlementSupervisor). Tahap Keuangan memakai settlement/post.
- **Handler:** `POST /api/payment-requests/:id/settlement/approve` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `note` | body | `string` | tidak | Catatan persetujuan (opsional). |
| `lineAccounts` | body | `array<object>` | tidak | Tidak dipakai di tahap ini: akun per baris diisi Keuangan saat memposting (payreq_settlement_post). |
| `lineAccounts[].id` | body | `string` | ya |  |
| `lineAccounts[].expenseAccountId` | body | `string` | ya |  |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_approve",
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
  "confirm": "Setujui pertanggungjawaban uang muka <id>"
}
```

**Isi hasil:** Pengajuan dengan settlementStatus PENDING_FINANCE.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Setujui pertanggungjawaban uang muka {id}

**Error umum**

- 400: Tahap Keuangan diselesaikan dengan memposting
- 400: bukan atasan yang berwenang / pertanggungjawaban sendiri
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`payreq_settlement_return`](#payreq_settlement_return), [`payreq_settlement_post`](#payreq_settlement_post)

### payreq_settlement_cancel_posting

**Ringkasan:** Keuangan membatalkan posting pertanggungjawaban: semua jurnalnya dibatalkan sekaligus dan settlementStatus kembali PENDING_FINANCE. Ditolak utuh bila salah satu jurnalnya berada di tahun buku tertutup atau bulan terkunci. Alasan wajib. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Keuangan dengan capability doc.cancel.
- **Handler:** `POST /api/payment-requests/:id/settlement/cancel-posting` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | ya | Alasan (wajib untuk audit). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_cancel_posting",
  "args": {
    "id": "<id>",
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
  "confirm": "Batalkan posting pertanggungjawaban uang muka <id>"
}
```

**Isi hasil:** Pengajuan dengan settlementStatus PENDING_FINANCE.

**Efek pembukuan/stok:** Membalik (void) jurnal pertanggungjawaban: akun biaya, Uang Muka Karyawan 1.5.6 dan kas/bank kembali ke kondisi sebelum posting.

**Teks konfirmasi:** Batalkan posting pertanggungjawaban uang muka {id}

**Prasyarat**

- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 JOURNAL_LINKED_FIXED_ASSET: jurnalnya adalah jurnal perolehan aset tetap yang masih terdaftar (pesan menyebut nomor FA); batalkan pendaftaran asetnya dulu (fa_cancel_registration)
- 403: tanpa capability doc.cancel

**Tool terkait:** [`payreq_settlement_post`](#payreq_settlement_post)

### payreq_settlement_post

**Ringkasan:** Keuangan memverifikasi akun dan memposting pertanggungjawaban uang muka pada settlementDate (tidak boleh sebelum tanggal bayar uang muka, sebelum tanggal belanja mana pun, atau sesudah hari ini). Beban dibukukan di bulan belanjanya, jadi bisa lebih dari satu jurnal (ditambah satu jurnal koreksi per pemindahan akun Uang Muka Karyawan yang terjadi sesudah tanggal jurnalnya); bulan yang sudah dikunci atau ditutup dibukukan di hari pertama periode terbuka dengan hari asal di narasi. settlementStatus → SETTLED. Bila realisasi ≠ uang muka wajib cashAccountId. Panggil payreq_settlement_preview dengan settlementDate yang sama dulu.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `edit`)
- **Catatan akses:** Keuangan pada tahap PENDING_FINANCE; bukan pengaju.
- **Handler:** `POST /api/payment-requests/:id/settlement/post` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `settlementDate` | body | `date` | ya | Tanggal pertanggungjawaban (YYYY-MM-DD): ≥ tanggal bayar dan semua tanggal belanja, ≤ hari ini. Sisa atau kekurangan uang dibukukan di tanggal ini. |
| `lineAccounts` | body | `array<object>` | tidak | Opsional [{id, expenseAccountId}]. |
| `lineAccounts[].id` | body | `string` | ya |  |
| `lineAccounts[].expenseAccountId` | body | `string` | ya |  |
| `cashAccountId` | body | `string` | tidak | Wajib bila realisasi ≠ uang muka. |
| `reference` | body | `string` | tidak | Referensi. |
| `note` | body | `string` | tidak | Catatan. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_post",
  "args": {
    "id": "<id>",
    "settlementDate": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting pertanggungjawaban uang muka <id> tanggal 31 Jan 2026"
}
```

**Isi hasil:** Pengajuan SETTLED (settlementJournalId = jurnal terakhir; semua jurnal: payreq_get, field journals).

**Efek pembukuan/stok:** Satu jurnal seimbang: DR akun biaya per baris realisasi (R) / CR Uang Muka Karyawan 1.5.6 sebesar min(R, A). R < A: tambah DR Kas/Bank (A−R) / CR 1.5.6 (A−R) (karyawan mengembalikan sisa). R > A: tambah CR Kas/Bank (R−A) (perusahaan membayar kekurangan). R = A: tanpa baris kas.

**Teks konfirmasi:** Posting pertanggungjawaban uang muka {id}[ tanggal {settlementDate}]

**Prasyarat**

- settlementStatus PENDING_FINANCE (sudah disetujui atasan).
- Akun sistem Uang Muka Karyawan terpetakan.

**Error umum**

- 400: pertanggungjawaban belum disetujui atasan
- 400 CASH_ACCOUNT_NOT_MAPPED: akun belum dipetakan sebagai Kas & Bank (peran CASH, dicocokkan per id; nomor 1.1.x saja tidak cukup) di Pengaturan > Akun Sistem (akun kas pengembalian sisa / kekurangan)
- 400: tanggal sebelum tanggal bayar
- 400: tanggal belanja sebuah baris sesudah settlementDate
- 400 FISCAL_YEAR_MISSING: belum ada tahun buku untuk bulan belanja atau settlementDate
- 400 PERIOD_LOCKED: settlementDate belum tiba, atau hari pertama periode terbuka belum tiba (period_lock_get)
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka
- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`payreq_settlement_preview`](#payreq_settlement_preview), [`payreq_settlement_cancel_posting`](#payreq_settlement_cancel_posting)

### payreq_settlement_preview

**Ringkasan:** Pratinjau (tanpa menyimpan) jurnal pertanggungjawaban: membandingkan realisasi R dengan uang muka A (mode EXACT / RETURN sisa / REIMBURSE kurang bayar). `journals` = jurnal yang akan diposting, satu per bulan belanja: originDay (hari asal), day (tanggal posting; null bila belum bisa diposting), moved, crossesOpenYear, baris DR/CR. `lines` = gabungan semuanya. `problems` = penghalang posting; `warnings` = beban yang terlambat atau pindah periode, tidak menghalangi. Sampaikan warnings ke pengguna sebelum memposting.

- **Risk:** `read`, dijalankan langsung (POST murni baca)
- **Roles & izin:** Admin, Accountant (modul `payment_request` / `view`)
- **Catatan akses:** Keuangan pada tahap PENDING_FINANCE.
- **Handler:** `POST /api/payment-requests/:id/settlement/preview` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `settlementDate` | body | `date` | tidak | Tanggal pertanggungjawaban (YYYY-MM-DD) yang akan dipakai saat posting; menentukan pembagian per bulan. Kosong = hari ini. |
| `lineAccounts` | body | `array<object>` | tidak | Opsional [{id, expenseAccountId}] akun biaya per baris realisasi. |
| `lineAccounts[].id` | body | `string` | ya |  |
| `lineAccounts[].expenseAccountId` | body | `string` | ya |  |
| `cashAccountId` | body | `string` | tidak | Akun kas/bank untuk sisa/kurang bayar bila R ≠ A. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_preview",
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
  "data": "<Pratinjau: realized, advance, selisih, mode, journals per bulan belanja, lines gabungan, p>"
}
```

**Isi hasil:** Pratinjau: realized, advance, selisih, mode, journals per bulan belanja, lines gabungan, problems, warnings.

**Tool terkait:** [`payreq_settlement_post`](#payreq_settlement_post)

### payreq_settlement_return

**Ringkasan:** Atasan atau Keuangan mengembalikan pertanggungjawaban ke pengaju untuk diperbaiki (settlementStatus REVISION). Alasan wajib.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Atasan (tahap SUBMITTED) atau Keuangan (tahap PENDING_FINANCE).
- **Handler:** `POST /api/payment-requests/:id/settlement/return` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `reason` | body | `string` | ya | Alasan (wajib untuk audit). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_return",
  "args": {
    "id": "<id>",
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
  "confirm": "Minta revisi pertanggungjawaban uang muka <id>"
}
```

**Isi hasil:** Pengajuan dengan settlementStatus REVISION.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Minta revisi pertanggungjawaban uang muka {id}

**Error umum**

- 403 SERVICE_ACCOUNT_FIXED: akun layanan (token jadwal) tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran; itu harus dilakukan orang. Jangan dipanggil dari jadwal

**Tool terkait:** [`payreq_settlement_save`](#payreq_settlement_save)

### payreq_settlement_save

**Ringkasan:** Pengaju menyimpan draft pertanggungjawaban uang muka/perjalanan dinas yang sudah dibayar: baris realisasi (uraian, nominal, tanggal, kategori, tautan baris rencana), catatan, dan tenggat. Mengganti semua baris realisasi.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya pengaju uang muka, saat settlementStatus OPEN atau REVISION.
- **Handler:** `PUT /api/payment-requests/:id/settlement` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `note` | body | `string` | tidak | Catatan pengaju. |
| `deadline` | body | `string` | tidak | Tenggat pertanggungjawaban (YYYY-MM-DD). |
| `lines` | body | `array<object>` | ya | Baris realisasi: {description*, amount*, expenseDate, category, plannedLineId, expenseAccountId}; maks 100. Tanpa expenseAccountId dipakai akun baris rencana, lalu akun bawaan jenis, yang boleh dipakai; bila tidak ada, baris dibiarkan kosong dan Keuangan mengisinya saat posting. Akun lama yang tersimpan di rencana atau draft dan kini tidak boleh dipakai diganti dengan cara yang sama, bukan ditolak.  expenseDate = tanggal belanja (YYYY-MM-DD), wajib di semua baris saat payreq_settlement_submit dan tidak boleh sesudah tanggal pertanggungjawaban; beban dibukukan di bulan tanggal ini. |
| `lines[].description` | body | `string` | ya |  |
| `lines[].amount` | body | `number` | ya |  |
| `lines[].expenseDate` | body | `string` | tidak |  |
| `lines[].category` | body | enum: `TRANSPORT`, `LODGING`, `PER_DIEM`, `MEALS`, `OTHER` | tidak |  |
| `lines[].plannedLineId` | body | `string` | tidak |  |
| `lines[].expenseAccountId` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_save",
  "args": {
    "id": "<id>",
    "lines": [
      {
        "description": "<description>",
        "amount": 1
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
  "data": "<Pengajuan dengan baris realisasi tersimpan.>"
}
```

**Isi hasil:** Pengajuan dengan baris realisasi tersimpan.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (draft).

**Teks konfirmasi:** Simpan draft pertanggungjawaban uang muka {id}[, {lines} baris]

**Prasyarat**

- Pengajuan berstatus PAID dengan settlementStatus OPEN/REVISION.

**Error umum**

- 400: hanya pengaju
- 400: hanya untuk uang muka yang sudah dibayar
- 400: hanya bisa diubah saat Belum Dipertanggungjawabkan/Perlu Revisi
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka

**Tool terkait:** [`payreq_settlement_submit`](#payreq_settlement_submit), [`payreq_advances_summary`](#payreq_advances_summary)

### payreq_settlement_submit

**Ringkasan:** Pengaju mengajukan pertanggungjawaban: settlementStatus → SUBMITTED (menunggu atasan) atau langsung PENDING_FINANCE bila tidak ada atasan aktif. Butuh minimal satu baris realisasi dengan total > 0. Jenis yang mewajibkan lampiran (requiresAttachment) ditolak sebelum ada lampiran: lampirkan dulu dengan payreq_attachment_add. Semua baris wajib punya tanggal belanja (expenseDate).

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya pengaju.
- **Handler:** `POST /api/payment-requests/:id/settlement/submit` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_settlement_submit",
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
  "data": "<Pengajuan dengan settlementStatus SUBMITTED / PENDING_FINANCE.>"
}
```

**Isi hasil:** Pengajuan dengan settlementStatus SUBMITTED / PENDING_FINANCE.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; hanya masuk antrean persetujuan pertanggungjawaban.

**Teks konfirmasi:** Ajukan pertanggungjawaban uang muka {id} untuk disetujui

**Error umum**

- 400 PR_EXPENSE_DATE_REQUIRED: ada baris tanpa tanggal belanja (expenseDate); lengkapi semua baris lalu ajukan lagi

**Tool terkait:** [`payreq_attachment_add`](#payreq_attachment_add), [`payreq_settlement_approve`](#payreq_settlement_approve), [`payreq_settlement_save`](#payreq_settlement_save)

### payreq_submit

**Ringkasan:** Mengajukan draft/revisi ke persetujuan: status SUBMITTED (menunggu atasan langsung) atau langsung PENDING_FINANCE bila pengaju tidak punya atasan aktif. Memvalidasi minimal satu rincian, total > 0, lampiran bila jenis mewajibkan (REIMBURSEMENT selalu butuh bukti sebelum disetujui), dan data perjalanan dinas. Jenis REIMBURSEMENT, VENDOR_PAYMENT, dan OTHER wajib punya tanggal belanja (expenseDate) di semua baris; rencana uang muka dan perjalanan tidak. Jenis VENDOR_PAYMENT juga wajib punya Supplier penerima dan nomor tagihannya (vendorInvoiceNo). Pengajuan yang membayar Invoice Pembelian (purchaseInvoiceId) tidak memerlukan rincian, tanggal belanja, maupun nomor tagihan; nominalnya diperiksa lagi terhadap sisa Invoice. Respons memuat warnings bila Supplier itu punya Invoice Pembelian terbuka yang mirip (kemungkinan tagihan ganda); sampaikan kepada pengaju.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya pengaju.
- **Handler:** `POST /api/payment-requests/:id/submit` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_submit",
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
  "data": "<Pengajuan dengan status SUBMITTED / PENDING_FINANCE + warnings[].>"
}
```

**Isi hasil:** Pengajuan dengan status SUBMITTED / PENDING_FINANCE + warnings[].

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; hanya masuk antrean persetujuan (notifikasi ke penyetuju).

**Teks konfirmasi:** Ajukan Pengajuan Pembayaran {id} untuk disetujui

**Prasyarat**

- Status DRAFT atau REVISION.
- Lampiran terunggah bila jenis mewajibkan (unggah lewat antarmuka web).

**Error umum**

- 400: tambahkan minimal satu rincian
- 400: jenis wajib lampiran
- 409: status sudah berubah
- 400 PR_EXPENSE_DATE_REQUIRED: ada baris tanpa tanggal belanja (expenseDate); lengkapi semua baris lalu ajukan lagi
- 400 VENDOR_PAYEE_REQUIRED: VENDOR_PAYMENT harus dibayarkan ke Supplier (payeeKind=VENDOR + partyId)
- 400 VENDOR_INVOICE_NO_REQUIRED: nomor tagihan Supplier (vendorInvoiceNo) belum diisi
- 400 PR_INVOICE_NOT_OPEN: Invoice Pembelian tidak ditemukan, sudah lunas, draft, atau dibatalkan
- 400 PR_INVOICE_OVER_OUTSTANDING: nominal melebihi sisa Invoice Pembelian (pesan menyebut sisanya)

**Tool terkait:** [`payreq_update`](#payreq_update), [`payreq_approve`](#payreq_approve)

### payreq_summary

**Ringkasan:** KPI jumlah dan total nominal per status untuk scope + filter yang sama dengan daftar, plus badge tab (antrean persetujuan, siap dibayar).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `view`)
- **Catatan akses:** Semua pengguna login boleh (tanpa gate modul di mount); hanya pengaju yang bisa mengubah/membatalkan, pengaju dan pihak terkait yang bisa melihat. Catatan: modul payment_request dipakai sebagai acuan dokumentasi/batas AIRA, bukan syarat endpoint.
- **Handler:** `GET /api/payment-requests/summary` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `scope` | query | enum: `mine`, `approvals`, `payable`, `advances`, `all` | tidak | Tab; bawaan mine. |
| `status` | query | enum: `DRAFT`, `SUBMITTED`, `PENDING_FINANCE`, `PENDING_DIRECTOR`, `APPROVED`, `PAID`, `REJECTED`, `REVISION`, `CANCELLED` | tidak | Filter status pengajuan. |
| `settlementStatus` | query | enum: `OPEN`, `SUBMITTED`, `PENDING_FINANCE`, `REVISION`, `SETTLED` | tidak | Filter status pertanggungjawaban uang muka. |
| `typeId` | query | `string` | tidak | ID jenis pengajuan. |
| `startDate` | query | `date` | tidak | Tanggal pengajuan dibuat mulai (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal pengajuan dibuat sampai (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor, keperluan, penerima, atau nama pengaju. |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_summary",
  "args": {
    "scope": "mine",
    "status": "DRAFT"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Ringkasan per status + badges.>"
}
```

**Isi hasil:** Ringkasan per status + badges.

**Tool terkait:** [`payreq_list`](#payreq_list)

### payreq_update

**Ringkasan:** Mengubah isi pengajuan (header + seluruh rincian diganti) saat masih DRAFT atau Perlu Revisi. Body sama dengan pembuatan. Membayar Invoice Pembelian yang sudah dicatat: isi purchaseInvoiceId (dari pi_list) dan invoiceAmount, lines [] kosong; jenisnya harus VENDOR_PAYMENT dan partyId = Supplier Invoice itu. Untuk kembali ke rincian biaya, kirim purchaseInvoiceId null.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `payment_request` / `edit`)
- **Catatan akses:** Hanya pengaju, dan hanya saat status DRAFT atau REVISION.
- **Handler:** `PUT /api/payment-requests/:id` (src/routes/paymentRequests.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `typeId` | body | `string` | ya | ID jenis pengajuan pembayaran. |
| `costCenterId` | body | `string` | tidak |  |
| `department` | body | `string` | tidak |  |
| `payeeKind` | body | enum: `EMPLOYEE`, `VENDOR` | ya | Jenis penerima: karyawan atau Supplier. |
| `partyId` | body | `string` | tidak | ID Customer/Supplier (Party). |
| `payeeName` | body | `string` | ya | Nama penerima pembayaran. |
| `vendorInvoiceNo` | body | `string` | tidak | Nomor tagihan/invoice yang tertulis di tagihan Supplier (payeeKind=VENDOR; diabaikan untuk karyawan, uang muka, dan perjalanan). Wajib saat submit jenis VENDOR_PAYMENT tanpa purchaseInvoiceId. |
| `purchaseInvoiceId` | body | `string` | tidak | ID Invoice Pembelian terbuka yang dibayar pengajuan ini (pi_list). Beban sudah dibukukan di Invoice, jadi lines harus [] dan vendorInvoiceNo diabaikan. |
| `invoiceAmount` | body | `number` | tidak | Nominal yang dibayar, maksimal sisa Invoice (outstanding). Wajib bila purchaseInvoiceId diisi, selain itu diabaikan. |
| `bankName` | body | `string` | tidak |  |
| `bankAccountNo` | body | `string` | tidak |  |
| `bankAccountHolder` | body | `string` | tidak |  |
| `purpose` | body | `string` | ya | Tujuan/keperluan pembayaran. |
| `neededBy` | body | `string` | tidak |  |
| `travelDestination` | body | `string` | tidak | Hanya dipakai untuk jenis TRAVEL (diabaikan untuk jenis lain). |
| `travelStartDate` | body | `date` | tidak |  |
| `travelEndDate` | body | `date` | tidak |  |
| `travelParticipants` | body | `string` | tidak |  |
| `lines` | body | `array<object>` | ya | Rincian biaya: array {description*, amount*, expenseAccountId, costCenterId, expenseDate, category (TRANSPORT\|LODGING\|PER_DIEM\|MEALS\|OTHER hanya jenis TRAVEL), quantity, unitAmount}. Maks 100 baris. Tanpa expenseAccountId dipakai akun bawaan jenis; bila akun itu tidak boleh dipakai, baris dibiarkan kosong dan Keuangan mengisinya. Akun lama yang tersimpan di pengajuan dan kini tidak boleh dipakai diganti dengan cara yang sama, bukan ditolak.  expenseDate = tanggal belanja (YYYY-MM-DD): boleh kosong di draft, tetapi wajib di semua baris saat payreq_submit untuk jenis REIMBURSEMENT, VENDOR_PAYMENT, dan OTHER. |
| `lines[].description` | body | `string` | ya |  |
| `lines[].amount` | body | `number` | ya |  |
| `lines[].expenseAccountId` | body | `string` | tidak |  |
| `lines[].costCenterId` | body | `string` | tidak |  |
| `lines[].expenseDate` | body | `string` | tidak |  |
| `lines[].category` | body | enum: `TRANSPORT`, `LODGING`, `PER_DIEM`, `MEALS`, `OTHER` | tidak | Perjalanan dinas: kategori + tarif × jumlah (amount = quantity × unitAmount). |
| `lines[].quantity` | body | `number` | tidak |  |
| `lines[].unitAmount` | body | `number` | tidak |  |
| `currency` | body | enum: `IDR` | tidak | Hanya 'IDR': pengajuan hanya rupiah, semua nominal dalam Rupiah. Pengajuan valas belum didukung (ditolak 400). |

**Contoh pemanggilan**

```json
{
  "tool": "payreq_update",
  "args": {
    "id": "<id>",
    "typeId": "<id>",
    "payeeKind": "EMPLOYEE",
    "payeeName": "<payeeName>",
    "purpose": "<purpose>",
    "lines": [
      {
        "description": "<description>",
        "amount": 1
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
  "data": "<Pengajuan setelah diubah.>"
}
```

**Isi hasil:** Pengajuan setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Ubah Pengajuan Pembayaran {id}

**Error umum**

- 400: hanya pengaju
- 400: hanya bisa diubah saat Draft/Perlu Revisi
- 400: Pengajuan hanya rupiah (currency selain IDR)
- 400 VENDOR_INVOICE_NO_USED: nomor tagihan Supplier ini sudah dipakai pengajuan lain yang masih aktif (pesan menyebut nomornya); periksa pengajuan itu, jangan mengubah nomor tagihan supaya lolos
- 400 PR_INVOICE_REQUEST_INVALID: purchaseInvoiceId hanya untuk jenis VENDOR_PAYMENT, Supplier Invoice yang sama, invoiceAmount > 0, dan lines kosong
- 400 PR_INVOICE_NOT_OPEN: Invoice Pembelian tidak ditemukan, sudah lunas, draft, atau dibatalkan
- 400 PR_INVOICE_OVER_OUTSTANDING: nominal melebihi sisa Invoice Pembelian (pesan menyebut sisanya)
- 403 PR_INVOICE_FORBIDDEN: purchaseInvoiceId butuh izin melihat Invoice Pembelian (purchase_invoice view)
- 400 ACCOUNT_CONTROL: akun biaya adalah akun kontrol (Piutang/Hutang Usaha, Persediaan, Hutang Belum Tagih, Uang Muka Customer/Supplier), akun PPN, atau akun akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan; Pengajuan Pembayaran tidak pernah boleh memakai akun itu, juga untuk Admin (akun aset tetap 1.6.x boleh). Pilih akun beban; bayar Supplier lewat pay_record, uang muka lewat modul Uang Muka

**Tool terkait:** [`payreq_create`](#payreq_create), [`payreq_submit`](#payreq_submit)

### payreqtype_create

**Ringkasan:** Membuat jenis pengajuan baru. kind menentukan akun debit saat dibayar (CASH_ADVANCE/TRAVEL → Uang Muka Karyawan 1.5.6, lainnya → akun biaya); jenis CASH_ADVANCE/TRAVEL selalu wajib dipertanggungjawabkan (requiresSettlement boleh dikosongkan, false ditolak).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `POST /api/payment-request-types` (src/routes/paymentRequestTypes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `code` | body | `string` | ya | Kode unik huruf besar/angka/_/- (2-20). |
| `name` | body | `string` | ya | Nama. |
| `kind` | body | enum: `REIMBURSEMENT`, `VENDOR_PAYMENT`, `CASH_ADVANCE`, `TRAVEL`, `OTHER` | ya | REIMBURSEMENT \| VENDOR_PAYMENT \| CASH_ADVANCE \| TRAVEL \| OTHER. |
| `description` | body | `string` | tidak | Keterangan. |
| `defaultExpenseAccountId` | body | `string` | tidak | Akun biaya bawaan (akun detail aktif, bukan akun kontrol, pajak, atau register selain aset tetap). |
| `requiresAttachment` | body | `boolean` | tidak | Wajib lampiran saat submit. |
| `requiresSettlement` | body | `boolean` | tidak | Wajib pertanggungjawaban setelah dibayar. CASH_ADVANCE/TRAVEL: selalu true, kosongkan saja; false ditolak. |
| `isActive` | body | `boolean` | tidak | Status aktif. |
| `sortOrder` | body | `number` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "payreqtype_create",
  "args": {
    "code": "<code>",
    "name": "<name>",
    "kind": "REIMBURSEMENT"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat jenis pengajuan baru <code> (reimbursement)"
}
```

**Isi hasil:** Jenis yang dibuat.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; master jenis pengajuan.

**Teks konfirmasi:** Buat jenis pengajuan baru[ {code}][ ({kind})]

**Error umum**

- 400: Kode jenis pengajuan sudah dipakai
- 400: akun biaya bawaan harus akun detail aktif
- 400 ACCOUNT_CONTROL: akun biaya bawaan adalah akun kontrol, akun PPN, akumulasi penyusutan (1.7.x), uang jaminan proyek (1.8), uang muka karyawan (1.5.6), atau hutang reimburse karyawan (akun aset tetap 1.6.x boleh)
- 400 ADVANCE_TYPE_NEEDS_SETTLEMENT: requiresSettlement false pada jenis CASH_ADVANCE/TRAVEL

**Tool terkait:** [`payreqtype_list`](#payreqtype_list)

### payreqtype_delete

**Ringkasan:** Menghapus jenis pengajuan yang belum pernah dipakai; jenis yang sudah dipakai harus dinonaktifkan (lewat payreqtype_update isActive=false).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `DELETE /api/payment-request-types/:id` (src/routes/paymentRequestTypes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |

**Contoh pemanggilan**

```json
{
  "tool": "payreqtype_delete",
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
  "confirm": "Hapus jenis pengajuan <id>"
}
```

**Isi hasil:** { ok: true }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Hapus jenis pengajuan {id}

**Error umum**

- 400: Jenis ini sudah dipakai N pengajuan

**Tool terkait:** [`payreqtype_update`](#payreqtype_update)

### payreqtype_list

**Ringkasan:** Daftar jenis pengajuan (kode, nama, kind REIMBURSEMENT/VENDOR_PAYMENT/CASH_ADVANCE/TRAVEL/OTHER, akun biaya bawaan, wajib lampiran, wajib pertanggungjawaban, aktif). all=1 menyertakan jenis nonaktif.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `settings` / `view`)
- **Catatan akses:** Terbuka untuk semua pengguna AIRA tanpa izin modul di atas, seperti rutenya untuk semua pengguna login. Jumlah pengajuan per jenis (_count) hanya bagi pemegang izin lihat Pengaturan. Mengubahnya butuh izin ubah Pengaturan.
- **Handler:** `GET /api/payment-request-types` (src/routes/paymentRequestTypes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `all` | query | `boolean` | tidak | 1/true = termasuk jenis nonaktif. |

**Contoh pemanggilan**

```json
{
  "tool": "payreqtype_list",
  "args": {
    "all": true
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array jenis; dengan izin lihat Pengaturan juga jumlah pengajuan terkait (_count).>"
}
```

**Isi hasil:** Array jenis; dengan izin lihat Pengaturan juga jumlah pengajuan terkait (_count).

**Tool terkait:** [`payreq_create`](#payreq_create), [`payreqtype_create`](#payreqtype_create)

### payreqtype_update

**Ringkasan:** Mengubah jenis pengajuan. code, name, dan kind selalu dikirim; field lain yang tidak dikirim tidak berubah, dan argumen kosongkan mengosongkan keterangan atau akun biaya bawaan. Pengajuan yang sudah ada tidak berubah jurnalnya; jenis nonaktif tidak bisa dipakai pengajuan baru.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `settings` / `edit`)
- **Handler:** `PUT /api/payment-request-types/:id` (src/routes/paymentRequestTypes.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID dokumen/rekaman (UUID). |
| `code` | body | `string` | ya | Kode. |
| `name` | body | `string` | ya | Nama. |
| `kind` | body | enum: `REIMBURSEMENT`, `VENDOR_PAYMENT`, `CASH_ADVANCE`, `TRAVEL`, `OTHER` | ya | Jenis rekaman (nilai valid mengikuti skema/endpoint). |
| `description` | body | `string` | tidak | Keterangan. |
| `defaultExpenseAccountId` | body | `string` | tidak | Akun biaya bawaan (akun detail aktif, bukan akun kontrol, pajak, atau register selain aset tetap). |
| `requiresAttachment` | body | `boolean` | tidak | Wajib lampiran saat submit. |
| `requiresSettlement` | body | `boolean` | tidak | Wajib pertanggungjawaban setelah dibayar. CASH_ADVANCE/TRAVEL: selalu true; false ditolak. |
| `isActive` | body | `boolean` | tidak | Status aktif. |
| `sortOrder` | body | `number` | tidak | Urutan tampil (0-9999). |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["description"]`): `description`, `defaultExpenseAccountId`

**Contoh pemanggilan**

```json
{
  "tool": "payreqtype_update",
  "args": {
    "id": "<id>",
    "code": "<code>",
    "name": "<name>",
    "kind": "REIMBURSEMENT"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah jenis pengajuan <id>"
}
```

**Isi hasil:** Jenis setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Ubah jenis pengajuan {id}

**Error umum**

- 400: kode sudah dipakai
- 400 ACCOUNT_CONTROL: akun biaya bawaan adalah akun kontrol, akun PPN, akumulasi penyusutan (1.7.x), uang jaminan proyek (1.8), uang muka karyawan (1.5.6), atau hutang reimburse karyawan (akun aset tetap 1.6.x boleh); tidak diperiksa saat jenis dinonaktifkan (isActive=false)
- 400 ADVANCE_TYPE_NEEDS_SETTLEMENT: requiresSettlement false pada jenis CASH_ADVANCE/TRAVEL

**Tool terkait:** [`payreqtype_list`](#payreqtype_list)

