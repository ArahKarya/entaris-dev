/** Reopening a year, corrections, repair approval, close baseline (step 12). Indonesian server message -> English. Keys with {n} are patterns (see translateMessage). */
import type { MessageDictionary } from '../types';

export const YEAR_REPAIR_MESSAGES: MessageDictionary = {
  "Tahun koreksi tidak valid.": "The year to correct is not valid.",
  "Alasan membuka kembali tahun buku wajib diisi (minimal 10 karakter).": "A reason (at least 10 characters) is required to reopen the fiscal year.",
  "Hanya Super Admin yang dapat membuka kembali tahun buku.": "Only a Super Admin can reopen a fiscal year.",
  "Tahun buku {0} dibuka untuk koreksi s.d. {1} dan batas itu sudah lewat. Tutup kembali tahun buku ini; koreksi berikutnya dicatat di tahun berjalan.": "Fiscal year {0} was open for corrections until {1}, and that day has passed. Close it again; record later corrections in the current year.",
  "Batas membuka kembali tahun buku {0} adalah {1} dan sudah lewat. Catat koreksinya di tahun berjalan ke akun Laba Ditahan.": "Fiscal year {0} could be reopened until {1}, and that day has passed. Record the correction in the current year against Retained Earnings.",
  "Hari yang dibuka harus di dalam tahun buku {0} ({1} s.d. {2}) dan berurutan.": "The days to open must lie within fiscal year {0} ({1} to {2}), in the right order.",
  "Periode s.d. {0} sudah dikunci dan mencakup hari koreksi di tahun buku {1}. Minta pemegang hak Kunci Periode memundurkan kunci dulu.": "The period up to {0} is locked, including the day of the correction in fiscal year {1}. Ask a holder of the Period Lock right to move the lock back first.",
  "Tahun buku {0} sudah ditutup. Buka kembali tahun {1} dulu, lalu ulangi koreksinya.": "Fiscal year {0} is closed. Reopen {1} first, then repeat the correction.",
  "Belum ada tahun buku terbuka untuk mencatat koreksi hari ini ({0}). Buat tahun bukunya terlebih dahulu.": "There is no open fiscal year to record a correction today ({0}). Create it first.",
};
