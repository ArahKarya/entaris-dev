/** Returns of delivery notes before billing (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const DELIVERY_RETURN_MESSAGES: MessageDictionary = {
  "Setiap baris retur merujuk tepat satu baris: baris Invoice atau baris Surat Jalan.": "Each return line refers to exactly one line: an Invoice line or a Delivery Order line.",
  "Retur merujuk tepat satu dokumen: Invoice Penjualan atau Surat Jalan.": "A return refers to exactly one document: a Sales Invoice or a Delivery Order.",
  "Baris retur harus berasal dari dokumen yang diretur.": "Return lines must come from the returned document.",
  "Retur Surat Jalan yang belum ditagih belum tersedia.": "Returning a Delivery Order that is not billed yet is not available yet.",
  "Satu baris Surat Jalan hanya boleh muncul sekali dalam satu retur.": "A Delivery Order line may appear only once in a return.",
  "Qty retur \"{0}\" ({1}) melebihi sisa Surat Jalan {2} yang belum ditagih ({3}).": "Return quantity of \"{0}\" ({1}) is more than what is not billed yet of Delivery Order {2} ({3}).",
  "Tanggal retur tidak boleh sebelum barang Surat Jalan {0} keluar ({1}).": "The return date cannot be before the goods of Delivery Order {0} left ({1}).",
  "Surat Jalan {0} sudah dibatalkan dan tidak bisa diretur.": "Delivery Order {0} is cancelled and cannot be returned.",
  "Baris \"{0}\" di Surat Jalan {1} tidak punya mutasi stok keluar aktif dari Surat Jalan itu, jadi tidak bisa diretur.": "Line \"{0}\" of Delivery Order {1} has no active stock-out movement of that Delivery Order, so it cannot be returned.",
  "HPP Surat Jalan {0} belum diposting dan tahun bukunya sudah tertutup atau terkunci. Jalankan Jurnal Peralihan dulu, lalu buat retur lagi.": "The cost of Delivery Order {0} is not posted yet and its fiscal year is closed or locked. Run the transition journal first, then make the return again.",
  "Gagal mengambil baris Surat Jalan untuk retur.": "Could not load the Delivery Order lines for the return.",
  "Retur Surat Jalan yang belum ditagih tidak punya nota retur untuk Customer.": "A return of a Delivery Order that is not billed yet has no return note for the Customer.",
  "Nomor nota retur maksimal 100 karakter.": "The return note number may have at most 100 characters.",
};
