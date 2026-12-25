# Jual barang: pesanan sampai uang diterima

Customer memesan barang, barang dikirim, ditagih, lalu dibayar. Tanpa pesanan: mulai dari langkah 4 dengan `do_create`.

**Urutan**

1. `party_search` (`type` Customer) memberi `partyId`; belum ada: `party_similar`, lalu `party_create`. `inv_items_list` memberi `inventoryItemId` dan stoknya.
2. `so_create`, lalu `so_submit` bila isinya sudah disetujui pengguna.
3. Customer membayar uang muka dulu (bila ada): `proforma_create` dengan `salesOrderId` dan `requestedAmount`, lalu `proforma_send`. Kirim PDF-nya (langkah 7). Uangnya masuk: `pay_record` dengan `paymentType` CustomerDeposit dan `salesOrderId`. Uang muka yang dicatat agen tidak tertaut ke proformanya: proforma tetap tampil belum dibayar, jadi jangan menagih atau mencatatnya lagi. Bila proformanya harus tampil terbayar, jangan memakai `pay_record`: minta pengguna mencatatnya di layar Uang Muka Customer dan memilih proformanya.
4. Barang dikirim: `so_get` memberi `salesOrderItemId` (`items[].id`). `so_generate_do` dengan jumlah yang benar-benar dikirim. Stok langsung berkurang.
5. Menagih: `do_get` memberi `deliveryOrderItemId` (`items[].id`). `si_create` satu baris per baris Surat Jalan, utuh.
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
