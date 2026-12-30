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
  "Persetujuan perbaikan ini sudah dipakai oleh run {0}. Minta persetujuan baru.": "This repair approval was already used by run {0}. Ask for a new one.",
  "Persetujuan perbaikan ini sudah kedaluwarsa. Minta persetujuan baru.": "This repair approval has expired. Ask for a new one.",
  "Perbaikan data ini belum disetujui Super Admin. Minta persetujuannya di Jejak Audit > Perbaikan Data.": "A Super Admin has not approved this data repair. Ask for approval in Audit Trail > Data repairs.",
  "Daftar perbaikan berbeda dengan yang disetujui. Buat dry run baru dan minta persetujuan baru.": "The repair list differs from the approved one. Make a new dry run and ask for a new approval.",
  "Perbaikan data membutuhkan persetujuan Super Admin. Jalankan dry run dengan --request-approval dulu.": "A data repair needs the approval of a Super Admin. Run a dry run with --request-approval first.",
  "Run {0} tidak dimulai dengan persetujuan ini.": "Run {0} was not started with this approval.",
  "Permintaan persetujuan perbaikan data tidak ditemukan.": "The request to approve a data repair was not found.",
  "Hanya Super Admin sendiri yang dapat memutuskan perbaikan data.": "Only a Super Admin in person can decide on a data repair.",
  "Permintaan ini sudah diputuskan atau tidak bisa diputuskan dengan cara ini. Muat ulang halaman.": "This request was already decided, or cannot be decided this way. Reload the page.",
  "Gagal menyimpan keputusan perbaikan data.": "The decision on the data repair could not be saved.",
  "Gagal mengambil persetujuan perbaikan data.": "The data repair approvals could not be loaded.",
  "Nomor memo wajib diisi.": "The memo number is required.",
  "Nomor memo maksimal 100 karakter.": "The memo number can have at most 100 characters.",
  "Catatan maksimal 500 karakter.": "The note can have at most 500 characters.",
};
