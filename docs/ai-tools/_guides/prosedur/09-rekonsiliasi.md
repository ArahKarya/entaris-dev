# Rekonsiliasi bank

Mencocokkan rekening koran dengan catatan kas atau bank di Entaris sampai selisihnya nol. Rekonsiliasi tidak membuat jurnal.

**Urutan**

1. `coa_flat` (`rule` payment_account) memberi `accountId`. `recon_list` menunjukkan sesi yang masih Draft; lanjutkan sesi itu, jangan membuat yang kedua.
2. `recon_create` dengan `statementDate` dan `statementBalance` dari rekening korannya.
3. `recon_add_items`: satu baris per mutasi, masuk positif dan keluar negatif.
4. `recon_get` memberi baris koran (`items`) dan entri buku yang belum cocok (`unmatchedLedgerEntries`). Bila `unmatchedNextCursor` terisi, panggil lagi dengan `cursor` itu.
5. `recon_match` untuk tiap pasangan yang nominalnya sama persis: `itemId` dari baris koran, `ledgerEntryId` dari entri bukunya. `recon_suggest` memberi calonnya; yang `keyakinan`-nya rendah diperiksa atau ditanyakan dulu. Salah pasang: `recon_unmatch`. Baris koran yang salah ketik: `recon_item_update` atau `recon_item_delete`.
6. Mutasi yang belum ada di Entaris dicatat dulu, sesudah ditanyakan: pembayaran dengan `pay_record`, biaya atau bunga bank dengan `je_create`. Lalu ulangi langkah 4.
7. `difference` di `recon_get` sudah 0,00: `recon_complete`.

**Persetujuan**

- Level Standar: `recon_complete`, dan `pay_record` atau `je_create` dari langkah 6, masing-masing satu persetujuan. Mengisi dan mencocokkan berjalan langsung.
- Level Langsung: tidak ada. `recon_complete` tidak bisa dibuka lagi, jadi tanyakan dulu.

**Cara lanjut**

- Sesi Draft bisa dilanjutkan kapan saja; saldo bukunya dihitung ulang tiap dibuka.
- Selisih yang tidak ketemu: laporkan angkanya dan baris yang tersisa. Jangan membuat jurnal hanya untuk menutup selisih.
- Rekonsiliasi pertama sebuah rekening: tambahkan satu baris saldo awal bank, tanpa dicocokkan.

**Membatalkan**

Selama Draft: `recon_unmatch` atau `recon_delete`. Sesudah selesai tidak ada pembatalannya.
