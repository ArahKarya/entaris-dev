// The daily AIRA summary (airaDailySummary.ts) in English. It is stored as one Indonesian text of many lines that
// are put together from a fixed set of words, so those words are replaced and names, numbers and amounts stay.

const PHRASES: Readonly<Record<string, string>> = {
  // Head, headings, foot
  'diposting': 'posted', 'dibatalkan': 'cancelled', 's.d.': 'to',
  'KENDALI YANG DIUBAH AGEN': 'CONTROLS CHANGED BY THE AGENT',
  'PERSETUJUAN YANG DIPUTUS AGEN': 'APPROVALS DECIDED BY THE AGENT',
  'HASIL BELUM PASTI, BELUM DITUTUP': 'UNCERTAIN RESULTS, NOT CLOSED YET',
  'MUNGKIN TERCATAT DOBEL': 'POSSIBLY RECORDED TWICE',
  'DIPOSTING': 'POSTED', 'DIBATALKAN': 'CANCELLED', 'TRANSAKSI BERULANG': 'RECURRING TRANSACTIONS',
  'TIDAK DIKETAHUI APAKAH MEMPOSTING': 'UNKNOWN WHETHER IT POSTED',
  'DIAJUKAN, MENUNGGU PERSETUJUAN DOKUMEN': 'SUBMITTED, WAITING FOR DOCUMENT APPROVAL',
  'Rincian: Pengaturan > AIRA (MCP) > Riwayat panggilan': 'Details: Settings > AIRA (MCP) > Call history',
  'Pengguna tidak dikenal': 'Unknown user',
  'lainnya': 'more', 'dan lainnya': 'and more', 'dan': 'and',
  // Counts and totals
  'nilai tidak diketahui': 'of unknown value', 'lewat persetujuan': 'through approval', 'naik': 'up', 'turun': 'down',
  'kali dengan isi sama persis': 'times with exactly the same content', 'tanpa nomor': 'without a number', 'kali sejak': 'times since',
  'sudah disetujui; tutup di menu Persetujuan': 'already approved; close it in the Approvals menu',
  'ditulis pengaju': 'written by the requester', 'diajukan': 'submitted by',
  // What was posted (mcp/postedFacts.ts)
  'Invoice penjualan': 'Sales invoice', 'Invoice pembelian': 'Purchase invoice', 'Penyesuaian piutang': 'Receivable adjustment',
  'Retur penjualan': 'Sales return', 'Retur pembelian': 'Purchase return', 'Surat Jalan': 'Delivery Order', 'Perubahan Surat Jalan': 'Delivery Order edit',
  'Revisi harga Invoice pembelian (selisih)': 'Purchase invoice price revision (difference)', 'Penerimaan barang (STT)': 'Goods receipt',
  'Pembayaran': 'Payment', 'Penerimaan dari Customer': 'Payment from customer', 'Pembayaran ke Supplier': 'Payment to supplier',
  'Uang muka dari Customer': 'Deposit from customer', 'Uang muka ke Supplier': 'Deposit to supplier', 'Refund ke Customer': 'Refund to customer', 'Refund dari Supplier': 'Refund from supplier',
  'Pemakaian uang muka Customer': 'Use of customer deposit', 'Pemakaian uang muka Supplier': 'Use of supplier deposit',
  'Penyelesaian uang muka Customer': 'Customer deposit settlement', 'Penyelesaian uang muka Supplier': 'Supplier deposit settlement',
  'Uang muka Customer': 'Customer deposit', 'Uang muka Supplier': 'Supplier deposit', 'Refund uang muka Customer': 'Customer deposit refund', 'Refund uang muka Supplier': 'Supplier deposit refund',
  'Jurnal': 'Journal', 'Jurnal berulang': 'Recurring journal', 'Buku kas': 'Cash book',
  'Pembayaran Pengajuan Pembayaran': 'Payment of payment request', 'Beban Pengajuan Pembayaran': 'Payment request expense', 'Pertanggungjawaban Pengajuan Pembayaran': 'Advance settlement',
  'Tagihan aset umum': 'EAM bill', 'Jurnal servis kendaraan': 'Vehicle service journal', 'Uang jaminan proyek': 'Project guarantee', 'Pengembalian uang jaminan': 'Guarantee settlement',
  'Aset tetap': 'Fixed asset', 'Impor aset tetap': 'Fixed asset import', 'Penyusutan': 'Depreciation', 'Penyusutan susulan': 'Overdue depreciation', 'Penyusutan susulan aset lama': 'Overdue depreciation of a legacy asset',
  'Pelepasan aset (harga jual)': 'Asset disposal (sale value)', 'Pelepasan aset': 'Asset disposal', 'Mutasi stok': 'Stock movement', 'Perubahan mutasi stok': 'Stock movement edit',
  'Stok opname': 'Stock count', 'Transfer stok': 'Stock transfer', 'Produksi': 'Production', 'Perubahan produksi': 'Production edit',
  'Saldo awal': 'Opening balance', 'Tutup buku': 'Year-end closing', 'Pemindahan akun sistem': 'System account move',
  // Decisions and recurring templates
  'menyetujui': 'approved', 'menolak': 'rejected', 'meminta revisi': 'asked for a revision', 'mengembalikan': 'sent back', 'memutus': 'decided',
  'Pengajuan Pembayaran': 'payment request', 'pertanggungjawaban': 'an advance settlement', 'permintaan barang': 'a material request', 'servis kendaraan': 'a vehicle service', 'pajak kendaraan': 'a vehicle tax request',
  'Data Produksi': 'Production record', 'Ubah Data Produksi': 'Production record edit', 'Revisi Harga Invoice Pembelian': 'Purchase invoice price revision', 'Tutup Sisa Invoice Penjualan': 'Sales invoice balance close',
  'Tutup Sisa Surat Jalan': 'Delivery Order rest close', 'Stok Opname': 'Stock count',
  'Invoice Penjualan': 'Sales invoice', 'Invoice Pembelian': 'Purchase invoice', 'Retur Penjualan': 'Sales return', 'Retur Pembelian': 'Purchase return',
  'membuat template': 'created a template', 'mengubah template': 'changed a template', 'mematikan template': 'switched off a template',
  'harian': 'daily', 'mingguan': 'weekly', 'bulanan': 'monthly', 'triwulanan': 'quarterly', 'tahunan': 'yearly', 'berikutnya': 'next', 'tidak aktif': 'not active',
  // Controls (airaControlText.ts)
  'rekening bank di Invoice': 'bank account on invoices', 'rekening tujuan': 'destination account of', 'menjadi': 'to', 'kosong': 'empty', 'dikosongkan': 'emptied', 'diubah': 'changed',
  'tanpa nomor yang dikenali': 'without a recognised number', 'teks rekening diubah': 'account text changed', 'keterangannya diubah, nomornya tetap': 'its description changed, the number is the same',
  'ada angka lain yang berubah': 'other digits changed too', 'teksnya sangat panjang': 'the text is very long', 'memuat alamat atau tautan': 'contains an address or a link',
  'periksa teksnya di': 'check the text in', 'Pengaturan': 'Settings', 'pengajuannya': 'the request',
  'nilainya tidak tercatat di jejak audit': 'its value is not in the audit trail', 'nilai lama tidak tercatat': 'the old value was not recorded',
  'telepon': 'phone', 'awal tahun buku': 'start of the fiscal year', 'bahasa': 'language', 'batas tutup sisa': 'limit for closing balances', 'logo gelap': 'dark logo',
  'nama': 'name', 'alamat': 'address', 'catatan kaki Invoice penjualan': 'sales invoice footer', 'kolom tanda tangan Invoice penjualan': 'sales invoice signatures',
  'catatan kaki Invoice pembelian': 'purchase invoice footer', 'kolom tanda tangan Invoice pembelian': 'purchase invoice signatures', 'tampilan tanda tangan Invoice': 'display of invoice signatures',
  'di pengaturan perusahaan': 'in the company settings', 'pengaturan perusahaan diubah': 'company settings changed', 'pengaturan perusahaan disimpan, rekening bank di Invoice tetap': 'company settings saved, the bank account on invoices is the same',
  'memuat nomor': 'contains the number', 'memuat angka': 'contains digits', 'ada angka di nama bank atau pemilik': 'the bank or holder name contains digits', 'ada alamat atau tautan di nama bank atau pemilik': 'the bank or holder name contains an address or a link',
  'nama bank atau pemilik diubah, nomornya tetap': 'bank or holder name changed, the number is the same',
  'mulai': 'from', 'diputus': 'decided by', 'terbuka': 'open', 'Keputusan kelebihan bayar': 'Overpayment decision', 'Kunci periode': 'Period lock', 'kunci periode': 'period lock', 'kunci periode tidak berubah': 'period lock not changed',
  'tahun buku ditutup': 'fiscal year closed', 'tahun buku dibuka kembali': 'fiscal year reopened', 'akun sistem': 'system accounts', 'ke': 'to',
  'sisa saldo akun lama dipindahkan': 'rest of the old account moved', 'tidak ada sisa': 'nothing left',
  'aturan persetujuan dibuat': 'approval rule created', 'aturan persetujuan diubah': 'approval rule changed', 'aturan persetujuan dihapus': 'approval rule deleted',
  'saldo awal akun': 'opening balance of account', 'saldo awal': 'opening balance', 'saldo': 'balance', 'jurnal': 'journal',
  // Months
  'Mei': 'May', 'Agu': 'Aug', 'Okt': 'Oct', 'Des': 'Dec',
};

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORDS = new RegExp(`(?<![\\p{L}\\p{N}])(?:${Object.keys(PHRASES).sort((a, b) => b.length - a.length).map(escaped).join('|')})(?![\\p{L}\\p{N}])`, 'gu');

/** The words the server put in, longest first; links stay as they are. */
export const summaryInEnglish = (text: string): string => text.split('\n')
  .map((line) => (/^https?:\/\//.test(line) ? line : line.replace(WORDS, (words) => PHRASES[words])))
  .join('\n');
