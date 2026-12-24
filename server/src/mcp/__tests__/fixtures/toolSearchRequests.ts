// Everyday requests for cari_tool, written before the ranking was changed. `tools` lists every tool
// that would do the job; one of them in the first five results counts as found.

export interface SearchRequest {
  query: string;
  tools: string[];
}

/** One request per line: "request | tools that would do the job". */
export const parseRequests = (lines: string): SearchRequest[] =>
  lines.trim().split('\n').map((line) => {
    const [query, tools] = line.split(' | ');
    return { query, tools: tools.split(' ') };
  });

/** Five searches that went wrong with the old ranking: the right tool came 25th to 48th, or not at all. */
export const KNOWN_MISSES: SearchRequest[] = [
  { query: 'invoice penjualan', tools: ['si_create'] },
  { query: 'buat faktur penjualan', tools: ['si_create'] },
  { query: 'bayar supplier', tools: ['pay_record'] },
  { query: 'tagihan pemasok', tools: ['pi_create'] },
  { query: 'tambah supplier baru', tools: ['party_create'] },
];

/** The first 40 requests the ranking may be tuned on. */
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

/**
 * More requests to tune on, written after a first ranking found 40 of 40 above but only 13 of the 20
 * held-out ones. None of them asks for a tool that a held-out request asks for.
 */
export const MORE_REQUESTS: SearchRequest[] = [
  { query: 'ubah alamat pemasok', tools: ['party_update'] },
  { query: 'vendor terbesar tahun ini', tools: ['rpt_dash_top_vendors'] },
  { query: 'stok yang minus', tools: ['rpt_dash_negative_stock'] },
  { query: 'surat jalan yang belum dibuatkan invoice', tools: ['do_pending', 'rpt_dash_pending_do'] },
  { query: 'barang yang sudah diterima tapi belum ada fakturnya', tools: ['gr_pending'] },
  { query: 'riwayat keluar masuk barang', tools: ['inv_mov_list', 'inv_item_stock_card', 'inv_dash_recent_movements'] },
  { query: 'bandingkan pemasok mana yang paling tepat waktu', tools: ['rpt_supplier_performance'] },
  { query: 'lihat buku besar akun bank', tools: ['rpt_ledger_book', 'rpt_ledger_detail', 'pay_ledger'] },
  { query: 'neraca saldo', tools: ['get_trial_balance'] },
  { query: 'surat jalan salah, tolong batalkan', tools: ['do_cancel'] },
  { query: 'jurnal kemarin keliru, batalkan', tools: ['je_cancel'] },
  { query: 'ajukan PO supaya disetujui', tools: ['po_submit'] },
  { query: 'laporan harian', tools: ['rpt_daily'] },
  { query: 'pengeluaran paling besar bulan ini untuk apa', tools: ['rpt_dash_expense_breakdown'] },
  { query: 'harga di faktur pemasok salah, perbaiki', tools: ['pi_revise_price'] },
  { query: 'lampirkan foto nota', tools: ['att_upload'] },
  { query: 'truk kecelakaan di jalan', tools: ['ga_veh_add_incident'] },
  { query: 'ganti oli kendaraan', tools: ['ga_veh_add_oil_log'] },
  { query: 'asuransi kendaraan yang mau berakhir', tools: ['ga_veh_insurances', 'ga_veh_fleet', 'ga_veh_fleet_summary'] },
  { query: 'jual aset yang sudah tidak dipakai', tools: ['fa_dispose'] },
  { query: 'nilai buku aset tetap', tools: ['fa_list', 'fa_summary_by_category', 'rpt_fa_dashboard', 'fa_get'] },
  { query: 'minta suku cadang ke gudang', tools: ['gmr_create'] },
  { query: 'pekerjaan perbaikan yang belum selesai', tools: ['gm_wo_list', 'gm_wo_summary'] },
  { query: 'catat kunjungan ke pelanggan', tools: ['crm_activity_create'] },
  { query: 'pelanggan langganan yang lama tidak pesan', tools: ['crm_reorder_radar'] },
  { query: 'kembalikan uang muka pelanggan', tools: ['cdep_refund'] },
  { query: 'potong uang muka ke invoice penjualan', tools: ['cdep_apply'] },
  { query: 'laporkan pemakaian uang perjalanan dinas', tools: ['payreq_settlement_submit', 'payreq_settlement_save'] },
  { query: 'efisiensi mesin', tools: ['prod_dash_oee'] },
  { query: 'berapa hasil produksi minggu lalu', tools: ['prod_run_list', 'prod_run_summary', 'prod_dash_production', 'prod_dash_stats'] },
  { query: 'setor uang jaminan proyek', tools: ['pg_create'] },
  { query: 'berapa nilai persediaan kita', tools: ['inv_dash_stock_value', 'wh_stock_snapshot', 'inv_items_summary'] },
  { query: 'tambah gudang', tools: ['wh_create'] },
  { query: 'penawaran sudah dikirim ke pelanggan', tools: ['quot_send'] },
  { query: 'keuntungan per bulan', tools: ['rpt_dash_monthly_profit'] },
  { query: 'siapa yang harus saya hubungi hari ini', tools: ['crm_followup_list'] },
  { query: 'biaya produksi per kilo', tools: ['rpt_production_cost_summary', 'prod_cost_list'] },
  { query: 'bayar pengajuan yang sudah disetujui', tools: ['payreq_pay'] },
  { query: 'ganti nomor rekening di faktur', tools: ['set_company_update'] },
  { query: 'foto nota warung, masukkan ke buku kas', tools: ['kas_buat_draft_dari_baris'] },
  { query: 'ada pemberitahuan baru tidak', tools: ['notif_list', 'notif_unread_count'] },
  { query: 'buka tahun buku baru', tools: ['fy_create'] },
  { query: 'add a new customer', tools: ['party_create'] },
  { query: 'approve a payment request', tools: ['payreq_approve'] },
  { query: 'customer sent goods back', tools: ['sret_create'] },
  { query: 'reconcile the bank account', tools: ['recon_create', 'recon_match', 'recon_list'] },
  { query: 'create a delivery order', tools: ['do_create', 'so_generate_do'] },
  { query: 'adjust stock quantity', tools: ['inv_mov_create', 'opn_create'] },
  { query: 'enter a supplier bill', tools: ['pi_create'] },
  { query: 'journal entries of this month', tools: ['je_list'] },
];

/** A third batch, under the same rule. Written before it was scored: 31 of 36 at that moment. */
export const THIRD_BATCH: SearchRequest[] = [
  { query: 'ubah harga di penawaran', tools: ['quot_update'] },
  { query: 'pelanggan menolak penawaran kita', tools: ['quot_reject'] },
  { query: 'buat proforma invoice', tools: ['proforma_create'] },
  { query: 'sales order mana yang belum terkirim semua', tools: ['so_list', 'so_summary'] },
  { query: 'hapus PO yang masih draft', tools: ['po_delete'] },
  { query: 'invoice pembelian yang salah input, batalkan', tools: ['pi_cancel'] },
  { query: 'retur pembelian yang pernah dibuat', tools: ['pret_list'] },
  { query: 'batas stok minimum barang diubah', tools: ['inv_item_update'] },
  { query: 'opname gudang yang sudah pernah dilakukan', tools: ['opn_list'] },
  { query: 'resep atau proses produksi', tools: ['prod_proc_list', 'prod_proc_create'] },
  { query: 'daftar mesin pabrik', tools: ['mach_list'] },
  { query: 'hapus akun yang tidak dipakai', tools: ['coa_delete'] },
  { query: 'nomor akun untuk biaya listrik', tools: ['coa_list', 'coa_flat', 'kas_daftar_akun'] },
  { query: 'apa saja yang harus beres sebelum tutup tahun', tools: ['fy_close_checklist'] },
  { query: 'data pembukuan ada yang janggal tidak, periksa', tools: ['hc_run', 'hc_preview'] },
  { query: 'pembayaran yang masuk minggu ini', tools: ['pay_list', 'pay_ledger'] },
  { query: 'perincian satu pembayaran', tools: ['pay_get'] },
  { query: 'uang muka supplier yang masih tersisa', tools: ['vdep_list', 'vdep_balance', 'vdep_summary'] },
  { query: 'hentikan transaksi berulang', tools: ['rec_update', 'rec_delete'] },
  { query: 'kembalikan pengajuan untuk diperbaiki', tools: ['payreq_return', 'appr_request_revision'] },
  { query: 'status pengajuan dana saya', tools: ['payreq_list', 'payreq_get'] },
  { query: 'sertifikat atau izin perusahaan yang mau kedaluwarsa', tools: ['gd_list', 'gd_summary'] },
  { query: 'stok alat tulis kantor', tools: ['gi_items', 'gi_item_get', 'gi_items_summary'] },
  { query: 'ganti sopir kendaraan', tools: ['ga_veh_assign_driver'] },
  { query: 'kalibrasi alat ukur', tools: ['ga_eqp_add_calibration', 'ga_eqp_calibration_logs'] },
  { query: 'tunjuk teknisi untuk perbaikan', tools: ['gm_wo_assign'] },
  { query: 'orang yang bisa dihubungi di perusahaan pelanggan', tools: ['crm_contact_list'] },
  { query: 'calon pelanggan yang bertanya harga', tools: ['inq_list', 'inq_create'] },
  { query: 'aturan siapa yang harus menyetujui', tools: ['appr_rules_list'] },
  { query: 'percakapan saya kemarin dengan asisten', tools: ['chat_cari_riwayat'] },
  { query: 'list of warehouses', tools: ['wh_list'] },
  { query: 'sales invoice detail', tools: ['si_get'] },
  { query: 'chart of accounts', tools: ['coa_list', 'coa_flat'] },
  { query: 'top suppliers', tools: ['rpt_dash_top_vendors'] },
  { query: 'reject an approval request', tools: ['appr_reject'] },
  { query: 'company profile', tools: ['set_company_get'] },
];

/**
 * One request for every tenth tool of the registry in name order (from the fifth), so the subjects are
 * not a choice of the writer. Written before it was scored: 47 of 54 at that moment.
 */
export const EVERY_TENTH_TOOL: SearchRequest[] = [
  { query: 'data pendukung sebelum memutuskan pengajuan', tools: ['appr_request_context', 'appr_request_get'] },
  { query: 'dokumen mana saja yang punya lampiran', tools: ['att_counts', 'att_list'] },
  { query: 'uang muka terlanjur dipakai ke invoice, batalkan pemakaiannya', tools: ['cdep_apply_cancel', 'vdep_apply_cancel'] },
  { query: 'dulu saya pernah tanya apa ke AIRA', tools: ['chat_cari_riwayat'] },
  { query: 'tadi saya telepon customer, simpan catatannya', tools: ['crm_activity_create'] },
  { query: 'pindahkan pelanggan ke sales lain', tools: ['crm_party_bulk_owner', 'crm_party_profile_update'] },
  { query: 'isi surat jalan ini apa saja', tools: ['do_get'] },
  { query: 'aset salah ketik harganya, batalkan pencatatannya', tools: ['fa_cancel_registration'] },
  { query: 'kalau aset ini dijual, untung atau rugi berapa', tools: ['fa_dispose_preview'] },
  { query: 'buka kembali tahun yang sudah ditutup', tools: ['fy_reopen'] },
  { query: 'catat kontrak sewa ruko', tools: ['ga_bld_add_rental'] },
  { query: 'kapasitas timbangan', tools: ['ga_eqp_get'] },
  { query: 'setujui servis kendaraan', tools: ['ga_veh_approve_service'] },
  { query: 'hapus hasil inspeksi mobil', tools: ['ga_veh_delete_inspection'] },
  { query: 'pemakaian solar truk selama ini', tools: ['ga_veh_fuel_logs', 'ga_veh_report', 'ga_veh_fleet_report'] },
  { query: 'tolak pengajuan pajak kendaraan', tools: ['ga_veh_reject_tax_request'] },
  { query: 'klaim asuransi kecelakaan sudah selesai, perbarui datanya', tools: ['ga_veh_update_incident'] },
  { query: 'hapus cabang', tools: ['gam_branch_delete'] },
  { query: 'jenis dokumen legal yang ada', tools: ['gam_document_types'] },
  { query: 'hapus dokumen izin yang lama', tools: ['gd_delete'] },
  { query: 'ekspor barang umum ke excel', tools: ['gi_export'] },
  { query: 'betulkan jumlah stok barang umum', tools: ['gi_stock_set', 'gi_movement_create'] },
  { query: 'rincian work order', tools: ['gm_wo_get'] },
  { query: 'suku cadang yang diminta sudah dipesan ke vendor', tools: ['gmr_procurement_update'] },
  { query: 'penerimaan barang minggu ini', tools: ['gr_list'] },
  { query: 'calon pelanggan ini tidak jadi beli, ubah statusnya', tools: ['inq_set_status'] },
  { query: 'sisa barang per batch', tools: ['inv_item_batches'] },
  { query: 'mutasi stok gudang', tools: ['inv_mov_list'] },
  { query: 'karyawan yang bisa dipilih untuk kasbon', tools: ['kas_daftar_karyawan'] },
  { query: 'ada mesin baru di pabrik', tools: ['mach_create'] },
  { query: 'opname salah, batalkan', tools: ['opn_cancel'] },
  { query: 'cari customer bernama Budi', tools: ['party_search'] },
  { query: 'lunasi invoice supplier', tools: ['pay_record'] },
  { query: 'pengajuan pembayaran yang siap dibayar', tools: ['payreq_list'] },
  { query: 'pertanggungjawabannya kurang lengkap, kembalikan ke pengaju', tools: ['payreq_settlement_return'] },
  { query: 'pembukuan dikunci sampai tanggal berapa', tools: ['period_lock_get'] },
  { query: 'invoice dari pemasok baru datang', tools: ['pi_create'] },
  { query: 'order bahan ke supplier', tools: ['po_create'] },
  { query: 'daftar barang yang kita kembalikan ke pemasok', tools: ['pret_list'] },
  { query: 'buang draft produksi', tools: ['prod_draft_delete'] },
  { query: 'rincian satu proses produksi, bahan dan hasilnya', tools: ['prod_run_get'] },
  { query: 'proforma mana yang belum dibayar', tools: ['proforma_list'] },
  { query: 'penawaran yang belum dijawab', tools: ['quot_list', 'quot_summary', 'crm_followup_list'] },
  { query: 'matikan jurnal otomatis bulanan', tools: ['rec_update', 'rec_delete'] },
  { query: 'posisi aset dan kewajiban perusahaan', tools: ['rpt_balance_sheet'] },
  { query: 'kenapa stok barang ini minus', tools: ['rpt_dash_negative_stock', 'inv_item_stock_card', 'inv_mov_list'] },
  { query: 'general ledger', tools: ['rpt_ledger_book', 'rpt_ledger_detail'] },
  { query: 'void sales invoice', tools: ['si_cancel'] },
  { query: 'kirim barang dari sales order', tools: ['so_generate_do'] },
  { query: 'retur dari pelanggan bulan ini', tools: ['sret_list'] },
  { query: 'daftar jasa dan tarifnya', tools: ['svc_list'] },
  { query: 'batalkan nota sementara', tools: ['tdn_cancel'] },
  { query: 'sisa uang muka di supplier ini', tools: ['vdep_balance', 'vdep_list'] },
  { query: 'isi gudang utama', tools: ['wh_get', 'wh_stock_snapshot'] },
];

/**
 * From the review: a request in the passive ("dibatalkan") still names the action, and a posted document
 * that has no *_delete tool is removed by cancelling it. The named tool comes first, not only in the five.
 */
export const PASSIVE_AND_DELETE: SearchRequest[] = [
  { query: 'invoice penjualan dibatalkan', tools: ['si_cancel'] },
  { query: 'sales invoice must be cancelled', tools: ['si_cancel'] },
  { query: 'pengajuan dana ditolak', tools: ['payreq_reject'] },
  { query: 'hapus invoice penjualan', tools: ['si_cancel'] },
  { query: 'delete a purchase invoice', tools: ['pi_cancel'] },
  { query: 'invoice penjualan ini harus dihapus', tools: ['si_cancel'] },
  { query: 'hapus purchase order', tools: ['po_delete'] },
  { query: 'tahun buku ditutup', tools: ['fy_close'] },
];

/**
 * Held out of the first version of the ranking, which found 12 of them. Tuning material like the rest since
 * the second version; a score that says how well the search does needs requests that are not in this repository.
 */
export const FORMER_HELD_OUT: SearchRequest[] = [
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
