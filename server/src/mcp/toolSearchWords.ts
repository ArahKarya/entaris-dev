// Words of cari_tool: which everyday words (id + en) mean the same thing, and which mean nothing.
// Left = the concept, right = the words for it ("a b" = two words, "|" separates). Write the bare form:
// toolSearchText.ts takes off affixes ("batalkan", "dibatalkan", "batalin" -> "batal") and repairs typos.
// A word may stand for more than one concept (PO = order + purchase). What a single tool is asked for in
// words that its name lacks stands in toolSearchHints.ts.

/** What a tool does. Weighs differently from what it is about. */
const ACTIONS: Record<string, string> = {
  create: 'create|buat|bikin|add|tambah|new|baru|input|masukkan|masukin|record|catat|post|generate|daftarkan|daftarin|enter|register|simpan|insert|terbitkan|issue|make|raise|tulis|entri|entry|ketik|terbit|write|siapkan|open a|set up|pendaftaran|mendaftar|lapor|isi bensin|isi solar|isi bbm|simpan dulu|catat sementara|simpan sementara|input dulu',
  read: 'list|get|detail|rinci|daftar|lihat|liat|show|tampil|cari|search|find|belum|siapa|mana|apa|kapan|see|view|how much|how many|what|which|who|when|cek|check|status|pantau|info|look up|isi|kenapa|pernah|tahu|tanya|tunjukkan|tunjukin|tau|bandingkan|compare|how|where|display|tell me|give me|intip|kasih tahu|ada yang|ada yang perlu|ada yang harus|harus saya setuju',
  check: 'check|cek|periksa|review|hc',
  export: 'export|ekspor',
  link: 'link|taut|sambung|hubungkan|sambungkan|kaitkan',
  update: 'update|ubah|edit|ganti|perbarui|change|betul|rename|perpanjang|extend|set|nonaktif|matikan|aktif|pasang|rubah|benar|bener|modify|correct|tukar|adjust|tambahin|revisi|koreksi|revise|perbaiki|diperbaiki|memperbaiki|benahi|naikkan|naikin|dinaikkan|turunkan|turunin|diturunkan|isi saldo awal|henti|stop|pindah alamat|utak atik|otak atik|hitung ulang',
  delete: 'delete|hapus|remove|buang|bersihkan|copot|hilangkan|coret|singkirkan|musnahkan|keluarkan daftar|keluarkan inventaris|take off|get rid|drop',
  cancel: 'cancel|batal|void|urung|tidak jadi|cabut|undo|reverse|revert',
  close: 'close|tutup|akhiri|stop|henti|tutup buku|tutup tahun',
  reopen: 'reopen|buka|unlock',
  approve: 'approve|setuju|acc|accept|sahkan|izinkan|otorisasi|loloskan|deal|sepakat|oke|ok|agree|agreed|harga cocok|cocok harga|jadi ambil|jadi beli|tanda tangan|said yes|say yes|terima penawaran|accepted',
  reject: 'reject|tolak|decline|kemahalan|terlalu mahal|kalah|pilih lain|turned down|turn down|refuse|menampik|keberatan|tidak setuju|tidak izinkan|tidak acc|tidak deal|tidak sepakat|too expensive|mundur|said no|say no|tempat lain|kompetitor|saingan|competitor',
  send: 'send|kirim|ship|deliver|antar|serahkan',
  match: 'match|cocok',
  download: 'download|unduh|cetak|print|pdf',
  lock: 'lock|kunci|tutup bulan|tutup periode',
  submit: 'submit|aju|usul|lanjut proses',
  apply: 'apply|potong|pakai|terap|alokasi|gunakan|offset|kompensasi|use',
  settle: 'settle|settlement|pertanggungjawaban|pertanggungjawabkan|lpj',
  adjust: 'adjust|adjustment|sesuai|selaras|koreksi|barang susut|stok susut',
  assign: 'assign|tunjuk|tugas|tetapkan|menetapkan',
  complete: 'complete|selesai|finish|beres|rampung|kelar|tuntas|done|final|finalisasi',
  start: 'start|mulai',
  import: 'import|impor',
  upload: 'upload|unggah|lampirkan|attach|tempel|simpan foto|simpan file|simpan bukti|save file|save photo|pasang bukti|pasang foto|pasang nota|taruh foto|taruh bukti|tambah foto|tambah bukti|add photo',
  revise: 'revise|revisi|koreksi|revision|perbaiki|diperbaiki|memperbaiki|benahi|lengkapi|dilengkapi',
};

const SUBJECTS: Record<string, string> = {
  invoice: 'invoice|inv|invois|faktur|tagih|bill|si|pi|nota|bon',
  sales: 'sales|sale|jual|sell|sold|so|si|sret|sales order|penjualan|order masuk|pesanan masuk',
  purchase: 'purchase|beli|belanja|buy|bought|po|pi|pret|kulakan|pengadaan|procurement|pembelian|purchase order',
  order: 'order|pesan|so|po|order masuk|pesanan masuk|sales order|purchase order',
  customer: 'customer|cust|mitra|partner|pelanggan|langganan|pembeli|client|klien|party|cdep|buyer|konsumen|crm|agen|reseller',
  supplier: 'supplier|suplier|mitra|partner|pemasok|vendor|party|vdep|petani|distributor|penyuplai',
  payment: 'pay|payment|paid|pengajuan dana|bayar|pelunasan|lunas|payreq|reimburse|reimbursement|kwitansi|kuitansi|cicil|setor|tarik|angsur|pindah buku|cair|ganti uang|uang ganti|talang|nalangin|talangan|uang sendiri|uang pribadi|own money|out of pocket|minta ganti',
  receive: 'receive|receipt|terima|datang|gr|stt|bpb|arrive|arrival|barang masuk|sudah sampai|tiba|masuk|came in|sampai di gudang|incoming',
  unpaid: 'unpaid|outstanding|belum bayar|belum lunas|sisa tagihan|utang|owe|nunggak|tunggakan|macet|belum tagih|not paid|never paid|owes|owed',
  unbilled: 'unbilled|uninvoiced|belum tagih|belum invoice|belum faktur|belum buat invoice|not invoiced|not billed|without invoice',
  receivable: 'receivable|piutang|ar|owe us|owes us',
  payable: 'payable|hutang|utang|ap|we owe|do we owe',
  due: 'due|kedaluwarsa|kadaluarsa|kadaluwarsa|expiring|expire|jatuh tempo|overdue|lambat|telat|late|lewat tempo|tempo|mau habis|mau mati|masa berlaku|masih berlaku|kapan bayar|harus perpanjang|perlu perpanjang',
  goods: 'goods|item|barang|produk|product|sku|bahan|bahan baku|raw material|material|beras|gabah|padi|gula|tepung|pupuk|jagung|kedelai|minyak|karung|sak|ton|kilo|kg|kuintal|dus|pcs|liter|unit|bags|rim|stuff|barang susut|stok susut',
  stock: 'stock|stok|sedia|inventory|kartu stok|barang susut|stok susut',
  warehouse: 'warehouse|gudang|wh',
  delivery_note: 'surat jalan|sj|do|delivery order|delivery note|delivery|shipment|pengiriman|ekspedisi|kiriman',
  temporary_note: 'nota sementara|surat jalan sementara|sjs|temporary delivery note|tdn|sementara',
  draft: 'draft|simpan dulu|catat sementara|simpan sementara|input dulu|jangan post|belum post|tanpa post|without post|not post|belum final',
  quotation: 'deal|kemahalan|harga cocok|cocok harga|jadi ambil|offer|quotation|quote|penawaran|quot|penawaran harga|tawar|tempat lain|kompetitor|saingan|competitor',
  inquiry: 'inquiry|inq|prospek|calon pelanggan|calon customer|calon pembeli|lead|prospect|tanya harga',
  proforma: 'proforma|pro forma|invoice dp|tagihan dp|invoice uang muka|tagihan uang muka',
  return: 'return|retur|kembali|sent back|back|sret|pret|balik',
  transfer: 'transfer|pindah|move|stf|antar gudang|geser|oper|alih',
  count: 'opname|stock count|stocktake|stock opname|stok opname|hitung stok|cek fisik|opn|counted|fisik|hitung|hitung barang',
  office_stock: 'gi|inventaris|alat tulis|atk|barang umum|perlengkapan kantor|office supplies|kertas|tinta|barang inventaris|alat kantor|invcat|inventaris kantor',
  reorder: 'reorder|pesan ulang|order lagi|beli lagi|lama tidak order|lama tidak pesan|lama tidak beli|jarang order|jarang beli|jarang pesan',
  movement: 'movement|gerak|mov|mutasi|keluar masuk|masuk keluar|barang masuk|barang keluar|ambil|keluarkan|basah|busuk|lapuk|tumpah|tercecer|terbakar|spoiled|damaged goods',
  stock_card: 'stock card|kartu stok',
  production: 'production|produksi|prod|hasil produksi|data produksi|giling|pabrik|dihasilkan|menghasilkan|olah|produced|output|hasil giling|hasil olah',
  run: 'run|hasil produksi|data produksi|hasil giling|hasil olah',
  oee: 'oee|downtime|efisiensi|efficiency|effectiveness|efektivitas|breakdown mesin|mesin mati|berhenti',
  yield: 'yield|rendemen',
  machine: 'machine|mesin|mach|mesin macet|mesin mati',
  maintenance: 'maintenance|repair|fix|rusak|kerusakan|preventif|preventive|servis|service|rawat|pemeliharaan|perbaikan|gm|work order|wo|bengkel|teknisi|technician|bocor|mogok|broken|machine down|mesin macet|mesin mati|perbaiki|diperbaiki|memperbaiki|benahi',
  work_order: 'wo|work order',
  schedule: 'schedule|jadwal',
  vehicle: 'vehicle|kendaraan|mobil|truk|truck|motor|car|armada|fleet|veh|pikap|pickup|avanza|sepeda motor|forklift|plat|nopol|bpkb|stnk|kir',
  fuel: 'fuel|bbm|bensin|solar|pertalite|petrol|diesel|isi bensin|isi solar|isi bbm',
  building: 'building|gedung|bangunan|bld|ruko',
  equipment: 'equipment|peralatan|alat ukur|timbangan|eqp',
  asset: 'asset|aset|aktiva|fa|eambill|harta|laptop|komputer|genset|kekayaan|ac|printer|furniture|meja|kursi|barang modal|inventaris kantor|nilai buku|book value|fixed asset|fixed assets|penjualan aset|pelepasan aset|asset sale|sell asset|sale of asset',
  depreciation: 'depreciation|depreciate|susut|depresiasi',
  journal: 'journal|jurnal|je|jv',
  account: 'account|akun|coa|chart of accounts|perkiraan|sysacct',
  fiscal_year: 'fiscal year|tahun buku|tutup buku|tutup tahun|fy|financial year|year end|buku tahun',
  period: 'period|periode|pembukuan|tutup bulan|tutup periode',
  profit_loss: 'profit loss|laba rugi|rugi laba|untung rugi|income statement',
  profit: 'profit|laba|untung|margin|profitability|profitabilitas|cuan',
  balance_sheet: 'balance sheet|neraca|aset dan kewajiban|kekayaan|ekuitas|equity|harta|posisi keuangan',
  trial_balance: 'trial balance|neraca saldo|neraca lajur|neraca percobaan',
  balance: 'balance|saldo|position|posisi',
  bank_account: 'nomor rekening|no rekening|rekening bank|bank account',
  cash: 'cash|bank account|kas|bank|rekening|cash flow|arus kas|uang|money|duit|dana|aliran kas|aliran uang|alur kas',
  cash_flow: 'cash flow|arus kas|uang masuk|uang keluar|kas masuk|kas keluar|aliran kas|aliran uang|alur kas',
  cash_book: 'buku kas|cash book|kas kecil|petty cash',
  ledger: 'ledger|buku besar',
  reconciliation: 'reconciliation|reconcile|rekonsiliasi|rekon|recon|rekening koran|mutasi bank|bank statement|statement|koran',
  cogs: 'cogs|hpp|harga pokok|harga pokok penjualan|harga pokok produksi|modal|cost of goods|cost goods',
  price: 'price|harga|tarif',
  tax: 'tax|pajak|ppn|pph|vat|stnk|kir|masukan|keluaran',
  tax_id: 'npwp|nomor pajak',
  advance: 'advance|uang muka|kasbon|deposit|down payment|dp|cdep|vdep|panjar|persekot|prepayment|titip|uang titipan|bawa uang|pegang uang|uang kantor',
  guarantee: 'guarantee|jaminan|uang jaminan|pg|retensi|bond',
  request: 'request|minta|pengajuan|pengajuan dana|aju|permintaan|payreq|appr|gmr|reimburse|reimbursement|klaim|claim|payreqtype|ganti uang|uang ganti|talang|nalangin|talangan|uang sendiri|uang pribadi|own money|out of pocket|minta ganti',
  approval: 'approval|persetujuan|appr|approve|setuju|perlu saya setuju|acc|perlu setuju|harus setuju|perlu acc|harus acc|perlu saya acc|harus saya acc|need my approval|needs approval|harus saya setuju|batas setuju|batas acc',
  travel: 'travel|perjalanan dinas|dinas|perdin|trip',
  recurring: 'recurring|berulang|rutin|rec|otomatis|tiap bulan|setiap bulan|automatically|every month|berkala',
  report: 'report|laporan|rpt|lapor',
  attachment: 'attachment|berkas|foto|file|photo|scan|lampiran|att|bukti|gambar|image|simpan foto|simpan file|simpan bukti|save file|save photo|pasang bukti|pasang foto|pasang nota|taruh foto|taruh bukti|tambah foto|tambah bukti|add photo',
  document: 'document|sertifikat|certificate|izin|perizinan|legalitas|legal|gd|dokumen|doc|permit|license|licence|siup|nib|akta|akte|izin usaha|doctype|bpkb',
  phone: 'telepon|phone|nomor telepon|no hp|no wa|nomor hp|telpon|wa|whatsapp|hp|telfon|telp|tlp|nomor telpon',
  contact: 'contact|kontak|hubungi|pic|telepon|phone|nomor telepon|no hp|no wa|nomor hp|telpon|wa|whatsapp|hp|telfon|telp|tlp',
  audit: 'audit|audit trail|jejak|log perubahan|riwayat perubahan|log aktivitas|aktivitas pengguna|activity log|histori perubahan|changelog|terakhir diubah|terakhir diedit|last changed|last modified|last edited',
  refund: 'refund|kembali|balik|uang kembali|money back',
  settings: 'settings|setting|config|pengaturan|setelan|atur|konfigurasi|configuration|sysacct',
  company: 'company|perusahaan',
  category: 'category|cat|kategori|per jenis|jenis|payreqtype|invcat|doctype',
  breakdown: 'breakdown|by category|per kategori|per jenis|pembagian|porsi',
  location: 'location|lokasi',
  branch: 'branch|cabang',
  cost_center: 'cost center|cc|pusat biaya',
  cost: 'cost|expense|pengeluaran|biaya|beban|ongkos|spending|spend|spent|operasional',
  service_item: 'jasa|layanan|svc|services',
  rental: 'rental|lease|sewa|kontrak|rent',
  insurance: 'insurance|asuransi|polis',
  incident: 'incident|insiden|kecelakaan|accident|tabrakan|nabrak|celaka',
  inspection: 'inspection|inspeksi|periksa|pemeriksaan',
  calibration: 'calibration|kalibrasi',
  oil: 'oil|oli',
  tire: 'tire|tyre|ban',
  driver: 'driver|supir|sopir|pengemudi',
  parts: 'parts|spare part|sparepart|suku cadang|onderdil|gmr',
  dispose: 'dispose|lepas|jual aset|penjualan aset|pelepasan aset|asset sale|sell asset|sale of asset|keluarkan dari pembukuan|hapus buku|hapuskan aset|write off|sudah laku|scrap|scrapped|written off|hibah|donasi|donate|donated',
  aging: 'aging|umur|macet',
  performance: 'performance|kinerja|tepat waktu|ketepatan|performa|on time|sering telat|sering terlambat',
  low: 'low|habis|out of stock|rendah|minimum|tipis|kurang|hampir habis|mau habis|kosong|restock|running out|run out|mepet|sedikit|tinggal sedikit|sisa sedikit|hampir kosong',
  negative: 'negative|minus|negatif',
  top: 'top|most|teratas|besar|biggest|largest|best|laris|laku|paling sering|banyak|terbaik|best selling|best seller|boros|setia|loyal',
  dashboard: 'dashboard|dash|dasbor',
  summary: 'summary|ringkas|rekap|total|jumlah|ikhtisar|statistik|stats',
  revenue: 'revenue|pendapatan|omzet|omset|turnover|pemasukan|income',
  liability: 'liability|liabilities|liabilitas|kewajiban',
  ratio: 'ratio|rasio|likuiditas|solvabilitas',
  as_of: 'per tanggal|as of|pada tanggal|posisi tanggal',
  business: 'bisnis|usaha|business',
  preview: 'preview|pratinjau|simulasi|sebelum simpan|hitung dulu|cek dulu',
  value: 'value|nilai|worth|nilai buku',
  financials: 'laporan keuangan|kondisi keuangan|kesehatan keuangan|ringkasan keuangan|keadaan keuangan|rasio keuangan|financial statements|financial condition|financial health|posisi keuangan|keuangan|finance|finances|financial|financials',
  condition: 'condition|kondisi|keadaan',
  address: 'alamat|address|pindah alamat',
  rule: 'rule|aturan|ambang|wewenang|batas setuju|batas acc|limit',
  process: 'process|proc|proses|resep',
  trend: 'trend|tren|grafik|chart|perkembangan|naik|turun|bandingkan|dibanding|perbandingan|compare|versus',
  bulk: 'bulk|massal',
  daily: 'daily|harian|kegiatan hari ini',
  monthly: 'monthly|bulanan|per bulan',
  history: 'history|riwayat|histori',
  chat: 'chat|obrolan|percakapan|aira|ngobrol|asisten|assistant',
  followup: 'followup|tindak|follow up|tindak lanjut|ditindaklanjuti|hubungi|janji|ketemu|appointment|remind|bertemu|ditelepon|ditelpon',
  activity: 'activity|aktivitas|kunjung|visit|telepon|call|ketemu|meeting|bertemu|ditelepon|ditelpon',
  duplicate: 'duplicate|duplikat|kembar|similar|mirip|dobel|double|ganda|sama persis|datanya sama|data sama|ada dua|dua kali|double entry|twice',
  remainder: 'remainder|remaining|sisa|tinggal|sisa tagihan|kurang bayar',
  opening: 'opening|saldo awal|isi saldo awal',
  user: 'user|pengguna|sales kita|tim sales|sales person|salesman|salesperson|daftar sales',
  notification: 'notification|pemberitahuan|notifikasi|notif|peringatan|alert|pengingat|reminder',
  employee: 'employee|karyawan|kasbon|pegawai|staf|pegang|bawa|staff|bawa uang|pegang uang',
  batch: 'batch|lot',
  difference: 'beda|selisih|tidak sama|tidak cocok|tidak balance|tidak seimbang|mismatch|discrepancy|difference|not match|tidak klop',
  single: 'get|detail|rinci|isi|nomor|number',
  mistake: 'salah|keliru|wrong|incorrect|mistake|salah input|salah ketik|salah catat|salah isi|salah tulis|salah buat',
  approved: 'approved|siap dibayar|sudah acc',
  rejected: 'rejected',
  cancelled: 'cancelled|canceled',
  closed: 'closed',
  sent: 'sent|delivered',
  pending: 'pending|open|waiting|awaiting|tunggu|belum selesai|antre|antri|perlu saya setuju|terbuka|ada yang perlu|ada yang harus|perlu setuju|harus setuju|perlu acc|harus acc|perlu saya acc|harus saya acc|need my approval|needs approval|harus saya setuju',
};

/** What a request about the past or a state means: "yang sudah dibatalkan" asks which ones, not to cancel one. */
export const STATE_OF_ACTION: Readonly<Record<string, string>> = {
  approve: 'approved', reject: 'rejected', cancel: 'cancelled', delete: 'cancelled', close: 'closed', send: 'sent', lock: 'lock',
};

/**
 * What a concept also stands for. The side of the business of a party: a bill of a supplier is a purchase
 * invoice. And a posted document has no delete tool: it is removed by cancelling it.
 */
export const IMPLIED: Readonly<Record<string, string>> = { supplier: 'purchase', customer: 'sales', delete: 'cancel' };

/**
 * Corners of the application that people name when they mean them. A tool about one of these comes after
 * the everyday one when the request does not: "barang baru" is the stock item, not the office supplies.
 */
export const NICHE: ReadonlySet<string> = new Set([
  'office_stock', 'vehicle', 'building', 'equipment', 'temporary_note', 'proforma', 'refund', 'advance', 'settle', 'travel', 'guarantee',
  'cost_center', 'location', 'branch', 'category', 'settings', 'rule', 'account', 'recurring', 'calibration', 'insurance', 'service_item',
  'incident', 'inspection', 'rental', 'oil', 'tire', 'fuel', 'cash_book', 'parts', 'chat', 'opening',
]);

/** A period without a task asks to see something: "pengajuan saya bulan ini". */
export const TIME: ReadonlySet<string> = new Set('hari|minggu|bulan|tahun|kemarin|today|yesterday|week|month|year'.split('|'));

export const MONTHS: ReadonlySet<string> = new Set(
  ('januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember|' +
  'january|february|march|may|june|july|august|october|december').split('|'),
);

/** "8 ton", "2 juta": without a question, an amount is something that happened and must be recorded. */
export const AMOUNT = /\d\s*(?:tons?|kg|kilo|kuintal|karung|sak|dus|pcs|unit|lembar|liter|rim|buah|bags?|juta|jt|ribu|rb|miliar|million)\b/;
/** What lies ahead is not there to look at yet. */
export const AHEAD: ReadonlySet<string> = new Set(['besok', 'lusa', 'depan', 'nanti', 'tomorrow', 'next']);

/** Chat spelling of the few small words that matter. */
const CHAT = 'yg=yang|blm=belum|blum=belum|belom=belum|udah=sudah|udh=sudah|sdh=sudah|dah=sudah|telah=sudah|brp=berapa|' +
  'gak=tidak|ga=tidak|nggak=tidak|enggak=tidak|gk=tidak|tdk=tidak|tak=tidak|batal2=batal|byr=bayar|pake=pakai|brg=barang|tgl=tanggal|bln=bulan|thn=tahun|' +
  'tgh=tagih|plg=pelanggan|krm=kirim|trf=transfer|tf=transfer|jth=jatuh|liatin=lihat|nunggu=tunggu|nyari=cari|nagih=tagih|nyetok=stok|ngirim=kirim|mines=minus';

/** Words that carry no meaning for the search, in both languages. */
const STOP_WORDS =
  'dari daftar|di daftar|ke daftar|from the list|off the list|yang|dan|atau|di|ke|dari|untuk|utk|buat apa|pada|dengan|dgn|oleh|per|ini|itu|tersebut|nya|saja|aja|sudah|akan|mau|ingin|pengen|pingin|tolong|tlg|mohon|bisa|dapat|perlu|harus|saya|aku|gue|kami|kita|anda|ada|adalah|sebagai|' +
  'masih|lagi|juga|agar|supaya|biar|semua|tiap|setiap|satu|a|b|no|tidak|jangan|dong|ya|yuk|nih|deh|sih|kok|pak|bu|bos|mas|mbak|pt|cv|toko|tuh|coba|jadi|karena|kalau|kalo|lebih|tapi|orang|punya|waktu|terus|langsung|' +
  'terlanjur|surat|dulu|yaitu|paling|sekali|banget|bagaimana|gimana|cara|apakah|apa ya|keluar|atas|nama|wants|' +
  'sekarang|hari|minggu|bulan|tahun|tanggal|akhir|awal|besok|lalu|depan|kemarin|tadi|nanti|barusan|terakhir|selama|sejak|sampai|today|yesterday|tomorrow|week|month|year|now|last|this|next|' +
  'the|an|of|to|for|from|in|on|at|by|and|or|with|is|are|was|were|be|do we|do i|do you|does|did|we|i|you|my|our|us|have|has|had|please|can|could|all|any|me|it|its|that|there|been|still|not|need|want|let|help|between|' +
  'sebelum|sebelumnya|berlaku|berlakunya|dilakukan|melakukan|lakukan|perlakuan|terbaru|pembaruan|termasuk|sebesar|saling|bawaan|tetap|tetapi|baik|sebaiknya|sebenarnya|diproses|memproses|processed|processing|accounting|hasil|yet|' +
  'must|should|would|will|up|out|into|per month';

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
export const SUBJECT_CONCEPTS: ReadonlySet<string> = new Set(Object.keys(SUBJECTS));
export const STOP: ReadonlySet<string> = new Set([...split(STOP_WORDS), ...MONTHS]);
export const CHAT_SPELLING: ReadonlyMap<string, string> = new Map(split(CHAT).map((p) => p.split('=') as [string, string]));
