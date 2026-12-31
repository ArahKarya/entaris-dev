# Jual barang: pesanan sampai uang diterima

Customer memesan barang, barang dikirim, ditagih, lalu dibayar. Tanpa pesanan: mulai dari langkah 4 dengan `do_create`.

**Urutan**

1. `party_search` (`type` Customer) memberi `partyId`; belum ada: `party_similar`, lalu `party_create`. `inv_items_list` memberi `inventoryItemId` dan stoknya.
2. `so_create`, lalu `so_submit` bila isinya sudah disetujui pengguna.
3. Customer membayar uang muka dulu (bila ada): `proforma_create` dengan `salesOrderId`, `requestedAmount`, dan baris dari `so_get` (`pphPct` ada di tiap baris, PPN di `taxPct` pesanan), lalu `proforma_send`. Kirim PDF-nya (langkah 8). Uangnya masuk: `pay_record` dengan `paymentType` CustomerDeposit, `salesOrderId`, dan `proformaInvoiceId` (ID proforma tadi). Tanpa `proformaInvoiceId` uang mukanya tercatat, tetapi proformanya tetap tampil belum dibayar: jangan menagih atau mencatatnya lagi.
4. Barang dikirim: `so_get` memberi `salesOrderItemId` (`items[].id`). `so_generate_do` dengan jumlah yang benar-benar dikirim. Stok langsung berkurang dan HPP-nya dijurnal. Tanpa pesanan: tanyakan apakah barangnya dijual atau diberikan (sampel, sumbangan, pengganti), itu `noteType` `do_create`; hanya penjualan yang ditagih.
5. Menagih: `do_pending` (`partyId`) memberi `deliveryOrderItemId` (`items[].id`). Dari pesanan: `rate`, `discount`, dan `pphPct` di `items[].salesOrderItem`; `taxPct`, `potongan`, dan `biayaLain` di `billingShare`. `si_create` satu baris per baris Surat Jalan, sebanyak `openQty` atau jumlah yang disebut pengguna, dengan semua nilai itu: `pphPct` yang tidak dikirim dicatat 0. Tanpa pesanan: harga dan pajaknya dari pengguna.
6. Ada uang muka: `cdep_list` memberi `depositPaymentId`, lalu `cdep_apply`. Sisanya dibayar: `party_open_invoices` (`side` sales) memberi `invoiceId`, `coa_flat` (`rule` payment_account) memberi `accountId`, lalu `pay_record` dengan `paymentType` Receive dan `allocations`.
7. Sisa yang tidak akan ditagih: tanyakan apakah Customer menerima barangnya, lalu `do_close_remainder` (`kind` `SHORT` atau `NOT_CHARGED`, `reason` dari pengguna).
8. `doc_pdf_get` memberi tautan PDF Invoice, Surat Jalan, atau proforma untuk diteruskan ke Customer.

**Persetujuan**

- Level Standar: `so_generate_do` (atau `do_create`), `si_create`, `pay_record`, dan `cdep_apply`, masing-masing satu persetujuan.
- Level Langsung: tidak ada. Pengecualian, satu persetujuan dokumen: `do_create` barang yang diberikan, `do_close_remainder` dan `do_reopen_remainder` untuk peran tanpa `approval.bypass`, serta `do_create` dengan `allowNegativeStock` untuk peran tanpa hak stok minus.

**Cara lanjut**

- `so_get` memuat jumlah yang sudah dikirim dan Surat Jalannya; `do_pending` (`partyId`) Surat Jalan yang masih punya sisa, `do_unbilled` untuk semua Customer; `si_get` sisa tagihannya.
- Stok kurang: jangan mengirim `allowNegativeStock` sendiri. Sampaikan kekurangannya.

**Membatalkan**

Dari belakang: `pay_cancel` atau `cdep_apply_cancel`, `si_cancel`, `do_cancel`, `so_cancel`. Uang muka: `cdep_cancel`. Proforma: `proforma_cancel`. Barang yang dikembalikan Customer: prosedur retur-dan-koreksi.
