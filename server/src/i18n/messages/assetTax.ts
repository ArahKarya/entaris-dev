/** VAT, disposal, first depreciated month and import of fixed assets, and the proof of a reimbursement (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const ASSET_TAX_MESSAGES: MessageDictionary = {
  "Harga beli harus lebih dari 0.": "The purchase price must be above 0.",
  "Bukti pelepasan maksimal 500 karakter.": "The proof of disposal may have at most 500 characters.",
  // VAT of a purchase
  "Isi harga perolehan (acquisitionCost), atau harga beli tanpa PPN (purchasePrice) dengan PPN-nya.": "Enter the acquisition cost (acquisitionCost), or the purchase price without VAT (purchasePrice) with its VAT.",
  "Isi harga beli tanpa PPN (purchasePrice) atau harga perolehan (acquisitionCost), jangan keduanya. Harga perolehan dihitung dari harga beli dan PPN.": "Enter the purchase price without VAT (purchasePrice) or the acquisition cost (acquisitionCost), not both. The acquisition cost is calculated from the purchase price and the VAT.",
  "PPN Rp {0} tidak sama dengan {1}% dari harga beli (Rp {2}). Isi salah satunya saja, sesuai Invoice Supplier.": "VAT of Rp {0} is not {1}% of the purchase price (Rp {2}). Enter only one of the two, as on the Supplier's Invoice.",
  "Perusahaan tidak berstatus PKP pada tanggal perolehan, jadi PPN pembelian aset masuk harga perolehan dan tidak bisa dikreditkan.": "The company was not VAT registered (PKP) on the acquisition date, so the VAT on the asset is part of its cost and cannot be credited.",
  "Status PKP perusahaan belum diisi di Pengaturan > Perusahaan, jadi PPN pembelian aset belum bisa dicatat. Isi statusnya dulu.": "The company's VAT status (PKP) is not set in Settings > Company, so the VAT on the purchase of an asset cannot be recorded yet. Set the status first.",
  "Pilih perlakuan PPN aset ini: dikreditkan, tidak dikreditkan, atau dipakai bersama.": "Choose how the VAT of this asset is treated: credited, not credited, or shared.",
  "Harga beli dan PPN hanya diisi untuk aset dengan jurnal perolehan baru. PPN aset dari Invoice Pembelian diatur di baris Invoice-nya; aset dari jurnal yang sudah ada atau saldo awal memakai harga perolehannya.": "The purchase price and VAT are entered only for an asset with a new acquisition journal. The VAT of an asset from a Purchase Invoice is set on the line of that Invoice; an asset from an existing journal or an opening balance uses its acquisition cost.",
  "Isi harga beli tanpa PPN (purchasePrice) bila mengisi PPN aset.": "Enter the purchase price without VAT (purchasePrice) when you enter the VAT of an asset.",
  "Baris aset tetap \"{0}\" tidak bisa memakai PPh. PPh yang dipotong: minta akuntan mencatat pembeliannya dengan jurnal, lalu tautkan jurnal itu saat mendaftarkan asetnya.": "Fixed asset line \"{0}\" cannot have withholding tax (PPh). If PPh is withheld, ask the accountant to record the purchase with a journal, then link that journal when registering the asset.",
  "Baris aset tetap \"{0}\" belum bisa memakai PPN karena status PKP perusahaan belum diisi di Pengaturan > Perusahaan. Isi statusnya dulu.": "Fixed asset line \"{0}\" cannot have VAT yet, because the company's VAT status (PKP) is not set in Settings > Company. Set it first.",
  // Import
  "Paling banyak 2.000 aset per impor.": "At most 2,000 assets per import.",
  "Nilai buku tidak boleh negatif.": "The book value cannot be negative.",
  "accountId harus UUID valid.": "accountId must be a valid UUID.",
  "Total kontrol harus berupa angka.": "The control total must be a number.",
  "Total kontrol tidak boleh negatif.": "The control total cannot be negative.",
  "Gagal memeriksa berkas impor aset.": "Failed to check the asset import file.",
  "Total kontrol diisi satu kali per akun, hanya untuk akun aset tetap dan akun akumulasi penyusutan.": "Enter one control total per account, only for fixed asset accounts and accumulated depreciation accounts.",
  "Total kontrol hanya untuk saldo awal yang belum ada di buku besar. Berkas lain dicocokkan dengan buku besar atau jurnalnya sendiri.": "Control totals are only for opening balances that are not in the ledger yet. Other files are compared with the ledger or with their own journals.",
  "Isi total kontrol dari neraca akuntan untuk setiap akun di berkas. Belum diisi: {0}.": "Enter the control total from the accountant's balance sheet for every account in the file. Still missing: {0}.",
  "Total berkas tidak sama dengan neraca, jadi tidak ada aset yang disimpan. Akun (seharusnya / di berkas / selisih): {0}. Perbaiki daftar aset atau neracanya dulu.": "The totals of the file do not equal the balance sheet, so no asset was stored. Account (expected / in the file / difference): {0}. Correct the asset list or the balance sheet first.",
  "Total berkas tidak sama dengan neraca, jadi tidak ada aset yang disimpan. Akun (seharusnya / di berkas / selisih): {0}. Perbaiki daftar aset atau neracanya dulu. Aset yang sudah dilepas tanpa jurnal ikut dianggap masih di buku besar: {1}. Minta operator menyelesaikannya dulu lewat perbaikan register aset ({2}): jurnal susulan, atau keputusan bahwa buku besar tidak memuatnya.": "The totals of the file do not equal the balance sheet, so no asset was stored. Account (expected / in the file / difference): {0}. Correct the asset list or the balance sheet first. Assets disposed of without a journal are taken to be in the ledger still: {1}. Ask the operator to settle them first through the repair of the asset register ({2}): the journal they never got, or the decision that the ledger does not hold them.",
  "Sisa umur tidak bisa dihitung, karena akumulasi penyusutannya bukan kelipatan penyusutan per bulan. Isi kolom remaining_months (remainingMonths).": "The months left cannot be worked out, because the accumulated depreciation is not a whole number of monthly amounts. Fill in the column remaining_months (remainingMonths).",
  "Nilai buku Rp {0} tidak sama dengan harga perolehan dikurangi akumulasi penyusutan, Rp {1}.": "Book value Rp {0} is not the acquisition cost less the accumulated depreciation, Rp {1}.",
  "Aset ke-{0} ({1}) mirip aset lama {2} yang belum dipastikan: akun, harga, dan tanggal perolehannya sama. Keluarkan dari berkas dan pakai \"Pastikan aset lama\", karena impor akan mendaftarkannya dua kali.": "Asset {0} ({1}) looks like the old asset {2} that is not confirmed yet: same account, cost and acquisition date. Take it out of the file and use \"Confirm old asset\", because the import would register it twice.",
  "Aset ke-{0} ({1}) mirip {2} yang sudah terdaftar: akun, harga, dan tanggal perolehannya sama. Pastikan ini aset lain.": "Asset {0} ({1}) looks like {2}, which is registered already: same account, cost and acquisition date. Make sure it is another asset.",
  // Journal of an old sale
  "Jurnal ini mencatat uang hasil jual aset tetap {0}, dan jurnal pelepasan susulannya memakai jurnal ini. Koreksi dengan jurnal baru, atau minta operator membatalkan perbaikan aset itu dulu.": "This journal records the sale money of fixed asset {0}, and the disposal journal posted afterwards relies on it. Correct it with a new journal, or ask the operator to undo the repair of that asset first.",
  // First depreciated month
  "Invoice {0} bertanggal {1}, sesudah bulan pertama penyusutan aset ini ({2}). Isi tanggal perolehan di bulan Invoice itu atau sesudahnya.": "Invoice {0} is dated {1}, after the first depreciation month of this asset ({2}). Enter an acquisition date in the month of that Invoice or later.",
  "Jurnal {0} bertanggal {1}, sesudah bulan pertama penyusutan aset ini ({2}). Isi tanggal perolehan di bulan jurnal itu atau sesudahnya.": "Journal {0} is dated {1}, after the first depreciation month of this asset ({2}). Enter an acquisition date in the month of that journal or later.",
  // Taxes of a disposal
  "Perusahaan ini PKP. Penjualan aset dapat terutang PPN (Pasal 16D UU PPN), kecuali PPN pembeliannya memang tidak dapat dikreditkan. Isi nilai jual tanpa PPN. Bila terutang, catat dengan jurnal manual sebesar PPN di Faktur Pajak: Dr akun hasil pelepasan, Cr PPN Keluaran. Jurnal itu butuh hak Jurnal ke akun kontrol (journal.control).": "This company is VAT registered (PKP). The sale of an asset can be subject to VAT (Article 16D of the VAT Law), unless the VAT on its purchase was not creditable by law. Enter the selling price without VAT. If VAT is due, record it with a manual journal for the VAT on the tax invoice: Dr the proceeds account, Cr VAT Out. That journal needs the permission to journal to control accounts (journal.control).",
  "Penjualan tanah atau bangunan dikenai PPh final 2,5% dari nilai jual. Catat dengan jurnal manual.": "The sale of land or a building is subject to final income tax of 2.5% of the selling price. Record it with a manual journal.",
  "Bila aset ini tanah atau bangunan, penjualannya dikenai PPh final 2,5% dari nilai jual. Catat dengan jurnal manual.": "If this asset is land or a building, its sale is subject to final income tax of 2.5% of the selling price. Record it with a manual journal.",
  "isLandOrBuilding harus true, false atau null.": "isLandOrBuilding must be true, false or null.",
  // Disposal report
  "Gagal memuat laporan pelepasan aset.": "Failed to load the asset disposal report.",
  "Parameter kind harus SALE, SCRAP atau LOST.": "Parameter kind must be SALE, SCRAP or LOST.",
  // Reimbursement
  "Reimbursement wajib melampirkan bukti (nota atau kuitansi).": "A reimbursement must have a proof attached (a receipt or bill).",
  "Reimbursement wajib melampirkan bukti (nota atau kuitansi). Kembalikan pengajuan untuk direvisi.": "A reimbursement must have a proof attached (a receipt or bill). Return the request for revision.",
  "Tanggal belanja baris {0} belum diisi. Kembalikan pengajuan untuk direvisi.": "The expense date on line {0} is empty. Return the request for revision.",
  "Ada baris tanpa tanggal belanja. Kembalikan pengajuan untuk direvisi; tanpa tanggal itu pengajuan tidak bisa disetujui.": "Some lines have no expense date. Return the request for revision; it cannot be approved without that date.",
  "Pengajuan ini belum punya lampiran bukti. Kembalikan untuk direvisi; tanpa bukti pengajuan tidak bisa disetujui.": "This request has no proof attached. Return it for revision; it cannot be approved without a proof.",
  "Akun sistem Hutang Reimburse Karyawan belum dipetakan. Petakan dulu; tanpa akun itu pengajuan tidak bisa disetujui.": "The Employee reimbursement payable system account is not mapped. Map it first; the request cannot be approved without that account.",
};
