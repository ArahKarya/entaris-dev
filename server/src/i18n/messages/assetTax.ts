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
  "Pilih perlakuan PPN aset ini: dikreditkan, tidak dikreditkan, atau dipakai bersama.": "Choose how the VAT of this asset is treated: credited, not credited, or shared.",
  "Harga beli dan PPN hanya diisi untuk aset dengan jurnal perolehan baru. PPN aset dari Invoice Pembelian diatur di baris Invoice-nya; aset dari jurnal yang sudah ada atau saldo awal memakai harga perolehannya.": "The purchase price and VAT are entered only for an asset with a new acquisition journal. The VAT of an asset from a Purchase Invoice is set on the line of that Invoice; an asset from an existing journal or an opening balance uses its acquisition cost.",
  "Isi harga beli tanpa PPN (purchasePrice) bila mengisi PPN aset.": "Enter the purchase price without VAT (purchasePrice) when you enter the VAT of an asset.",
  "Baris aset tetap \"{0}\" tidak bisa memakai PPh. PPh yang dipotong: minta akuntan mencatat pembeliannya dengan jurnal, lalu tautkan jurnal itu saat mendaftarkan asetnya.": "Fixed asset line \"{0}\" cannot have withholding tax (PPh). If PPh is withheld, ask the accountant to record the purchase with a journal, then link that journal when registering the asset.",
  "Baris aset tetap \"{0}\" belum bisa memakai PPN karena status PKP perusahaan belum diisi di Pengaturan > Perusahaan. Isi statusnya dulu.": "Fixed asset line \"{0}\" cannot have VAT yet, because the company's VAT status (PKP) is not set in Settings > Company. Set it first.",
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
