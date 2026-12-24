/** Repair of old data (services/repair, scripts/repair/e11-*). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const REPAIR_MESSAGES: MessageDictionary = {
  // repair history (routes/auditRepairRuns.ts)
  "Gagal mengambil riwayat perbaikan data.": "Failed to load the data repair history.",
  "Gagal mengambil rincian perbaikan data.": "Failed to load the data repair details.",
  "Perbaikan data tidak ditemukan.": "Data repair not found.",
};
