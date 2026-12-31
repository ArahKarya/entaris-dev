/** VAT status of the company, items and document lines, and the tax report (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const VAT_MESSAGES: MessageDictionary = {
  "Barang atau jasa ini tidak dikenai PPN, jadi tarifnya harus 0. Ubah status PPN barang bila keliru.": "This item or service is not subject to VAT, so its rate must be 0. Change the item's VAT status if that is wrong.",
  "Tarif PPN bawaan perusahaan belum diisi. Isi di Pengaturan > Perusahaan, atau isi tarif di baris ini.": "The company's default VAT rate is not set. Fill it in under Settings > Company, or enter a rate on this line.",
  "Perusahaan belum berstatus PKP pada tanggal ini, jadi PPN harus 0.": "The company is not VAT registered (PKP) on this date, so VAT must be 0.",
  "Pilih perlakuan PPN baris ini: dikreditkan, tidak dikreditkan, atau dipakai bersama.": "Choose how to treat the VAT of this line: creditable, not creditable, or shared.",
  "Persentase PPN bersama belum diisi di Pengaturan > Perusahaan.": "The shared VAT percentage is not set under Settings > Company.",
  "Status PPN harus TAXABLE, EXEMPT, atau NOT_TAXABLE.": "VAT status must be TAXABLE, EXEMPT or NOT_TAXABLE.",
  "Perlakuan PPN harus CREDITABLE, NON_CREDITABLE, atau SHARED.": "VAT treatment must be CREDITABLE, NON_CREDITABLE or SHARED.",
  "Status pajak harus PKP atau NON_PKP.": "Tax status must be PKP or NON_PKP.",
  "Persentase harus berupa angka.": "The percentage must be a number.",
  "Persentase tidak boleh negatif.": "The percentage cannot be negative.",
  "Persentase maksimal 100%.": "The percentage may be at most 100%.",
  "Pilih perlakuan PPN baris \"{0}\": dikreditkan, tidak dikreditkan, atau dipakai bersama.": "Choose how to treat the VAT of line \"{0}\": creditable, not creditable, or shared.",
  "Perusahaan tidak berstatus PKP pada tanggal dokumen, jadi PPN baris \"{0}\" masuk harga barang dan tidak bisa dikreditkan.": "The company is not VAT registered (PKP) on the document date, so the VAT of line \"{0}\" is part of the cost and cannot be credited.",
  "Baris pengurang \"{0}\" tidak bisa memakai PPN yang dikreditkan. Kurangi harga atau isi diskon di baris barangnya.": "Deduction line \"{0}\" cannot have creditable VAT. Lower the price or enter a discount on the goods line instead.",
  "PPN baris \"{0}\" sudah masuk harga barang saat Invoice dicatat, jadi tidak bisa diubah menjadi dikreditkan. Batalkan Invoice lalu buat ulang, atau minta akuntan membuat jurnal koreksi.": "The VAT of line \"{0}\" was recorded as part of the cost, so it cannot be changed to creditable. Cancel the Invoice and create it again, or ask the accountant for a correcting journal.",
  "Bagian PPN Masukan revisi Invoice {0} kini Rp {1}, bukan Rp {2} seperti saat diajukan. Ajukan ulang revisinya.": "The input VAT part of the revision of Invoice {0} is now Rp {1}, not Rp {2} as when it was submitted. Submit the revision again.",
  "Ke PPN Masukan (1.5.3)": "To input VAT (1.5.3)",
  "Sisa selisih masuk harga barang (persediaan, 5.11 atau akun baris); persetujuan ditolak bila bagian PPN ini berubah.": "The rest of the difference is part of the cost (inventory, 5.11 or the line's account); approval is refused if this VAT part changes.",
  "{0} · PPN masukan": "{0} · input VAT",
  "{0} · PPN dikreditkan": "{0} · credited VAT",
};
