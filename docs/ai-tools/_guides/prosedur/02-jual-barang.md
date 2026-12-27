# Jual barang: pesanan sampai uang diterima

Customer memesan barang, barang dikirim, ditagih, lalu dibayar. Tanpa pesanan: mulai dari langkah 4 dengan `do_create`.

**Urutan**

1. `party_search` (`type` Customer) memberi `partyId`; belum ada: `party_similar`, lalu `party_create`. `inv_items_list` memberi `inventoryItemId` dan stoknya.
2. `so_create`, lalu `so_submit` bila isinya sudah disetujui pengguna.
3. Customer membayar uang muka dulu (bila ada): `proforma_create` dengan `salesOrderId`, `requestedAmount`, dan baris dari `so_get` (`pphPct` ada di tiap baris, PPN di `taxPct` pesanan), lalu `proforma_send`. Kirim PDF-nya (langkah 7). Uangnya masuk: `pay_record` dengan `paymentType` CustomerDeposit, `salesOrderId`, dan `proformaInvoiceId` (ID proforma tadi). Tanpa `proformaInvoiceId` uang mukanya tercatat, tetapi proformanya tetap tampil belum dibayar: jangan menagih atau mencatatnya lagi.
4. Barang dikirim: `so_get` memberi `salesOrderItemId` (`items[].id`). `so_generate_do` dengan jumlah yang benar-benar dikirim. Stok langsung berkurang.
5. Menagih: `do_pending` (`partyId`) memberi `deliveryOrderItemId` (`items[].id`). Dari pesanan: `rate`, `discount`, dan `pphPct` di `items[].salesOrderItem`; `taxPct`, `potongan`, dan `biayaLain` di `billingShare`. `si_create` satu baris per baris Surat Jalan, utuh, dengan semua nilai itu: `pphPct` yang tidak dikirim dicatat 0. Tanpa pesanan: harga dan pajaknya dari pengguna.
6. Ada uang muka: `cdep_list` memberi `depositPaymentId`, lalu `cdep_apply`. Sisanya dibayar: `party_open_invoices` (`side` sales) memberi `invoiceId`, `coa_flat` (`rule` payment_account) memberi `accountId`, lalu `pay_record` dengan `paymentType` Receive dan `allocations`.
7. `doc_pdf_get` memberi tautan PDF Invoice, Surat Jalan, atau proforma untuk diteruskan ke Customer.

**Persetujuan**

- Level Standar: `so_generate_do` (atau `do_create`), `si_create`, `pay_record`, dan `cdep_apply`, masing-masing satu persetujuan.
- Level Langsung: tidak ada. Pengecualian: `do_create` dengan `allowNegativeStock` untuk peran tanpa hak stok minus menunggu persetujuan dokumen.

**Cara lanjut**

- `so_get` memuat jumlah yang sudah dikirim dan Surat Jalannya; `do_pending` (`partyId`) Surat Jalan yang belum ditagih; `si_get` sisa tagihannya.
- Stok kurang: jangan mengirim `allowNegativeStock` sendiri. Sampaikan kekurangannya.

**Membatalkan**

Dari belakang: `pay_cancel` atau `cdep_apply_cancel`, `si_cancel`, `do_cancel`, `so_cancel`. Uang muka: `cdep_cancel`. Proforma: `proforma_cancel`. Barang yang dikembalikan Customer: prosedur retur-dan-koreksi.
