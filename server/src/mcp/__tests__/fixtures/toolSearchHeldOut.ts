// The 20 held-out requests. The score of cari_tool comes from these alone, so never tune the ranking,
// its word lists or this file to them, and do not look up which ones it misses: add new requests to
// toolSearchRequests.ts instead. Every score taken so far: 3 (old ranking), 13, 12, 11, 12.
// Written together with that file, before the ranking was changed; the owner supplied none of them.

import type { SearchRequest } from './toolSearchRequests';

export const HELD_OUT_REQUESTS: SearchRequest[] = [
  { query: 'catat uang muka dari pelanggan', tools: ['pay_record'] },
  { query: 'retur barang ke supplier', tools: ['pret_create'] },
  { query: 'tutup PO yang sisanya tidak jadi dikirim', tools: ['po_close'] },
  { query: 'harga pokok penjualan per barang', tools: ['rpt_hpp', 'rpt_profitability_sku'] },
  { query: 'catat hasil produksi hari ini', tools: ['prod_draft_create'] },
  { query: 'mesin rusak, minta diperbaiki', tools: ['gm_wo_create'] },
  { query: 'arus kas bulan lalu', tools: ['rpt_cash_flow', 'rpt_dash_cash_flow'] },
  { query: 'kunci periode bulan kemarin', tools: ['period_lock_set'] },
  { query: 'barang apa yang stoknya hampir habis', tools: ['rpt_dash_stock_alerts'] },
  { query: 'pelanggan yang paling banyak beli', tools: ['rpt_dash_top_customers'] },
  { query: 'siapa yang mengubah dokumen ini', tools: ['audit_list'] },
  { query: 'ubah jatuh tempo faktur penjualan', tools: ['si_update'] },
  { query: 'daftarkan barang baru', tools: ['inv_item_create'] },
  { query: 'laporan PPN bulan ini', tools: ['tax_report'] },
  { query: 'catat isi bensin mobil kantor', tools: ['ga_veh_add_fuel_log'] },
  { query: 'tolak pengajuan pembayaran', tools: ['payreq_reject'] },
  { query: 'bayar sewa kantor otomatis tiap bulan', tools: ['rec_create'] },
  { query: 'list open purchase orders', tools: ['po_list', 'rpt_po_outstanding'] },
  { query: 'which customer invoices are overdue', tools: ['rpt_dash_overdue', 'rpt_aging', 'get_receivable_schedule'] },
  { query: 'transfer stock between warehouses', tools: ['stf_create'] },
];
