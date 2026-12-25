# Stok opname dan pindah gudang

Mencocokkan stok satu gudang dengan hitungan fisik, atau memindahkan barang antar gudang.

**Urutan**

1. `wh_list` memberi `warehouseId`. Satu opname untuk satu gudang.
2. `opn_system_stock` dengan tanggal hitungnya memberi `itemId` dan `systemStock`. Minta hasil hitung fisik dari pengguna.
3. Tunjukkan baris yang berbeda dan minta pengguna memastikan. `opn_create` hanya dengan baris yang berbeda: `actualStock` = hitungan fisik, `expectedSystemStock` = `systemStock` dari langkah 2. Stok dan jurnalnya langsung disesuaikan.
4. `opn_get` memuat selisih dan nilainya.
5. Pindah gudang: `stf_create` dari `fromWarehouseId` ke `toWarehouseId`. Tidak ada jurnal, karena nilainya tidak berubah.

**Persetujuan**

- Level Standar: `opn_create` dan `stf_create`, masing-masing satu persetujuan.
- Level Langsung: tidak ada.

**Cara lanjut**

- `OPNAME_STOCK_CHANGED`: stok berubah sejak dibaca, juga bila itu terjadi selagi permintaannya menunggu. Pesannya menyebut barangnya. Ulangi dari langkah 2, pastikan barang itu dihitung ulang, lalu kirim dengan `menggantikan` bila permintaan lama masih menunggu.
- Jangan mengubah `expectedSystemStock` hanya supaya lolos.

**Membatalkan**

`opn_cancel` atau `stf_cancel` (butuh `doc.cancel`). Hitungan salah: batalkan, lalu buat opname baru.
