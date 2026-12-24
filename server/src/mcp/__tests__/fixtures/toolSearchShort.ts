// Requests written in batches while the second version of cari_tool was tuned:
// short ones, the way people type a command.
// One per line, "request | tools that would do the job". Every batch was written before it was scored and
// then became tuning material; "first score" is what it found at that moment. The author of the ranking wrote them.
// Names of people and companies are invented.

import type { SearchRequest } from './toolSearchRequests';

const parse = (lines: string): SearchRequest[] =>
  lines.trim().split('\n').map((line) => {
    const [query, tools] = line.split(' | ');
    return { query, tools: tools.split(' ') };
  });

/** Name of the batch -> its requests. */
export const SHORT_REQUESTS: Record<string, SearchRequest[]> = {
  // first score 100 of 108
  'documents and lists': parse(`
buat penawaran untuk toko baru | quot_create
revisi penawaran yang masih draft | quot_update
penawaran yang ditolak pelanggan | quot_list quot_reject quot_stats
buat SI dari SJ | si_create
detail PI nomor 77 | pi_get
batalkan STT | gr_cancel
batalkan SO pelanggan karena stok kosong | so_cancel
buat DO tanpa SO | do_create
daftar faktur penjualan bulan ini | si_list
invoice yang jatuh tempo hari ini | rpt_dash_upcoming_due rpt_dash_overdue get_receivable_schedule si_list get_payable_schedule
catat pelunasan dari pelanggan | pay_record
terima cicilan dari pelanggan | pay_record
riwayat pembayaran invoice ini | si_get pay_list pay_get pi_get pay_ledger
bukti transfer pelanggan dilampirkan ke pembayaran | att_upload
buat faktur pembelian dari STT | pi_create
faktur supplier yang belum dibayar | pi_list get_payable_schedule rpt_aging rpt_dash_overdue
barang datang tanpa PO | gr_create
setujui PO di atas 50 juta | appr_approve
PO yang menunggu persetujuan | po_list appr_requests_list
bandingkan harga antar supplier | rpt_supplier_performance pi_list rpt_dash_top_vendors inv_item_batches
retur pembelian ke pemasok | pret_create pret_list
uang muka ke vendor | pay_record vdep_list vdep_balance
pakai uang muka vendor untuk faktur | vdep_apply
batalkan uang muka pelanggan | cdep_cancel
stok per gudang | wh_stock_snapshot wh_list wh_get
daftar barang | inv_items_list
stok barang yang di bawah minimum | rpt_dash_stock_alerts inv_items_list
barang keluar bulan ini | inv_mov_list inv_mov_summary do_list
sesuaikan stok karena susut | inv_mov_create opn_create
nilai persediaan akhir bulan | wh_stock_snapshot inv_dash_stock_value inv_items_summary
transfer stok yang pernah dibuat | stf_list
tambah kategori barang | inv_item_create inv_item_update gam_invcat_create
kode barang salah, ganti | inv_item_update
simpan draft produksi | prod_draft_create
laporan produksi harian | prod_dash_production rpt_daily prod_run_list
bahan baku yang dipakai produksi | prod_run_get prod_run_list prod_run_summary rpt_production_cost_summary
biaya produksi bulan ini | rpt_production_cost_summary prod_cost_list
downtime mesin minggu ini | prod_dash_oee prod_dash_production
mesin giling rusak | gm_wo_create
daftar work order yang masih buka | gm_wo_list gm_wo_summary
tutup work order | gm_wo_close gm_wo_complete
jadwal perawatan bulan depan | gm_schedules
ajukan servis mobil | ga_veh_create_service_request
bayar STNK mobil | ga_veh_create_tax_request ga_veh_add_tax eambill_pay
catat kecelakaan mobil | ga_veh_add_incident
riwayat bensin mobil | ga_veh_fuel_logs
daftar kendaraan | ga_veh_fleet
data mobil B 1234 XY | ga_veh_get ga_veh_fleet
tambah aset kantor | ga_asset_create fa_create
aset yang rusak | ga_asset_list
jadwalkan kalibrasi timbangan | ga_eqp_update ga_eqp_add_calibration
perpanjang sewa gedung | ga_bld_update_rental ga_bld_add_rental
perpanjang izin perusahaan | gd_update gd_create
daftar pengajuan dana | payreq_list
buat pengajuan pembayaran ke vendor | payreq_create
edit pengajuan yang masih draft | payreq_update
ajukan pengajuan pembayaran | payreq_submit payreq_create
pengajuan yang menunggu persetujuan saya | payreq_list appr_requests_list
kembalikan sisa kasbon | payreq_settlement_submit payreq_settlement_save payreq_settlement_post
batalkan pengajuan dana | payreq_cancel
transaksi kas hari ini | pay_ledger rpt_dash_cash_flow pay_list pay_cash_journals
saldo kas kecil | get_cash_position
laporan arus kas | rpt_cash_flow
rekonsiliasi bank bulan lalu | recon_list recon_create recon_get
tagihan bulanan otomatis | rec_create rec_list
ubah jadwal transaksi berulang | rec_update
setoran jaminan tender | pg_create
jurnal pembalik | je_create je_cancel
lihat jurnal nomor sekian | je_get je_list
daftar akun | coa_list coa_flat kas_daftar_akun
neraca akhir tahun | rpt_balance_sheet
laporan keuangan bulan ini | rpt_profit_loss rpt_balance_sheet rpt_dashboard
penjualan per pelanggan | rpt_dash_top_customers si_list
penjualan per barang | rpt_profitability_sku rpt_hpp
laba per produk | rpt_profitability_sku rpt_hpp
grafik penjualan | rpt_dash_charts
umur piutang | rpt_aging rpt_dash_aging_summary
umur hutang | rpt_aging rpt_dash_aging_summary
pph yang dipotong | tax_report
tambah jenis pajak | tax_create_config
daftar aset tetap | fa_list
nilai buku mesin | fa_get fa_list fa_summary_by_category
hitung penyusutan | fa_depreciate_bulk fa_depreciate
tutup tahun buku | fy_close
data pelanggan | party_search party_get
daftar supplier | party_search
nonaktifkan pelanggan | party_update party_delete
tambah kontak pelanggan | crm_contact_create
prospek yang belum ditindaklanjuti | crm_followup_list inq_list
ubah status prospek | inq_set_status
riwayat perubahan invoice | audit_list
log aktivitas pengguna | audit_list
aturan persetujuan | appr_rules_list
data perusahaan | set_company_get
unduh laporan laba rugi | doc_pdf_get
unduh lampiran | att_download_link
purchase invoce list | pi_list
stcok opname | opn_create opn_list
jurnla umum | je_list je_create
overdue supplier invoices | rpt_dash_overdue rpt_aging get_payable_schedule pi_list
receive payment | pay_record
stock movement history | inv_mov_list inv_item_stock_card inv_dash_recent_movements
trial balance | get_trial_balance
approve payment request | payreq_approve
pending approvals | appr_requests_list payreq_list appr_pending
add new product | inv_item_create
bank balance | get_cash_position
sales return | sret_create sret_list
`),
  // first score 87 of 101
  'tasks and questions': parse(`
pelanggan pesan 100 kg kopi, tolong dibuatkan ordernya | so_create
tolong kirimkan penawaran ini ke klien | quot_send
SO mana yang belum ada surat jalannya | so_list so_summary
kirim sisa pesanan yang belum terkirim | so_generate_do do_create
buat faktur dari surat jalan kemarin | si_create
faktur penjualan salah harga, batalkan | si_cancel
invoice toko Sari yang belum lunas | party_open_invoices si_list get_receivable_schedule rpt_aging
pelanggan mana yang sudah jatuh tempo bayarnya | rpt_dash_overdue rpt_aging get_receivable_schedule
pelanggan kasih uang duluan | pay_record
gunakan deposit pelanggan untuk melunasi tagihan | cdep_apply
barang dikembalikan pembeli, buat retur | sret_create
batalkan retur penjualan | sret_cancel
cek pengiriman nomor SJ-0021 | do_get do_list
nota sementara yang belum jadi surat jalan | tdn_list tdn_linkable tdn_summary
minta persetujuan PO | po_submit appr_request_create
PO sudah disetujui belum ya | po_get po_list appr_requests_list appr_request_get
beli solar 200 liter dari Pertamina | po_create ga_veh_add_fuel_log pay_record pi_create
catat barang yang baru sampai dari pemasok | gr_create
barang yang diterima minggu lalu | gr_list
input invoice pembelian | pi_create
jatuh tempo faktur supplier diubah | pi_update
kapan harus bayar ke supplier | get_payable_schedule rpt_dash_upcoming_due
supplier paling besar pembeliannya | rpt_dash_top_vendors
harga di PO salah | po_update
bayar supplier pakai transfer BCA | pay_record
stok semua barang | inv_items_list wh_stock_snapshot inv_items_summary
stok barang per tanggal 31 Desember | wh_stock_snapshot opn_system_stock
barang yang stoknya nol | inv_items_list rpt_dash_stock_alerts
riwayat stok satu barang | inv_item_stock_card inv_mov_list
barang rusak dikeluarkan dari stok | inv_mov_create
mutasi antar gudang | stf_list stf_create
batalkan stock opname | opn_cancel
tambah satuan dan kode barang baru | inv_item_create
gudang baru di Bekasi | wh_create
buat data produksi | prod_draft_create
batalkan hasil produksi | prod_run_cancel
lihat produksi bulan Oktober | prod_run_list prod_run_summary prod_dash_production
biaya per ton produksi | rpt_production_cost_summary prod_cost_list
berapa rendemen giling bulan ini | prod_dash_yield_trend prod_dash_stats prod_dash_production prod_run_summary
kinerja mesin | prod_dash_oee
laporkan mesin rusak | gm_wo_create
status perbaikan mesin | gm_wo_get gm_wo_list gm_wo_summary
minta sparepart bearing | gmr_create
setujui permintaan barang | gmr_approve
servis mobil sudah selesai, catat biayanya | ga_veh_add_service ga_veh_update_service
kendaraan yang pajaknya mau habis | ga_veh_fleet ga_veh_fleet_summary ga_veh_taxes
asuransi mobil sampai kapan | ga_veh_insurances ga_veh_fleet
stok ATK | gi_items gi_items_summary gi_dashboard
dokumen legal perusahaan | gd_list
daftar inventaris kantor | ga_asset_list gi_items
minta uang operasional | payreq_create
siapa yang belum mengembalikan kasbon | payreq_advances_ledger payreq_advances_summary
bayar pengajuan pak Dedi | payreq_pay
pengajuan perlu diperbaiki, kembalikan | payreq_return appr_request_revision
lihat pengajuan nomor PP-0012 | payreq_get
buat laporan pertanggungjawaban | payreq_settlement_save payreq_settlement_submit
terima uang dari pelanggan | pay_record
catat biaya admin bank | je_create pay_record kas_buat_draft_dari_baris
rincian uang masuk dan keluar | pay_ledger rpt_cash_flow rpt_dash_cash_flow
posisi kas hari ini | get_cash_position
cocokkan mutasi BCA | recon_match recon_create
bayar cicilan otomatis setiap bulan | rec_create
uang jaminan sudah dikembalikan | pg_settle
catat jurnal | je_create
batalkan jurnal | je_cancel
tambah akun bank | coa_create
bagan akun | coa_list coa_flat
laba rugi tahun ini | rpt_profit_loss
neraca bulan September | rpt_balance_sheet
buku besar piutang | rpt_ledger_detail rpt_ledger_book
aliran kas | rpt_cash_flow rpt_dash_cash_flow
perkembangan omzet | rpt_dash_charts rpt_dash_monthly_profit
pajak yang harus dibayar bulan ini | tax_report
daftar aset yang sudah habis nilainya | fa_list
catat aset baru | fa_create ga_asset_create
jual mobil kantor yang lama | fa_dispose
penyusutan aset tetap | fa_depreciate_bulk fa_depreciate fa_list rpt_fa_dashboard
periksa kesiapan tutup buku | fy_close_checklist
buka kembali tahun buku | fy_reopen
kunci transaksi bulan lalu supaya tidak diubah | period_lock_set
cari supplier | party_search
detail pelanggan PT Maju | party_get crm_party_overview party_search
ada customer yang datanya sama | party_similar
catatan telepon dengan pelanggan | crm_activity_list crm_activity_create
daftar prospek | inq_list
siapa yang menghapus invoice | audit_list
setujui permintaan | appr_approve payreq_approve gmr_approve
apa yang perlu disetujui hari ini | appr_requests_list payreq_list
lampirkan file | att_upload
cetak invoice | doc_pdf_get
notif belum dibaca | notif_list notif_unread_count
ringkasan harian | rpt_daily
hubungkan invoice ke penawaran | quot_link
make a sales invoice | si_create
what are our top selling products | rpt_profitability_sku rpt_hpp
check inventory | inv_items_list wh_stock_snapshot inv_items_summary
unpaid bills | pi_list rpt_aging rpt_dash_overdue get_payable_schedule si_list
monthly depreciation | fa_depreciate_bulk
balance sheet | rpt_balance_sheet
add supplier | party_create
print delivery order | doc_pdf_get
`),
  // first score 92 of 103
  'all modules': parse(`
mau bikin order penjualan | so_create
tolong ubah penawaran yang kemarin | quot_update
barang pesanan sudah siap, terbitkan surat jalan | so_generate_do do_create
cari invoice atas nama Toko Subur | si_list search_global party_open_invoices
total piutang pelanggan | rpt_aging rpt_dash_aging_summary party_dashboard rpt_dashboard get_receivable_schedule party_summary
tagihan customer yang sudah dibayar sebagian | si_list si_summary rpt_aging party_open_invoices
batalkan pembayaran pelanggan | pay_cancel
tukar guling barang cacat dari customer | sret_create
buat proforma untuk minta DP | proforma_create
uang muka penjualan yang belum terpakai | cdep_list cdep_balance cdep_summary
tarif jasa giling berapa | svc_list
tambahkan layanan pengiriman ke master jasa | svc_create
pesan ke supplier | po_create
lihat PO bulan ini | po_list
PO mana yang belum diterima lengkap | rpt_po_outstanding po_list
terima barang dari PO | gr_create
batalkan penerimaan barang | gr_cancel
invoice dari supplier salah harga | pi_revise_price pi_cancel
batalkan faktur pembelian | pi_cancel
hutang yang belum dibayar | get_payable_schedule rpt_aging rpt_dash_overdue pi_list
pelunasan faktur pembelian | pay_record
berapa DP kita di supplier | vdep_balance vdep_list vdep_summary
retur barang yang belum ditagih supplier | pret_create gr_pending
cek ketersediaan barang | inv_items_list wh_stock_snapshot
ubah data barang | inv_item_update
hapus master barang | inv_item_delete
masukkan stok awal | inv_mov_create opn_create
barang apa yang nilainya paling besar di gudang | inv_dash_top_items
koreksi stok | inv_mov_create opn_create
daftar gudang | wh_list
pindah gudang | stf_create
laporan opname | opn_list opn_get
laporan stok barang | inv_items_list wh_stock_snapshot inv_items_summary
input proses giling | prod_draft_create prod_proc_create
daftar produksi | prod_run_list prod_draft_list
hapus draft produksi | prod_draft_delete
standar biaya produksi | prod_cost_list
target dan hasil mesin | prod_dash_oee mach_get mach_list
hentikan pemakaian mesin lama | mach_update mach_delete
lapor kerusakan alat | gm_wo_create
daftar perbaikan | gm_wo_list
siapkan teknisi untuk WO | gm_wo_assign
jadwal maintenance | gm_schedules
permintaan sparepart yang sudah disetujui | gmr_list
isi BBM | ga_veh_add_fuel_log
konsumsi BBM per mobil | ga_veh_fuel_logs ga_veh_fleet_report ga_veh_report
kendaraan perlu diinspeksi | ga_veh_add_inspection ga_veh_inspections ga_veh_fleet
tambah polis asuransi | ga_veh_add_insurance
aset tetap yang sudah dilepas | fa_list
mutasi ATK | gi_movements
kertas tinggal sedikit | gi_low_stock gi_items
dokumen yang akan kedaluwarsa | gd_list gd_summary
ajukan pembayaran vendor | payreq_create
ajukan uang muka perjalanan | payreq_create
pengajuan saya bulan ini | payreq_list
setujui pengajuan pembayaran | payreq_approve
bayar reimburse karyawan | payreq_pay
hapus lampiran pengajuan | payreq_attachment_delete
pertanggungjawaban yang belum disetor | payreq_advances_ledger payreq_advances_summary
uang keluar untuk supplier | pay_record pay_list pay_ledger
transaksi bank | pay_ledger pay_list pay_cash_journals
daftar pembayaran | pay_list
pindahkan dana antar rekening | pay_record
mulai rekonsiliasi bank | recon_create
hapus sesi rekonsiliasi | recon_delete
jurnal berulang | rec_create rec_list
buku kas dari foto | kas_buat_draft_dari_baris
hapus baris buku kas | kas_draft_ubah_baris kas_draft_buang
jaminan proyek | pg_list pg_create
rincian jurnal | je_get
nonaktifkan akun | coa_update coa_delete
neraca lajur | get_trial_balance
penjualan dan biaya enam bulan terakhir | rpt_dash_charts rpt_dash_monthly_profit
laba kotor per barang | rpt_hpp rpt_profitability_sku
harga pokok penjualan bulan ini | rpt_hpp rpt_profit_loss
beban operasional | rpt_dash_expense_breakdown rpt_profit_loss
rekap pajak | tax_report
setting PPN | tax_get_config tax_update_config
daftarkan mesin sebagai aset tetap | fa_create
batalkan penjualan aset | fa_dispose_cancel
buat tahun buku 2027 | fy_create
tanggal kunci periode | period_lock_get period_lock_set
ubah data supplier | party_update
pelanggan baru bulan ini | party_search party_create party_summary
catat hasil kunjungan sales | crm_activity_create
tandai follow up selesai | crm_followup_settle
status prospek | inq_list inq_stats inq_summary inq_set_status
ubah prospek jadi penawaran | inq_convert_payload quot_create
riwayat perubahan data | audit_list
setujui dokumen | appr_approve
ubah aturan persetujuan | appr_rule_update
lihat lampiran invoice | att_list att_invoice_related
ubah profil perusahaan | set_company_update
akun default untuk penjualan | sysacct_get sysacct_update
buat jurnal penutup | fy_close je_create
create quotation | quot_create
list of customers | party_search
cancel purchase order | po_cancel
stock adjustment | inv_mov_create opn_create
cash flow statement | rpt_cash_flow
accounts payable aging | rpt_aging rpt_dash_aging_summary
start production | prod_draft_create
machine is broken | gm_wo_create
`),
  // first score 95 of 98
  'two to five words': parse(`
catat order dari pelanggan lewat WA | so_create
batalkan pesanan pelanggan | so_cancel
berapa pesanan yang masuk minggu ini | so_list so_summary
buat surat jalan untuk SO tadi | so_generate_do
surat jalan mana yang belum difakturkan | do_pending rpt_dash_pending_do do_list
edit surat jalan | do_update do_patch
buat invoice jasa angkut | si_create
sisa tagihan pelanggan | rpt_aging party_open_invoices get_receivable_schedule party_get si_close_remainder
invoice sudah lewat jatuh tempo, mana saja | rpt_dash_overdue rpt_aging si_list
kirim penawaran | quot_send
penawaran ditolak, catat alasannya | quot_reject
hapus penawaran | quot_delete quot_cancel
retur penjualan bulan lalu | sret_list
hitung uang muka pelanggan yang tersisa | cdep_balance cdep_list cdep_summary
kembalikan uang pelanggan | cdep_refund
buat PO | po_create
PO belum disetujui | po_list appr_requests_list
ubah PO | po_update
terima STT | gr_create
daftar penerimaan barang | gr_list
tagihan supplier jatuh tempo minggu ini | get_payable_schedule rpt_dash_upcoming_due
daftar faktur pembelian | pi_list
catat uang muka ke supplier | pay_record
retur ke supplier | pret_create
supplier terbesar | rpt_dash_top_vendors
kinerja supplier | rpt_supplier_performance
berapa stok jagung di gudang utama | wh_stock_snapshot inv_items_list wh_get
barang hampir habis | rpt_dash_stock_alerts gi_low_stock
kartu stok | inv_item_stock_card inv_mov_list
catat barang rusak | inv_mov_create
tambah item | inv_item_create
transfer barang antar gudang | stf_create
mulai opname | opn_create
nilai persediaan | inv_dash_stock_value wh_stock_snapshot inv_dash_metrics
input hasil produksi shift pagi | prod_draft_create
edit hasil produksi | prod_run_update prod_draft_update
laporan produksi bulan ini | prod_dash_production prod_run_list prod_run_summary
efisiensi mesin giling | prod_dash_oee
daftar mesin | mach_list
bikin work order | gm_wo_create
perbaikan sudah selesai | gm_wo_complete gm_wo_close
riwayat perbaikan mesin | gm_wo_list
minta suku cadang | gmr_create
catat pengisian solar | ga_veh_add_fuel_log
servis kendaraan | ga_veh_add_service ga_veh_create_service_request ga_veh_services
kapan pajak truk jatuh tempo | ga_veh_taxes ga_veh_fleet ga_veh_fleet_summary
truk menabrak pagar | ga_veh_add_incident
daftar aset | fa_list ga_asset_list
pinjam kasbon | payreq_create
persetujuan pengajuan dana | payreq_approve payreq_list appr_requests_list
cairkan dana pengajuan | payreq_pay
kembalikan pengajuan ke pembuatnya | payreq_return
laporan penggunaan kasbon | payreq_settlement_submit payreq_settlement_save payreq_advances_ledger payreq_advances_summary
kasbon Andi sudah lunas belum | payreq_advances_ledger payreq_advances_summary payreq_get
catat uang masuk | pay_record
catat pengeluaran | pay_record je_create kas_buat_draft_dari_baris payreq_create
uang di kas berapa | get_cash_position
hapus pembayaran | pay_cancel
rekonsiliasi rekening BCA | recon_create recon_list recon_match
buat transaksi berulang | rec_create
hentikan tagihan rutin | rec_update rec_delete
jurnal umum | je_create je_list
batalkan jurnal yang salah | je_cancel
buku besar | rpt_ledger_book rpt_ledger_detail
daftar perkiraan | coa_list coa_flat
tambah akun | coa_create
laporan laba rugi | rpt_profit_loss
laporan neraca | rpt_balance_sheet
arus kas | rpt_cash_flow rpt_dash_cash_flow
biaya terbesar | rpt_dash_expense_breakdown
grafik pendapatan | rpt_dash_charts
pelanggan terbesar | rpt_dash_top_customers
barang terlaris | rpt_profitability_sku rpt_hpp
laporan pajak | tax_report
jalankan penyusutan | fa_depreciate_bulk fa_depreciate
jual aset | fa_dispose
tutup buku | fy_close
kunci periode | period_lock_set
tambah pelanggan | party_create
ubah data pelanggan | party_update
cari pelanggan | party_search
kontak pelanggan | crm_contact_list party_get party_search
prospek baru | inq_create
aktivitas sales | crm_activity_list crm_activity_create
siapa yang mengubah harga barang ini | audit_list
yang perlu saya setujui | appr_requests_list payreq_list
tolak pengajuan | payreq_reject appr_reject
upload nota | att_upload
unduh PDF | doc_pdf_get
pengumuman atau notifikasi baru | notif_list notif_unread_count
convert SO to delivery order | so_generate_do
list purchase invoices | pi_list
record vendor payment | pay_record
expense report | rpt_dash_expense_breakdown
inventory value | inv_dash_stock_value wh_stock_snapshot
who approved this | audit_list appr_request_get appr_requests_list
reject payment request | payreq_reject
fixed asset list | fa_list
`),
  // first score 72 of 77
  'daily work': parse(`
tolong bikinkan pesanan penjualan untuk Bu Rina | so_create
cek invoice penjualan nomor 0091 | si_get si_list
ubah tanggal jatuh tempo invoice pelanggan | si_update
kirim barang pesanan Bu Rina | so_generate_do do_create
pelanggan batal pesan | so_cancel
surat jalan sementara belum ditautkan | tdn_linkable tdn_list tdn_summary
daftar retur dari pembeli | sret_list
pelanggan mengembalikan 2 sak | sret_create
berapa total penjualan minggu ini | si_summary si_list
harga penawaran terlalu tinggi, revisi | quot_update
piutang yang sudah lama | rpt_aging rpt_dash_aging_summary rpt_dash_overdue
terima DP dari pembeli | pay_record
batalkan penerapan DP di invoice | cdep_apply_cancel vdep_apply_cancel
pesan karung ke CV Plastik | po_create
apakah barang PO 17 sudah datang semua | po_get rpt_po_outstanding po_list
input STT | gr_create
bikin faktur beli | pi_create
ada tagihan supplier yang telat dibayar | rpt_dash_overdue rpt_aging get_payable_schedule pi_list
balikin barang ke supplier | pret_create
stok yang ada di gudang Tangerang | wh_get wh_stock_snapshot inv_items_list
kurangi stok karena dipakai sendiri | inv_mov_create gi_movement_create
barang baru belum terdaftar, tambahkan | inv_item_create
opname akhir bulan | opn_create opn_list
pindahkan semua stok ke gudang baru | stf_create
lihat hasil produksi hari ini | prod_run_list prod_dash_production prod_run_summary prod_dash_stats
hapus data produksi yang salah | prod_run_cancel prod_draft_delete
OEE mesin press | prod_dash_oee
genset mati | gm_wo_create
siapa yang mengerjakan perbaikan ini | gm_wo_get gm_wo_list
buat jadwal servis berkala | gm_schedule_create
motor kurir kecelakaan | ga_veh_add_incident
pengeluaran bensin bulan ini | ga_veh_fleet_report ga_veh_fuel_logs ga_veh_report
perpanjang STNK | ga_veh_create_tax_request ga_veh_add_tax
inventaris apa saja di kantor cabang | ga_asset_list gi_items
sewa ruko habis kapan | ga_bld_rentals
minta ganti ongkos taksi | payreq_create
pengajuan yang belum dibayar | payreq_list
setujui permintaan dana dari gudang | payreq_approve
lapor pemakaian uang muka | payreq_settlement_submit payreq_settlement_save
siapa yang punya kasbon | payreq_advances_ledger payreq_advances_summary
bayar tukang 500 ribu tunai | pay_record payreq_create
total uang masuk bulan ini | pay_ledger_summary pay_ledger rpt_dash_cash_flow rpt_cash_flow
pembayaran dobel, batalkan satu | pay_cancel
mutasi bank Mandiri | pay_ledger recon_get rpt_ledger_detail recon_add_items
cek rekonsiliasi yang belum selesai | recon_list
transaksi otomatis bulan ini sudah jalan belum | rec_list
buat jurnal penyusutan | fa_depreciate_bulk fa_depreciate je_create
jurnal salah akun | je_cancel je_create je_list
lihat saldo tiap akun | get_trial_balance rpt_ledger_book coa_list
tambah akun pendapatan sewa | coa_create
laba bersih bulan September | rpt_profit_loss rpt_dash_monthly_profit
keadaan hutang piutang perusahaan | rpt_dash_aging_summary rpt_aging party_dashboard rpt_dashboard
laporan arus uang | rpt_cash_flow rpt_dash_cash_flow
barang yang paling menguntungkan | rpt_profitability_sku rpt_hpp
pph 23 bulan ini | tax_report
komputer baru masuk aset | fa_create ga_asset_create
aset rusak berat, keluarkan dari pembukuan | fa_dispose
bulan November sudah dikunci belum | period_lock_get
tutup buku tahunan | fy_close
tambah pemasok | party_create
telepon pemasok berapa | party_get party_search crm_contact_list
catat pembicaraan dengan pelanggan | crm_activity_create
pelanggan yang belum dihubungi | crm_followup_list crm_reorder_radar
calon pelanggan dari website | inq_list inq_create
persetujuan yang tertunda | appr_requests_list payreq_list
setujui retur penjualan | appr_approve
siapa yang input invoice ini | audit_list
lampiran faktur pembelian | att_list att_invoice_related att_upload
cetak penawaran | doc_pdf_get
baca notifikasi | notif_list notif_read
percakapan kemarin | chat_cari_riwayat
logo di invoice diganti | set_company_update
open sales orders | so_list
pay supplier | pay_record
new vendor | party_create
warehouse transfer list | stf_list
receivables report | rpt_aging get_receivable_schedule rpt_dash_aging_summary
`),
};
