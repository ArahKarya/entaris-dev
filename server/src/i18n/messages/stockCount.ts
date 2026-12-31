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
  "HPP di bawah hitungan sistem, jadi data produksi ini menunggu persetujuan sebelum diproses.": "The COGS is below the system's calculation, so this production record waits for approval before it is processed.",
  "HPP di bawah hitungan sistem (selisih {0}) hanya bisa diposting atau disetujui peran {1}.": "A COGS below the system's calculation (difference {0}) can only be posted or approved by the role {1}.",
  "Selisih HPP sekarang {0}, lebih besar daripada {1} saat diajukan, karena nilai stok bahan berubah. Tolak pengajuan ini dan minta pengaju mengajukan ulang.": "The COGS difference is now {0}, larger than {1} when it was submitted, because the value of the material stock changed. Reject this request and ask the requester to submit it again.",
  "Data Produksi ({0} kg input, HPP di bawah hitungan sistem Rp {1}) dari {2} menunggu persetujuan Anda.{3}": "Production data ({0} kg input, COGS Rp {1} below the system's calculation) from {2} is waiting for your approval.{3}",
  "Ubah Data Produksi {0} ({1} kg input baru, HPP di bawah hitungan sistem Rp {2}) dari {3} menunggu persetujuan Anda.{4}": "The edit of production record {0} ({1} kg new input, COGS Rp {2} below the system's calculation) from {3} is waiting for your approval.{4}",
};
