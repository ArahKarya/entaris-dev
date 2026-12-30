/** VAT status of the company, items and document lines, and the tax report (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const VAT_MESSAGES: MessageDictionary = {
  "Barang atau jasa ini tidak dikenai PPN, jadi tarifnya harus 0. Ubah status PPN barang bila keliru.": "This item or service is not subject to VAT, so its rate must be 0. Change the item's VAT status if that is wrong.",
  "Tarif PPN bawaan perusahaan belum diisi. Isi di Pengaturan > Perusahaan, atau isi tarif di baris ini.": "The company's default VAT rate is not set. Fill it in under Settings > Company, or enter a rate on this line.",
  "Perusahaan belum berstatus PKP pada tanggal ini, jadi PPN harus 0.": "The company is not VAT registered (PKP) on this date, so VAT must be 0.",
  "Pilih perlakuan PPN baris ini: dikreditkan, tidak dikreditkan, atau dipakai bersama.": "Choose how to treat the VAT of this line: creditable, not creditable, or shared.",
  "Persentase PPN bersama belum diisi di Pengaturan > Perusahaan.": "The shared VAT percentage is not set under Settings > Company.",
};
