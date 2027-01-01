Toolset Pengajuan Pembayaran memungkinkan AIRA membantu seluruh siklus permintaan pembayaran internal: karyawan mengajukan reimburse, pembayaran Supplier, uang muka, atau perjalanan dinas; atasan, Keuangan, dan direktur menyetujui; Keuangan membayar dari kas/bank; lalu uang muka dipertanggungjawabkan. Toolset ini juga memuat antrean Tagihan EAM (pajak kendaraan, servis, sparepart MR) yang diposting ke akuntansi oleh Keuangan, serta master Jenis Pengajuan. Tool yang membuat draft atau mengajukan bersifat draft-capable; tool keputusan, pembayaran, dan pembatalan bersifat critical karena menggerakkan uang dan jurnal.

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
