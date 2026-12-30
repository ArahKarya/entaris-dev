/** Stock count split, shrinkage limit, lowered production cost (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const STOCK_COUNT_MESSAGES: MessageDictionary = {
  "Tidak ada peran Super Admin yang aktif untuk memutus pengajuan ini.": "There is no active Super Admin role to decide this request.",
  "Alasan wajib diisi (minimal {0} karakter) untuk selisih di atas batas wajar: {1}.": "Give a reason (at least {0} characters) for each difference above the normal limit: {1}.",
  "Gagal mengambil batas wajar selisih stok.": "Failed to load the normal limits of stock differences.",
  "Gagal mengambil data opname per gudang.": "Failed to load the stock counts per warehouse.",
  "Draft opname {0} versi {1} sudah menunggu persetujuan.": "Stock count draft {0} version {1} is already waiting for approval.",
  "Stok opname menunggu persetujuan sebelum diposting.": "The stock count waits for approval before it is posted.",
  "Stok opname dengan nilai selisih Rp {0} dari {1}{2} menunggu persetujuan Anda.{3}": "A stock count with differences worth Rp {0} from {1}{2} is waiting for your approval.{3}",
  "Data stok opname di pengajuan ini tidak valid: {0}": "The stock count in this request is not valid: {0}",
  "Diganti dengan versi draft yang lebih baru.": "Replaced by a newer version of the draft.",
  "Draft opname ini dibuang.": "This stock count draft was discarded.",
  "Draft ini sudah diposting sebagai stok opname {0}.": "This draft was already posted as stock count {0}.",
};
