# Kasbon: uang muka karyawan sampai dipertanggungjawabkan

Karyawan menerima uang dulu, membelanjakannya, lalu mempertanggungjawabkannya. Kasbon yang tertulis di buku kas mengikuti langkah 7.

**Urutan**

1. `payreqtype_list` memberi `typeId` berjenis CASH_ADVANCE atau TRAVEL. `payreq_create` lalu `payreq_submit` dijalankan karyawan itu sendiri: pengajunya selalu pengguna yang memanggil.
2. Pemutus: `payreq_list` (`scope` approvals) memberi antreannya. Buka tiap pengajuan dengan `payreq_get`, tunjukkan pengaju, nilai, rincian, dan `warnings`. `payreq_approve` hanya untuk yang disebut pengguna sesudah melihatnya, tiap tahap. Keuangan mencatat uang yang sudah diserahkan dengan `payreq_pay`.
3. Sesudah belanja, karyawannya mengisi `payreq_settlement_save`: satu baris per nota, dengan `expenseDate`.
4. Lampirkan notanya: `att_upload_link` dengan `referenceType` payment_request_settlement, atau `payreq_attachment_add` dengan `scope` settlement. Lalu `payreq_settlement_submit`.
5. Atasan: tunjukkan realisasinya dari `payreq_get` (nota, nilai, dan bedanya dari uang muka). `payreq_settlement_approve` hanya untuk yang disebut pengguna sesudah melihatnya.
6. Keuangan: `payreq_settlement_preview` memberi sisa atau kekurangan uangnya; bila realisasinya berbeda dari uang muka, `cashAccountId` wajib. Lalu `payreq_settlement_post` dengan `settlementDate` yang sama.
7. Kasbon di buku kas: baris `uang_muka` saat diberikan dan `terima_kasbon` saat kembali, dengan `employeeId` dari `kas_daftar_karyawan` (prosedur buku-kas). Uang muka dari pengajuan tidak pernah dikembalikan lewat buku kas.

**Persetujuan**

- Semua level: tahap pengajuannya sendiri (atasan, Keuangan, dan direktur bila mencapai batas); tidak seorang pun bisa memutus atau membayar pengajuannya sendiri.
- Level Standar: selain itu, `payreq_approve`, `payreq_pay`, `payreq_settlement_approve`, dan `payreq_settlement_post` yang dipanggil agen menunggu satu persetujuan di Entaris.
- Level Langsung: panggilan yang menjadi hak perannya langsung berlaku, jadi tanyakan dulu.

**Cara lanjut**

- `payreq_advances_ledger` (`asOf`) menunjukkan siapa memegang uang muka berapa, dari pengajuan dan buku kas. `payreq_list` dengan `scope` advances memuat yang belum dipertanggungjawabkan.
- Dikembalikan untuk diperbaiki: ulangi dari langkah 3.

**Membatalkan**

Sebelum dibayar: `payreq_cancel`. Sudah dibayar dan belum dipertanggungjawabkan: `payreq_cancel_payment`. Pertanggungjawaban yang sudah diposting: `payreq_settlement_cancel_posting` dulu. Kasbon buku kas: `je_cancel` atas jurnal barisnya.
