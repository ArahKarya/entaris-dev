# Stok opname dan pindah gudang

Mencocokkan stok satu gudang dengan hitungan fisik, atau memindahkan barang antar gudang.

**Urutan**

1. `wh_list` memberi `warehouseId`. Satu opname untuk satu gudang dan satu pemilik: barang titipan dihitung terpisah per Customer (`ownerPartyId`).
2. `opn_system_stock` dengan tanggal hitungnya memberi `itemId` dan `systemStock`. Minta hasil hitung fisik dari pengguna.
3. Tunjukkan baris yang berbeda dan minta pengguna memastikan. `opn_create` hanya dengan baris yang berbeda: `actualStock` = hitungan fisik, `expectedSystemStock` = `systemStock` dari langkah 2. `opn_shrinkage` memberi batas susut wajar; baris yang melewatinya wajib `reason`: tanyakan sebabnya. Stok dan jurnalnya langsung disesuaikan.
4. `opn_get` memuat selisih dan nilainya.
5. Pindah gudang: `stf_create` dari `fromWarehouseId` ke `toWarehouseId`. Tidak ada jurnal, karena nilainya tidak berubah.

**Persetujuan**

- Level Standar: `opn_create`, `opn_draft_post`, dan `stf_create`, masing-masing satu persetujuan. Mengisi draft berjalan langsung.
- Level Langsung: hanya opname dari peran tanpa `approval.bypass` (satu persetujuan dokumen); selain itu tidak ada.

**Cara lanjut**

- `OPNAME_STOCK_CHANGED`: stok berubah sejak dibaca, juga bila itu terjadi selagi permintaannya menunggu. Pesannya menyebut barangnya. Ulangi dari langkah 2, pastikan barang itu dihitung ulang, lalu kirim dengan `menggantikan` bila permintaan lama masih menunggu.
- Hitungan yang belum selesai disimpan sebagai draft: `opn_draft_list` dulu (gudang itu mungkin sudah punya), lalu `opn_draft_create` atau `opn_draft_update`. Sesudah semuanya dihitung, baca `opn_draft_get` dan posting `versi` itu dengan `opn_draft_post`, bukan `opn_create`. Baris yang stoknya bergerak ditanyakan dulu: `opn_draft_recheck` bila hitungannya masih benar, `opn_draft_update` bila dihitung ulang.
- Jangan mengubah `expectedSystemStock` hanya supaya lolos.

**Membatalkan**

`opn_cancel` atau `stf_cancel` (butuh `doc.cancel`). Draft yang tidak dipakai: `opn_draft_discard`. Hitungan salah: batalkan, lalu buat opname baru.
