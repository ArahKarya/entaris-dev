# Mencatat produksi

Bahan dipakai dan hasil produksi masuk gudang. Catatannya selalu dibuat sebagai draft dulu, lalu diposting.

**Urutan**

1. `wh_list` memberi `warehouseId`; bahan dan hasil memakai gudang yang sama. `inv_items_list` dengan gudang itu memberi `itemId` dan stoknya.
2. `prod_cost_list` memberi `standardId` untuk biaya konversi. Biaya mesin dan waktu untuk OEE: `mach_list` memberi `machineId`.
3. `prod_draft_create`: `inputs`, `outputs`, dan `costs`. Produk samping (`isByProduct`) wajib `unitPrice`, yaitu nilai jual bersihnya; tanyakan. HPP hasil utama dihitung server: kosongkan `unitPrice`-nya. Bahan milik Customer: tanyakan Customer yang mana dan isi `consignmentOwnerId`; semua `unitPrice` kosong. Sampaikan `warnings` dari jawabannya.
4. `prod_draft_get` untuk memeriksa ringkasannya bersama pengguna; perbaiki dengan `prod_draft_update`.
5. `prod_draft_post`. Stok dan jurnal baru berubah di sini.
6. `prod_run_get` memuat hasil, HPP, dan jurnalnya.

**Persetujuan**

- `prod_draft_post` dan `prod_run_update`: masing-masing satu persetujuan dokumen untuk peran tanpa `approval.bypass`, di level Standar dan Langsung. Peran dengan bypass: satu persetujuan di level Standar, tidak ada di level Langsung.
- Hasil utama yang dinilai di bawah HPP hitungan: satu persetujuan dokumen, juga untuk peran dengan bypass, kecuali ia sendiri penyetujunya.
- Draft berjalan tanpa persetujuan.

**Cara lanjut**

- `prod_draft_list` memuat draft yang belum diposting. Posting gagal: draft tetap ada dan `lastError` menyebut sebabnya; perbaiki, lalu posting lagi.
- Mengubah produksi yang sudah diposting: `prod_run_update` dengan daftar baris lengkap, bukan selisihnya.

**Membatalkan**

Draft: `prod_draft_delete`. Sudah diposting: `prod_run_cancel` (butuh `doc.cancel`); ditolak bila hasilnya sudah terpakai dan stoknya tidak cukup untuk dibalik.
