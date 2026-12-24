// Words of cari_tool: which everyday words (id + en) mean the same thing, and which mean nothing.
// Left = the concept, right = the words for it ("a b" = two words, "|" separates). A word may stand for
// more than one concept (PO = order + purchase). Words come from the glossary, the registry, the texts of
// the screens and the requests in __tests__/fixtures/toolSearchRequests.ts, never from the held-out ones.

/**
 * What a tool does. Weighs differently from what it is about. The passive asks for the action ("invoice ini
 * dibatalkan"); after "sudah" or "yang" it is a state of the document and stands under SUBJECTS only.
 */
const ACTIONS: Record<string, string> = {
  create: 'create|buat|bikin|membuat|buatkan|add|tambah|menambah|tambahkan|new|baru|input|masukkan|record|catat|mencatat|mencatatkan|post|posting|memposting|generate',
  read: 'list|get|detail|rincian|daftar|lihat|melihat|show|tampilkan|cari|mencari|search|find|belum|berapa|siapa|mana|apa saja|see|view|how much|how many|what|who',
  check: 'check|cek|periksa|memeriksa|pemeriksaan|review|hc',
  export: 'export|ekspor|mengekspor',
  link: 'link|tautkan|menautkan',
  update: 'update|perubahan|changed|ubah|diubah|mengubah|edit|ganti|mengganti|perbarui|memperbarui|change',
  delete: 'delete|hapus|menghapus|dihapus|be deleted|remove|buang',
  cancel: 'cancel|batal|batalkan|membatalkan|pembatalan|void|dibatalkan|be cancelled',
  close: 'close|ditutup|be closed|tutup|menutup|penutupan|closing|tutup buku',
  reopen: 'reopen|buka|membuka',
  approve: 'approve|setujui|menyetujui|disetujui|be approved',
  reject: 'reject|tolak|menolak|ditolak|be rejected',
  send: 'send|kirim|kirimkan|mengirim|ship|deliver',
  match: 'match|cocokkan|mencocokkan|pencocokan',
  download: 'download|unduh|mengunduh|cetak|print',
  lock: 'lock|kunci|mengunci|dikunci|terkunci',
  submit: 'submit|ajukan|mengajukan',
  apply: 'apply|potong|memotong|pakai|memakai|terapkan|alokasikan',
  settle: 'settle|settlement|pertanggungjawaban|pertanggungjawabkan',
  adjust: 'adjust|adjustment|sesuaikan|menyesuaikan|penyesuaian',
  assign: 'assign|tunjuk|menunjuk|tugaskan|menugaskan|tetapkan',
  complete: 'complete|selesaikan|menyelesaikan|selesai',
  start: 'start|mulai|memulai',
  import: 'import|impor|mengimpor',
  upload: 'upload|unggah|mengunggah|lampirkan|melampirkan',
  revise: 'revise|revisi|merevisi|perbaiki|memperbaiki|mengoreksi|koreksi',
};

const SUBJECTS: Record<string, string> = {
  invoice: 'invoice|faktur|tagihan|bill|si|pi|menagih|ditagih|billed|invoiced',
  sales: 'sales|sale|penjualan|jual|menjual|dijual|so|si|sret|sales order',
  purchase: 'purchase|pembelian|beli|membeli|dibeli|belanja|buy|po|pi|pret',
  order: 'order|ordered|pesan|dipesan|memesan|pesanan|so|po',
  customer: 'customer|mitra|partner|pelanggan|pembeli|client|klien|party|cdep',
  supplier: 'supplier|mitra|partner|pemasok|vendor|party|vdep',
  payment: 'pay|payment|pengajuan dana|bayar|membayar|dibayar|pembayaran|pelunasan|lunas|lunasi|melunasi|payreq|reimburse|reimbursement',
  receive: 'receive|received|receipt|terima|menerima|diterima|penerimaan|penerimaannya|datang|gr|stt|bpb',
  unpaid: 'unpaid|outstanding|belum bayar|belum dibayar|belum lunas|bersisa|terutang',
  receivable: 'receivable|piutang|ar',
  payable: 'payable|hutang|utang|ap',
  due: 'due|habis|kedaluwarsa|expired|expiring|jatuh tempo|overdue|terlambat|telat|late',
  goods: 'goods|item|barang|produk|product|sku|bahan baku|raw material|gr|stt|bpb|gmr',
  stock: 'stock|stok|persediaan|inventory|inv|stf|opn',
  warehouse: 'warehouse|gudang|wh',
  delivery_note: 'surat jalan|sj|do|delivery order|delivery note',
  temporary_note: 'nota sementara|temporary delivery note|tdn',
  quotation: 'quotation|quote|penawaran|quot|penawaran harga',
  inquiry: 'inquiry|inq',
  return: 'return|returned|retur|back|pengembalian|dikembalikan|kembalikan|mengembalikan|sret|pret',
  transfer: 'transfer|pindahkan|memindahkan|pemindahan|pindah|move|stf',
  count: 'opname|counted|stock count|stocktake|hitung fisik|hitungan fisik|opn',
  office_stock: 'gi|inventaris|alat tulis|atk|barang umum',
  reorder: 'reorder|pesan ulang|langganan',
  movement: 'movement|gerakan|mov|pergerakan|mutasi|keluar masuk|masuk keluar',
  stock_card: 'stock card|kartu stok',
  production: 'production|produksi|prod|hasil produksi|data produksi|production run',
  run: 'run|hasil produksi|data produksi|production run',
  oee: 'oee|downtime|quality|efisiensi|efficiency|effectiveness',
  machine: 'machine|mesin|mach',
  maintenance: 'maintenance|repair|fix|rusak|preventif|preventive|servis|service|perawatan|pemeliharaan|perbaikan|gm|work order|wo',
  schedule: 'schedule|jadwal',
  vehicle: 'vehicle|kendaraan|mobil|truk|armada|fleet|veh',
  fuel: 'fuel|bbm|bensin|solar',
  building: 'building|gedung|bangunan|bld',
  equipment: 'equipment|peralatan|eqp',
  asset: 'asset|jual aset|menjual aset|aset|aktiva|fa|eambill',
  depreciation: 'depreciation|depreciate|penyusutan|depresiasi|menyusutkan',
  journal: 'journal|jurnal|je',
  account: 'account|akun|coa',
  fiscal_year: 'fiscal year|tahun buku|tutup buku|fy',
  period: 'period|periode|pembukuan',
  profit_loss: 'profit loss|profit and loss|laba rugi|income statement',
  profit: 'profit|laba|untung|keuntungan|margin|profitability|profitabilitas',
  balance_sheet: 'balance sheet|neraca|aset dan kewajiban',
  trial_balance: 'trial balance|neraca saldo',
  balance: 'balance|saldo|position|posisi',
  bank_account: 'nomor rekening|rekening bank|bank account',
  cash: 'cash|bank account|kas|bank|rekening|cash flow|arus kas',
  cash_flow: 'cash flow|arus kas',
  ledger: 'ledger|buku besar',
  reconciliation: 'reconciliation|reconcile|rekonsiliasi|recon|rekening koran|bank statement|statement',
  cogs: 'cogs|hpp|harga pokok|harga pokok penjualan|harga pokok produksi',
  price: 'price|harga|tarif',
  tax: 'tax|pajak|ppn|pph|vat|stnk|kir',
  advance: 'advance|uang muka|kasbon|deposit|down payment|dp|cdep|vdep',
  guarantee: 'guarantee|jaminan|uang jaminan|pg',
  request: 'request|minta|diminta|pengajuan|pengajuan dana|ajukan|mengajukan|permintaan|payreq|appr|gmr|reimburse|reimbursement',
  approval: 'approval|persetujuan|appr|approve|setujui|menyetujui|perlu saya setujui|perlu disetujui',
  approved: 'approved|disetujui|sudah disetujui|yang disetujui',
  rejected: 'rejected|ditolak|sudah ditolak|yang ditolak',
  cancelled: 'cancelled|deleted|dibatalkan|sudah dibatalkan|yang dibatalkan|sudah dihapus|yang dihapus',
  closed: 'closed|sudah ditutup|yang ditutup',
  sent: 'sent|delivered|terkirim|dikirim',
  pending: 'pending|open|waiting|awaiting|menunggu|belum selesai|perlu saya setujui|perlu disetujui',
  recurring: 'recurring|berulang|rutin|rec',
  report: 'report|laporan|rpt',
  attachment: 'attachment|berkas|foto|file|photo|scan|lampiran|att',
  document: 'document|sertifikat|certificate|izin|gd|dokumen|doc',
  phone: 'telepon|phone|nomor telepon|no hp',
  contact: 'contact|kontak|dihubungi',
  audit: 'audit|jejak audit|audit trail',
  refund: 'refund|kembalikan|mengembalikan|dikembalikan|pengembalian',
  settings: 'settings|setting|config|pengaturan|setelan|konfigurasi',
  company: 'company|perusahaan',
  category: 'category|cat|kategori',
  location: 'location|lokasi',
  branch: 'branch|cabang',
  cost_center: 'cost center|cc|pusat biaya',
  cost: 'cost|expense|pengeluaran|biaya|beban',
  service_item: 'jasa|layanan|svc',
  rental: 'rental|lease|sewa',
  insurance: 'insurance|asuransi',
  incident: 'incident|insiden|kecelakaan',
  inspection: 'inspection|inspeksi',
  calibration: 'calibration|kalibrasi',
  oil: 'oil|oli',
  tire: 'tire|ban',
  driver: 'driver|supir|sopir|pengemudi',
  parts: 'parts|spare part|sparepart|suku cadang',
  dispose: 'dispose|pelepasan|melepas|jual aset|menjual aset',
  aging: 'aging|umur',
  performance: 'performance|kinerja|tepat waktu|ketepatan',
  low: 'low|habis|out of stock|rendah|minimum|menipis',
  negative: 'negative|minus|negatif',
  top: 'top|most|teratas|terbesar|paling besar|terlaris',
  dashboard: 'dashboard|dash|dasbor',
  summary: 'summary|ringkasan|rekap',
  revenue: 'revenue|pendapatan|omzet',
  liability: 'liability|liabilities|liabilitas|kewajiban',
  rule: 'rule|aturan',
  process: 'process|proc|proses',
  trend: 'trend|tren',
  daily: 'daily|harian',
  monthly: 'monthly|bulanan',
  history: 'history|riwayat',
  chat: 'chat|tanya|obrolan|percakapan',
  followup: 'followup|hubungi|menghubungi|ditindaklanjuti|follow up|tindak lanjut',
  activity: 'activity|aktivitas|kunjungan',
  duplicate: 'duplicate|duplikat|kembar|similar|mirip',
  remainder: 'remainder|remaining|sisa',
  opening: 'opening|saldo awal',
  user: 'user|pengguna',
  notification: 'notification|pemberitahuan|notifikasi|notif',
  employee: 'employee|karyawan|kasbon|pegawai|staf',
};

/**
 * What a concept also stands for. The side of the business of a party: a bill of a supplier is a purchase
 * invoice. And a posted document has no delete tool: it is removed by cancelling it.
 */
export const IMPLIED: Readonly<Record<string, string>> = { supplier: 'purchase', customer: 'sales', delete: 'cancel' };

/** Words that carry no meaning for the search, in both languages. */
const STOP_WORDS =
  'yang|dan|atau|di|ke|dari|untuk|pada|dengan|oleh|per|ini|itu|nya|saja|sudah|akan|mau|ingin|tolong|mohon|bisa|dapat|perlu|harus|saya|kami|kita|anda|ada|adalah|sebagai|' +
  'masih|lagi|juga|agar|supaya|semua|tiap|setiap|satu|a|b|' +
  'sekarang|hari|minggu|bulan|tahun|tanggal|akhir|awal|besok|lalu|depan|today|yesterday|week|month|year|now|last|this|' +
  'the|an|of|to|for|from|in|on|at|by|and|or|with|is|was|be|do we|do i|do you|we|i|you|my|our|have|has|please|can|all|me|it';

const split = (s: string) => s.split('|').filter(Boolean);

function wordMap(): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [concept, words] of [...Object.entries(ACTIONS), ...Object.entries(SUBJECTS)]) {
    for (const w of split(words)) map.set(w, [...new Set([...(map.get(w) ?? []), concept])]);
  }
  return map;
}

export const CONCEPTS_OF_WORD: ReadonlyMap<string, string[]> = wordMap();
export const ACTION_CONCEPTS: ReadonlySet<string> = new Set(Object.keys(ACTIONS));
export const STOP: ReadonlySet<string> = new Set(split(STOP_WORDS));
