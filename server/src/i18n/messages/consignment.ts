/** Consigned goods of a Customer (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const CONSIGNMENT_MESSAGES: MessageDictionary = {
  "{0} tidak boleh memakai barang titipan Customer: {1}. Pilih barang milik sendiri.": "{0} cannot use a customer's consigned goods: {1}. Choose your own goods.",
  "Customer pemilik titipan tidak valid.": "The Customer who owns the consigned goods is not valid.",
  "Surat Jalan titipan tidak valid.": "The consignment Delivery Order is not valid.",
};
