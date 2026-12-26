# Buku kas dari foto nota

Pengguna mengirim foto nota atau halaman buku kas untuk dicatat. Barisnya disimpan sebagai draft, ditinjau orang, lalu diposting menjadi jurnal.

**Urutan**

1. `kas_daftar_akun` memberi akun lawan, akun kas (`cashAccounts`) untuk `cashAccountId`, dan pola yang sudah dipelajari.
2. Baca fotonya. Baris kasbon (`uang_muka`, `terima_kasbon`) wajib `employeeId` dari `kas_daftar_karyawan`.
3. `kas_buat_draft_dari_baris`, satu panggilan untuk satu halaman, paling banyak 300 baris. Isi `confidence` dengan jujur; akun yang ragu dikosongkan.
4. Lampirkan fotonya ke barisnya: `att_upload_link` dengan `referenceType` cash_book_draft_row dan `referenceId` = `rows[].id`. Foto dari panel chat: `att_upload`. Berkasnya ikut ke jurnal saat diposting.
5. `kas_draft_get`: sampaikan baris yang perlu ditinjau, dugaan duplikat, dan selisih saldonya. Perbaiki dengan `kas_draft_ubah_baris`, tambah dengan `kas_draft_tambah_baris`; judul, tanggal, atau saldo halaman dengan `kas_draft_ubah_header`.
6. `kas_draft_posting` sesudah pengguna meninjau. Satu jurnal per baris.

**Persetujuan**

- Level Standar: `kas_draft_posting`, satu persetujuan untuk seluruh draft. `kas_draft_konfirmasi_duplikat` juga menunggu satu persetujuan per baris; ajukan postingnya sesudah itu disetujui.
- Level Langsung: tidak ada, jadi jangan memposting sebelum pengguna meninjau draftnya.
- Draft yang diubah selagi permintaannya menunggu membuat persetujuannya ditolak (`REQUEST_CONTENT_CHANGED`): ajukan lagi.

**Cara lanjut**

- `kas_draft_list` memuat draft yang belum selesai. `CASH_BOOK_LEDGER_DUPLICATE`: transaksinya mungkin sudah tercatat; tanyakan, lalu lewati barisnya (`skip`) atau tegaskan dengan `kas_draft_konfirmasi_duplikat`.
- `partial` true memposting baris yang benar dan membiarkan sisanya di draft.

**Membatalkan**

Belum diposting: `kas_draft_buang`; fotonya tetap tersimpan di draft itu. Sudah diposting: `je_cancel` atas jurnal barisnya (butuh `doc.cancel`).
