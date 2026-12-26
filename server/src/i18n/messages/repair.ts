/** Repair of old data (services/repair, scripts/repair/e11-*). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const REPAIR_MESSAGES: MessageDictionary = {
  // repair history (routes/auditRepairRuns.ts)
  "Gagal mengambil riwayat perbaikan data.": "Failed to load the data repair history.",
  "Gagal mengambil rincian perbaikan data.": "Failed to load the data repair details.",
  "Perbaikan data tidak ditemukan.": "Data repair not found.",
  // repair journals (services/repair/repairJournal.ts)
  "Akun {0} adalah akun kas atau bank; jurnal perbaikan tidak boleh mengubahnya. Catat uangnya lewat dokumennya.": "Account {0} is a cash or bank account; a repair journal must not change it. Record the money through its document.",
  "Akun {0} adalah akun persediaan; koreksinya harus bersama buku nilai stok.": "Account {0} is an inventory account; correct it together with the stock value book.",
  "Akun {0} harus sama dengan registernya (aset tetap, uang jaminan, atau uang karyawan); koreksinya lewat skrip register itu.": "Account {0} must equal its register (fixed assets, guarantees or employee money); correct it with the script of that register.",
  "Baris ke akun {0} wajib menyebut pihaknya.": "A line on account {0} must name its party.",
  "Kesalahan ini berasal dari tahun buku tertutup, jadi akun {0} (laba rugi) tidak dipakai. Lawannya Laba Ditahan, kecuali akuntan memilih akun ini per baris.": "This error comes from a closed fiscal year, so account {0} (income or expense) is not used. The counter account is Retained Earnings, unless the accountant chooses this account for the row.",
  "Tahun buku asal kesalahan tidak ditemukan.": "The fiscal year the error comes from was not found.",
  "Akun {0} hanya memegang {1} (debit - kredit) per {2}; baris asal tidak boleh mengambil debit {3} dan kredit {4}.": "Account {0} holds only {1} (debit - credit) as of {2}; a source line must not take debit {3} and credit {4}.",
  "Jurnal perbaikan {0} ada di periode yang sudah ditutup atau dikunci, jadi tidak bisa di-undo. Buat jurnal koreksi baru di periode berjalan.": "Repair journal {0} is in a closed or locked period, so it cannot be undone. Post a new correction journal in the current period.",
  "Jurnal perbaikan data tidak ditemukan.": "Repair journal not found.",
  // value of stock (services/repair/repairRevaluation.ts)
  "Stok {0} sudah habis, jadi tidak ada nilai persediaan yang bisa dikoreksi.": "There is no stock of {0} left, so there is no inventory value to correct.",
  "Koreksi nilai ini sudah diposting lewat jurnal {0} dengan item, jumlah, atau lawan yang berbeda. Undo run itu dulu, lalu jalankan koreksi yang baru.": "This value correction was already posted by journal {0} with another item, amount or counter account. Undo that run first, then run the new correction.",
  // undo of the old COGS queue (services/repair/cogsQueueLegacyApply.ts)
  "Undo ditolak: stok minus item ini sudah diselesaikan barang masuk sesudah antrean HPP-nya ditutup, jadi antrean itu tidak bisa dibuka lagi.": "Undo refused: a stock-in settled the negative stock of this item after its COGS queue was closed, so that queue cannot be opened again.",
  "Undo ditolak: nilai item {0} sudah dikoreksi {1} sesudah antrean HPP-nya diselesaikan. Undo dulu run {2}, lalu run ini.": "Undo refused: {1} corrected the value of item {0} after its COGS queue was settled. Undo run {2} first, then this run.",
  // health check (routes/health/inventoryChecks.ts)
  "Tidak ada sisa antrean HPP lama": "Nothing is left of the old COGS queue",
  "{0} antrean HPP lama atau jurnal penyelesaiannya milik Invoice batal masih aktif": "{0} old COGS queue rows or settlement journals of cancelled Invoices are still active",
  "{0} sisa antrean HPP lama menunggu keputusan akuntan atau sengaja dibiarkan": "{0} old COGS queue items wait for the accountant's decision or were left on purpose",
  // health check (routes/health/schemaGuards.ts)
  "{0} aturan wajib database belum diperiksa untuk dokumen lama: dokumen baru sudah dicek, dokumen lama bertotal negatif mungkin masih ada. Setelah akuntan menyetujui, minta operator sistem memeriksanya (MIGRATION.md, bagian Constraint total dokumen penjualan).": "{0} required database rules are not checked for old documents yet: new documents are checked, old documents with a negative total may still exist. Once the accountant approves, ask the system operator to check them (MIGRATION.md, section Constraint total dokumen penjualan).",
  "{0} constraint database hilang dan {1} belum divalidasi; {2}. Setelah restore cadangan lama, mulai ulang aplikasi; bila tetap merah, jalankan ulang SQL migrasi constraint sesuai MIGRATION.md (bagian Constraint total dokumen penjualan).": "{0} database constraints are missing and {1} are not validated yet; {2}. After restoring an older backup, restart the app; if the check stays red, re-run the constraint migration SQL as described in MIGRATION.md (section Constraint total dokumen penjualan).",
  // payment cancel (services/paymentCancel.ts)
  "Kelebihan bayar {0} sudah dijadikan Uang Muka oleh perbaikan data lama (jurnal {1}). Minta operator meng-undo run perbaikannya dulu, dengan persetujuan akuntan, lalu batalkan pembayaran ini.": "The overpayment of {0} was made a deposit by a repair of old data (journal {1}). Ask the operator to undo that repair run first, with the accountant's approval, then cancel this payment.",
  "Sisa {0} sudah ikut dalam Uang Muka yang dibuat perbaikan data lama dari {1} (jurnal {2}). Minta operator meng-undo run perbaikannya dulu, dengan persetujuan akuntan, lalu batalkan pembayaran ini.": "The unallocated rest of {0} is part of the deposit a repair of old data made from {1} (journal {2}). Ask the operator to undo that repair run first, with the accountant's approval, then cancel this payment.",
  // Journal menu (services/journalCancelGuard.ts)
  "Jurnal ini dibuat skrip perbaikan data lama. Membatalkannya hanya lewat undo run perbaikannya oleh operator, dengan persetujuan akuntan.": "This journal was made by a repair script for old data. Only the operator can take it back, by undoing its repair run with the accountant's approval.",
};
