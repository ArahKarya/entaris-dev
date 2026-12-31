/** Consigned goods of a Customer (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const CONSIGNMENT_MESSAGES: MessageDictionary = {
  "{0} tidak boleh memakai barang titipan Customer: {1}. Pilih barang milik sendiri.": "{0} cannot use a customer's consigned goods: {1}. Choose your own goods.",
  "Customer pemilik titipan tidak valid.": "The Customer who owns the consigned goods is not valid.",
  "Surat Jalan titipan tidak valid.": "The consignment Delivery Order is not valid.",
  "Customer pemilik titipan tidak ditemukan.": "The Customer who owns the consigned goods was not found.",
  "'{0}' bukan Customer. Barang titipan hanya bisa milik Customer.": "'{0}' is not a Customer. Consigned goods can only belong to a Customer.",
  "'{0}' adalah barang titipan Customer lain, bukan milik {1}.": "'{0}' is consigned by another Customer, not by {1}.",
  "Item barang titipan tidak ditemukan.": "The consigned item was not found.",
  "Satuan item tidak dapat diganti karena item ini dipakai bersama barang titipan Customer. Buat item baru dengan satuan yang diinginkan.": "The unit of this item cannot change because Customers' consigned goods share it. Make a new item with the unit you want.",
  "Produksi untuk Customer {0} harus memakai minimal satu bahan titipan Customer itu.": "A production run for Customer {0} must use at least one material consigned by that Customer.",
  "Hasil produksi barang titipan tidak boleh diberi harga: nilainya hanya bahan milik sendiri dan biaya konversi, dan produk samping bernilai Rp 0.": "The output of consigned goods cannot be priced: its value is only your own materials and the conversion cost, and by-products are worth Rp 0.",
  "Barang titipan Customer hanya bisa diproduksi untuk pemiliknya: {0}. Pilih Customer pemiliknya di data produksi.": "A Customer's consigned goods can only be processed for their owner: {0}. Choose the owning Customer on the production run.",
};
