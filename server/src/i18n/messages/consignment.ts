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
  "Alasan wajib diisi (minimal {0} karakter) untuk setiap selisih barang titipan: {1}.": "Give a reason (at least {0} characters) for every difference of consigned goods: {1}.",
  "Barang titipan Customer dihitung di stok opname tersendiri: {0}. Pilih Customer pemiliknya di stok opname itu.": "Customers' consigned goods are counted in a stock count of their own: {0}. Choose the owning Customer on that count.",
  "'{0}' barang milik sendiri. Stok opname titipan {1} hanya berisi barang titipannya.": "'{0}' is your own item. A stock count of goods consigned by {1} holds only those goods.",
  "{0} tidak dapat dicatat untuk barang titipan Customer '{1}'. Gunakan STT Titipan, Surat Jalan Pengembalian Titipan, atau stok opname Customer itu.": "{0} cannot be recorded for a Customer's consigned goods '{1}'. Use a consignment receipt, a consignment return Delivery Order, or a stock count for that Customer.",
  "Item ini adalah item dasar barang titipan Customer, jadi tidak dapat dihapus. Nonaktifkan item jika tidak ingin dipakai lagi.": "Customers' consigned goods are based on this item, so it cannot be deleted. Deactivate it if you no longer want to use it.",
  // Names of the documents in the refusals above.
  "Surat Jalan penjualan": "A sales Delivery Order",
  "Surat Jalan ini": "This Delivery Order",
  "STT barang milik sendiri": "A receipt of your own goods",
  "Mutasi stok manual": "A manual stock movement",
  "Stok awal": "Opening stock",
};
