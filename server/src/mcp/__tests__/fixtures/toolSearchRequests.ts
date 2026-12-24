// Everyday requests for cari_tool, written before the ranking was changed. `tools` lists every tool
// that would do the job; one of them in the first five results counts as found.

export interface SearchRequest {
  query: string;
  tools: string[];
}

/** Five searches that went wrong with the old ranking: the right tool came 25th to 48th, or not at all. */
export const KNOWN_MISSES: SearchRequest[] = [
  { query: 'invoice penjualan', tools: ['si_create'] },
  { query: 'buat faktur penjualan', tools: ['si_create'] },
  { query: 'bayar supplier', tools: ['pay_record'] },
  { query: 'tagihan pemasok', tools: ['pi_create'] },
  { query: 'tambah supplier baru', tools: ['party_create'] },
];

/** Requests the ranking may be tuned on. */
export const TUNING_REQUESTS: SearchRequest[] = [
  ...KNOWN_MISSES,
  { query: 'bikin penawaran harga untuk customer baru', tools: ['quot_create'] },
  { query: 'buat sales order', tools: ['so_create'] },
  { query: 'kirim barang ke pelanggan, buatkan surat jalan', tools: ['so_generate_do', 'do_create'] },
  { query: 'barang dari supplier sudah datang, catat penerimaannya', tools: ['gr_create'] },
  { query: 'pesan bahan baku ke pemasok', tools: ['po_create'] },
  { query: 'berapa stok beras sekarang', tools: ['inv_items_list', 'wh_stock_snapshot'] },
  { query: 'pindahkan stok dari gudang A ke gudang B', tools: ['stf_create'] },
  { query: 'input hasil hitung fisik gudang', tools: ['opn_create'] },
  { query: 'siapa saja yang belum bayar', tools: ['rpt_aging', 'get_receivable_schedule', 'rpt_dash_overdue'] },
  { query: 'hutang yang jatuh tempo minggu ini', tools: ['get_payable_schedule', 'rpt_dash_upcoming_due'] },
  { query: 'laba rugi bulan ini', tools: ['rpt_profit_loss'] },
  { query: 'neraca per akhir bulan', tools: ['rpt_balance_sheet'] },
  { query: 'saldo bank hari ini', tools: ['get_cash_position'] },
  { query: 'batalkan invoice penjualan yang salah', tools: ['si_cancel'] },
  { query: 'setujui pengajuan yang menunggu', tools: ['appr_approve', 'payreq_approve'] },
  { query: 'apa saja yang perlu saya setujui', tools: ['appr_requests_list', 'payreq_list'] },
  { query: 'buat jurnal penyesuaian', tools: ['je_create'] },
  { query: 'terima pembayaran customer', tools: ['pay_record'] },
  { query: 'cari nomor telepon pelanggan', tools: ['party_search', 'party_get', 'crm_contact_list'] },
  { query: 'barang dikembalikan oleh customer', tools: ['sret_create'] },
  { query: 'siapa yang masih pegang kasbon', tools: ['payreq_advances_ledger', 'payreq_advances_summary'] },
  { query: 'ajukan reimburse bensin', tools: ['payreq_create'] },
  { query: 'cocokkan rekening koran', tools: ['recon_match', 'recon_create'] },
  { query: 'posting penyusutan aset bulan ini', tools: ['fa_depreciate_bulk'] },
  { query: 'beli laptop kantor, masukkan ke daftar aset', tools: ['fa_create'] },
  { query: 'jadwal servis mesin', tools: ['gm_schedules', 'gm_schedule_create'] },
  { query: 'pajak kendaraan yang mau habis', tools: ['ga_veh_fleet', 'ga_veh_fleet_summary', 'ga_veh_taxes'] },
  { query: 'unduh PDF invoice', tools: ['doc_pdf_get'] },
  { query: 'create a purchase order', tools: ['po_create'] },
  { query: 'record a customer payment', tools: ['pay_record'] },
  { query: 'how much stock do we have', tools: ['inv_items_list', 'wh_stock_snapshot', 'inv_items_summary'] },
  { query: 'show unpaid sales invoices', tools: ['si_list', 'rpt_aging', 'rpt_dash_overdue', 'get_receivable_schedule'] },
  { query: 'cancel a payment', tools: ['pay_cancel'] },
  { query: 'profit and loss report', tools: ['rpt_profit_loss'] },
  { query: 'close the fiscal year', tools: ['fy_close'] },
];
