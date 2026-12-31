# Retur barang dan koreksi harga

Barang dikembalikan sesudah diterima atau ditagih, atau Supplier mengoreksi harga Invoice yang sudah tercatat.

**Urutan**

1. Retur dari Customer: `sret_invoices` (cari nomor Invoice atau nama Customer) memberi `salesInvoiceId`. `sret_eligible` memberi `salesInvoiceItemId` dan sisa yang bisa diretur (`remaining`). `sret_preview` memberi nilainya; tunjukkan kepada pengguna, lalu `sret_create` dengan isi yang sama. Barangnya belum ditagih: `sret_invoices` dengan `source` delivery memberi `deliveryOrderId`, `sret_eligible_delivery` memberi `deliveryOrderItemId` dan sisanya, lalu `sret_create` dengan `deliveryOrderId`; tidak ada piutang yang berubah.
2. Retur ke Supplier: `pret_sources` dengan `kind` `invoice` (sudah ditagih) atau `receipt` (STT belum ditagih) memberi `sourceId` untuk `pret_eligible`. Dari sana `purchaseInvoiceItemId` atau `goodsReceiptItemId`, lalu `pret_create`.
3. Kelebihan nilai menjadi kredit: `cdep_list` (Customer) atau `vdep_list` (Supplier) memberi `depositPaymentId`, dipakai di Invoice lain dengan `cdep_apply` atau `vdep_apply`.
4. Koreksi harga Invoice Pembelian: `pi_get` memberi `itemId` (`items[].id`). `pi_revise_preview` memberi `totalDelta` dan `toCredit`; tunjukkan, lalu `pi_revise_price` dengan keduanya di `previewTotalDelta` dan `previewToCredit`.

**Persetujuan**

- `sret_create`, `pret_create`, dan `pi_revise_price`: satu persetujuan dokumen untuk peran tanpa `approval.bypass`, di level Standar dan Langsung. Peran dengan bypass: satu persetujuan di level Standar, tidak ada di level Langsung.
- `cdep_apply` dan `vdep_apply`: satu persetujuan di level Standar, tidak ada di level Langsung.

**Cara lanjut**

- `sret_get` atau `pret_get` memuat hasilnya. Ditolak `REVISION_PREVIEW_CHANGED` saat disetujui: Invoice-nya berubah sejak diajukan; ulangi dari `pi_revise_preview`.
- Qty Invoice tidak bisa direvisi: pakai retur, atau batalkan Invoice lalu buat ulang.

**Membatalkan**

`sret_cancel` atau `pret_cancel` (butuh `doc.cancel`); ditolak bila kreditnya sudah dipakai, jadi batalkan pemakaiannya dulu dengan `cdep_apply_cancel` atau `vdep_apply_cancel`. Revisi harga tidak punya pembatalan sendiri: revisi lagi ke harga yang benar.
