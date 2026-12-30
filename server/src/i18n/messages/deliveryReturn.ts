/** Returns of delivery notes before billing (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const DELIVERY_RETURN_MESSAGES: MessageDictionary = {
  "Setiap baris retur merujuk tepat satu baris: baris Invoice atau baris Surat Jalan.": "Each return line refers to exactly one line: an Invoice line or a Delivery Order line.",
  "Retur merujuk tepat satu dokumen: Invoice Penjualan atau Surat Jalan.": "A return refers to exactly one document: a Sales Invoice or a Delivery Order.",
  "Baris retur harus berasal dari dokumen yang diretur.": "Return lines must come from the returned document.",
  "Retur Surat Jalan yang belum ditagih belum tersedia.": "Returning a Delivery Order that is not billed yet is not available yet.",
  "Nomor nota retur maksimal 100 karakter.": "The return note number may have at most 100 characters.",
};
