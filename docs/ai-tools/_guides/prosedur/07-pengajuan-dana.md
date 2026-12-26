# Pengajuan Pembayaran: reimburse dan tagihan Supplier

Karyawan meminta penggantian belanja, atau meminta perusahaan membayar tagihan. Untuk uang muka karyawan pakai prosedur kasbon.

**Urutan**

1. `payreqtype_list` memberi `typeId`. Tagihan yang sudah dicatat sebagai Invoice Pembelian: `pi_list` memberi `purchaseInvoiceId`, dengan `invoiceAmount` dan `lines` kosong. Tagihan lain: `partyId` dan `vendorInvoiceNo`.
2. `payreq_create`. Nomor rekening (`bankAccountNo`) hanya dari pengguna atau dari tagihannya; bacakan lagi sebelum diajukan. Tiap baris belanja butuh `expenseDate`.
3. Lampirkan notanya: `payreq_attachment_add` (dari panel chat, atau sampai ±180 KB) atau `att_upload_link` dengan `referenceType` payment_request.
4. `payreq_submit`. Sampaikan `warnings`, terutama dugaan tagihan ganda.
5. Pemutus melihat antreannya dengan `payreq_list` (`scope` approvals). Buka tiap pengajuan dengan `payreq_get` dan tunjukkan pengaju, nilai, rincian, `warnings`, dan `duplicateBills` (hanya terisi untuk Keuangan). `payreq_approve` hanya untuk pengajuan yang disebut pengguna sesudah melihatnya. Di tahap Keuangan akun biaya tiap baris diisi lewat `lineAccounts` atau `payreq_set_accounts`.
6. Uangnya sudah ditransfer orang: Keuangan mencatatnya dengan `payreq_pay`.

**Persetujuan**

- Semua level: atasan, lalu Keuangan, lalu direktur bila nilainya mencapai batas aturannya. Itu tahap pengajuannya sendiri (`payreq_approve`); tidak seorang pun bisa memutus atau membayar pengajuannya sendiri.
- Level Standar: selain itu, `payreq_approve`, `payreq_pay`, dan `payreq_set_accounts` yang dipanggil agen menunggu satu persetujuan di Entaris.
- Level Langsung: panggilan yang menjadi hak perannya langsung berlaku. Persetujuan terakhir sebuah reimburse membukukan bebannya, jadi tanyakan dulu.

**Cara lanjut**

- Yang dibayar lewat `payreq_pay` sudah tercatat, juga untuk Invoice Pembelian: jangan dicatat lagi dengan `pay_record`.
- `payreq_get` memuat status, riwayat, dan `duplicateBills`. Status REVISION: baca alasannya, `payreq_update`, lalu `payreq_submit` lagi.
- `VENDOR_BILL_DUPLICATE`: tunjukkan `duplicateBills` dan tanyakan apakah tagihannya sama. Jangan mengisi `duplicateReason` sendiri.

**Membatalkan**

Sebelum dibayar: `payreq_cancel` oleh pengajunya (reimburse yang bebannya sudah dibukukan saat disetujui: butuh `doc.cancel` dan alasan). Sudah dibayar: `payreq_cancel_payment` oleh Keuangan, dengan alasan. Pemutus: `payreq_return` untuk diperbaiki, `payreq_reject` untuk menolak.
