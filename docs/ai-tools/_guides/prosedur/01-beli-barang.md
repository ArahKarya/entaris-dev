# Beli barang: PO sampai dibayar

Barang persediaan dibeli dari Supplier, diterima di gudang, ditagih, lalu dibayar. Tanpa PO: mulai dari langkah 3 dan kosongkan `purchaseOrderId`.

**Urutan**

1. `party_search` (`type` Supplier) memberi `partyId`; belum ada: `party_similar`, lalu `party_create`. `inv_items_list` memberi `inventoryItemId`, `wh_list` memberi `warehouseId`.
2. `po_create`. ID PO dari jawabannya dipakai sebagai `purchaseOrderId`. Bila `approvalRequestId` terisi, PO menunggu persetujuan; lanjut sesudah `po_get` berstatus `Submitted`.
3. Barang datang: `po_get` memberi `purchaseOrderItemId` (`items[].id`). `gr_create` dengan jumlah yang benar-benar diterima.
4. Invoice Supplier datang: `gr_get` memberi `goodsReceiptItemId` (`items[].id`). Tanyakan `billingMode`: `partial` bila barang ini masih akan ditagih lagi, `final` bila ini tagihan terakhirnya. `pi_match_preview` menunjukkan selisih dengan PO dan STT, lalu `pi_create`. Baris ber-PPN di perusahaan PKP: tanyakan `vatTreatment` per baris (dikreditkan, tidak dikreditkan, atau dipakai bersama); pilihan PO di `poTerms` hanya saran.
5. Uangnya sudah ditransfer orang: `party_open_invoices` (`side` purchase) memberi `invoiceId` dan sisanya, `coa_flat` (`rule` payment_account) memberi `accountId`. `pay_record` dengan `paymentType` Pay dan `allocations`.
6. Foto Invoice atau bukti transfer: `att_upload_link` ke `purchase_invoice` atau `payment`.

**Persetujuan**

- Level Standar: `gr_create`, `pi_create`, dan `pay_record`, masing-masing satu persetujuan.
- Level Langsung: hanya `pi_create` untuk peran tanpa `approval.bypass` (satu persetujuan dokumen); selain itu tidak ada.
- Semua level dan peran: PO yang nilainya mencapai batas aturan persetujuan PO.

**Cara lanjut**

- Belum tahu sampai mana: `po_get` memuat STT-nya, `gr_pending` (`partyId`) baris STT yang belum ditagih, `pi_get` sisa hutangnya.
- Harga di atas PO: `pi_create` minta `matchOverrideReason`, atau catatan penyetujunya. Tanyakan alasannya kepada pengguna.

**Membatalkan**

Dari belakang: `pay_cancel`, `pi_cancel`, `gr_cancel`, `po_cancel` (semuanya butuh `doc.cancel`). PO yang masih Draft: `po_delete`. Barang yang sudah diterima lalu dikembalikan: prosedur retur-dan-koreksi.
