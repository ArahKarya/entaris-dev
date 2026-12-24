// Requests written in batches while the second version of cari_tool was tuned:
// chat language, whole sentences, typos, and rarely used tools.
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
export const SPOKEN_REQUESTS: Record<string, SearchRequest[]> = {
  // first score 85 of 108, with the first version of the ranking
  'chat language': parse(`
tolong buatin SO buat toko makmur | so_create
bikinkan PO beras 5 ton ke pak budi | po_create
SJ yg blm jadi invoice apa aja | do_pending rpt_dash_pending_do do_list
batalin SJ kemarin dong | do_cancel
invoice customer yang udah lewat tempo | rpt_dash_overdue rpt_aging get_receivable_schedule si_list
brp piutang kita ke toko abadi | rpt_aging get_receivable_schedule party_get party_open_invoices
customer udah transfer, catat ya | pay_record
bayar tagihan listrik | pay_record payreq_create je_create
kita masih ngutang berapa ke supplier | rpt_aging get_payable_schedule rpt_dash_aging_summary party_get
uang di bank tinggal berapa | get_cash_position
rekap penjualan bulan lalu | si_summary si_list rpt_daily rpt_dash_charts
penjualan hari ini berapa | si_summary si_list rpt_daily
omzet bulan ini | rpt_profit_loss rpt_dash_charts rpt_dashboard si_summary rpt_dash_monthly_profit
barang paling laku | rpt_profitability_sku rpt_hpp inv_dash_top_items
gudang mana yang stoknya kosong | wh_stock_snapshot wh_list rpt_dash_stock_alerts inv_items_list
cek stok gula di gudang B | wh_stock_snapshot inv_items_list wh_get
stok opname gudang utama | opn_create opn_list
pindahin barang ke gudang cabang | stf_create
transfer antar gudang yang kemarin salah, batalkan | stf_cancel
hasil giling kemarin mau diinput | prod_draft_create
posting draft produksi | prod_draft_post
rendemen produksi turun gak | prod_dash_yield_trend prod_dash_stats prod_dash_production
mesin sering mati berapa jam | prod_dash_oee prod_dash_production
bikin WO perbaikan conveyor | gm_wo_create
WO sudah selesai dikerjakan | gm_wo_complete gm_wo_close
teknisi mulai mengerjakan perbaikan | gm_wo_start
mobil box perlu diservis | ga_veh_create_service_request ga_veh_add_service
STNK truk sudah diperpanjang | ga_veh_add_tax ga_veh_update_tax ga_veh_create_tax_request
KIR kendaraan mana yang mau mati | ga_veh_fleet ga_veh_fleet_summary ga_veh_taxes
ganti ban depan truk | ga_veh_add_tire ga_veh_update_tire
approve pengajuan dana pak andi | payreq_approve
saya mau minta uang untuk perjalanan dinas | payreq_create
kasbon karyawan yang belum beres | payreq_advances_ledger payreq_advances_summary
cairkan pengajuan yang sudah di-acc | payreq_pay
batalkan pengajuan saya | payreq_cancel
laporan pertanggungjawaban kasbon | payreq_settlement_submit payreq_settlement_save payreq_advances_ledger
setujui laporan perjalanan dinas | payreq_settlement_approve
ada persetujuan yang nunggu saya ga | appr_requests_list payreq_list
minta revisi pengajuan ini | appr_request_revision payreq_return
jurnal umum bulan ini | je_list
salah jurnal, hapus | je_cancel
tambah akun baru di COA | coa_create
saldo awal akun | coa_get_opening coa_set_balance
tutup buku 2025 | fy_close
kunci pembukuan sampai akhir november | period_lock_set
penyusutan bulan ini sudah dijalankan belum | fa_depreciate_bulk rpt_fa_dashboard fa_get fa_list
daftar aset kantor | fa_list ga_asset_list
aset dijual | fa_dispose
buku besar kas | rpt_ledger_book rpt_ledger_detail pay_ledger
mutasi rekening bulan ini | pay_ledger rpt_ledger_detail recon_get rpt_dash_cash_flow
rekon bank BCA | recon_create recon_list recon_match
PPN keluaran bulan oktober | tax_report
tarif pajak yang dipakai | tax_get_config
kontak PIC toko maju | crm_contact_list party_get
customer yang udah lama gak order | crm_reorder_radar
follow up hari ini | crm_followup_list
prospek baru nanya harga | inq_create
penawaran disetujui pelanggan, tandai | quot_accept
jadikan penawaran ini invoice | quot_convert_payload si_create
kirim proforma ke pelanggan | proforma_send
retur dari customer | sret_create
barang rusak dikembalikan ke vendor | pret_create
barang mana saja di invoice ini yang bisa diretur | sret_eligible pret_eligible
DP dari pelanggan | pay_record cdep_list
sisa DP pelanggan | cdep_balance cdep_list cdep_summary
pakai DP untuk bayar invoice | cdep_apply vdep_apply
kembalikan DP customer | cdep_refund
bayar DP ke supplier | pay_record
PO yang barangnya belum datang | rpt_po_outstanding po_list
ubah jumlah barang di PO | po_update
STT salah gudang, batalkan | gr_cancel
faktur pembelian jatuh tempo besok | get_payable_schedule rpt_dash_upcoming_due pi_list
harga beli dari supplier naik, revisi invoice | pi_revise_price
margin per produk | rpt_profitability_sku rpt_hpp
biaya terbesar bulan ini | rpt_dash_expense_breakdown
rasio keuangan | rpt_dash_financial_ratios
kesehatan data pembukuan | hc_run
upload bukti transfer | att_upload
download lampiran invoice | att_download_link
cetak surat jalan | doc_pdf_get
siapa yang hapus data kemarin | audit_list
ATK habis | gi_low_stock gi_items
minta kertas dan tinta printer | gmr_create gi_movement_create
dokumen perizinan yang mau expired | gd_list gd_summary
kontrak sewa gedung habis kapan | ga_bld_rentals
jaminan pelaksanaan proyek sudah kembali | pg_settle
transaksi rutin bulanan | rec_list rec_create
jalankan transaksi berulang sekarang | rec_execute
nota warung difoto masukin kas | kas_buat_draft_dari_baris
posting buku kas | kas_draft_posting
tambah jasa angkut | svc_create
matikan barang yang tidak dijual lagi | inv_item_update inv_item_delete
data dobel customer | party_similar
supplier mana yang sering telat | rpt_supplier_performance
notifikasi saya | notif_list notif_unread_count
tandai semua notifikasi sudah dibaca | notif_read_all
alamat perusahaan kita | set_company_get
ganti logo perusahaan | set_company_update
piutang macet lebih dari 90 hari | rpt_aging rpt_dash_aging_summary
invoice pnjualan belum dibayar | si_list rpt_aging rpt_dash_overdue get_receivable_schedule
pembyaran supplier | pay_record pay_list
laporan laba rugi 2025 | rpt_profit_loss
delete draft quotation | quot_delete
which vendors do we owe money | rpt_aging get_payable_schedule party_search
receive goods from supplier | gr_create
approve purchase order | appr_approve
convert quotation to invoice | quot_convert_payload si_create
low stock items | rpt_dash_stock_alerts gi_low_stock inv_items_list
`),
  // first score 92 of 113
  'situations': parse(`
mau jual 50 karung ke CV Sentosa, bikin pesanannya | so_create
barang sudah dikirim, sekarang tagih pelanggannya | si_create
faktur nomor 0123 sudah lunas belum | si_get si_list search_global party_open_invoices
tolong hapus surat jalan yang dobel | do_cancel
ubah nomor mobil di surat jalan | do_patch
pesanan pelanggan yang masih menggantung | so_list so_summary
penawaran untuk PT Jaya sudah kedaluwarsa belum | quot_list quot_summary quot_get
berapa persen penawaran yang jadi order | quot_stats inq_stats quot_summary
total retur penjualan bulan ini | sret_list
berapa utang customer Pak Joko | party_get party_open_invoices rpt_aging get_receivable_schedule party_search
tagihan yang jatuh tempo minggu depan | rpt_dash_upcoming_due get_receivable_schedule get_payable_schedule
pelanggan bayar kurang seribu, anggap lunas saja | si_close_remainder
buat tagihan DP untuk pelanggan | proforma_create
nota sementara dijadikan surat jalan resmi | tdn_link
kirim dulu barangnya, surat resminya nyusul | tdn_create do_create
beli karung 1000 lembar dari supplier | po_create
barang PO sudah sampai di gudang | gr_create
terima barang kurang dari yang dipesan, tutup saja PO nya | po_close
tagihan dari supplier dimasukkan | pi_create
cocokkan PO, penerimaan dan faktur | pi_match_preview
invoice supplier yang belum kita bayar | pi_list get_payable_schedule rpt_aging rpt_dash_overdue
hutang ke PT Sumber | rpt_aging get_payable_schedule party_get party_open_invoices
total belanja bulan ini | pi_summary pi_list rpt_dash_top_vendors
batalkan retur ke pemasok | pret_cancel
barang diterima yang belum ditagih supplier | gr_pending gr_list
harga beli terakhir beras | inv_item_batches inv_items_list pi_list inv_item_stock_card
ongkos angkut dibebankan ke barang | gr_landed_targets pi_create
stok akhir tahun lalu | wh_stock_snapshot opn_system_stock
barang hilang di gudang, kurangi stoknya | inv_mov_create opn_create
kartu stok jagung | inv_item_stock_card inv_mov_list
ganti nama barang | inv_item_update
nonaktifkan gudang lama | wh_update wh_delete
barang apa saja yang harus dibeli lagi | rpt_dash_stock_alerts gi_low_stock
selisih opname kemarin berapa | opn_get opn_list
surat jalan antar gudang | stf_list stf_create
nilai stok per kategori | inv_dash_by_category inv_dash_stock_value
edit data produksi kemarin | prod_run_update prod_draft_update
batalkan produksi yang salah input | prod_run_cancel prod_draft_delete
draft produksi yang belum diposting | prod_draft_list
berapa kg beras yang dihasilkan bulan ini | prod_run_summary prod_run_list prod_dash_production rpt_production_cost_summary prod_dash_stats
ongkos produksi standar diubah | prod_cost_update
tambah mesin penggiling baru | mach_create
oee bulan ini | prod_dash_oee
pompa bocor, lapor teknisi | gm_wo_create
perbaikan yang terlambat | gm_wo_summary gm_wo_list
pakai sparepart untuk perbaikan mesin | gm_wo_add_parts
bikin jadwal perawatan rutin genset | gm_schedule_create
isi solar truk 100 liter | ga_veh_add_fuel_log
mobil mana yang paling boros | ga_veh_fleet_report
biaya kendaraan bulan ini | ga_veh_fleet_report ga_veh_report
hasil pemeriksaan kendaraan | ga_veh_inspections
polis asuransi mobil diperpanjang | ga_veh_add_insurance ga_veh_update_insurance
bayar pajak mobil | ga_veh_create_tax_request ga_veh_add_tax eambill_pay
sopir truk B 1234 siapa | ga_veh_fleet ga_veh_get ga_asset_get
foto laptop kantor dihapus | ga_asset_delete_photo
kondisi AC rusak, perbarui | ga_asset_set_condition ga_asset_update
barang inventaris kantor yang ada | gi_items ga_asset_list
ambil 5 rim kertas dari gudang ATK | gi_movement_create
mau reimburse uang makan klien | payreq_create
pengajuan saya sudah dibayar belum | payreq_get payreq_list
ada berapa pengajuan yang harus dibayar keuangan | payreq_list payreq_summary
lampirkan kuitansi ke pengajuan | payreq_attachment_add
salah bayar pengajuan, batalkan pembayarannya | payreq_cancel_payment
tambah jenis pengajuan baru | payreqtype_create
siapa yang masih bawa uang muka kantor | payreq_advances_ledger payreq_advances_summary
pindah buku dari bank BCA ke Mandiri | pay_record
setor tunai ke bank | pay_record
tarik uang dari bank ke kas kecil | pay_record
uang masuk hari ini dari siapa saja | pay_ledger pay_list rpt_dash_cash_flow
salah catat pembayaran, hapus | pay_cancel
cek mutasi bank dengan buku kita | recon_create recon_match recon_get recon_list
selesaikan rekonsiliasi bulan oktober | recon_complete
buang draft buku kas | kas_draft_buang
draft buku kas yang belum diposting | kas_draft_list
bayar listrik masuk ke akun apa | kas_daftar_akun coa_flat coa_list
buat jurnal gaji karyawan | je_create
jurnal nomor JV-001 isinya apa | je_get je_list search_global
tambah rekening bank baru di daftar akun | coa_create
ganti akun default piutang | sysacct_update
isi saldo awal kas | coa_set_balance
apakah buku tahun lalu sudah ditutup | fy_list
buka kunci periode | period_lock_set
beban listrik setahun ini | rpt_ledger_detail rpt_ledger_book rpt_dash_expense_breakdown
perbandingan pendapatan dan biaya per bulan | rpt_dash_charts rpt_dash_monthly_profit
perusahaan untung atau rugi | rpt_profit_loss rpt_dash_monthly_profit
berapa kekayaan perusahaan | rpt_balance_sheet
ringkasan kondisi keuangan | rpt_dashboard rpt_dash_financial_ratios
pajak masukan dan keluaran | tax_report
ubah tarif PPN jadi 12 persen | tax_update_config
beli mobil baru untuk kantor | fa_create ga_asset_create
umur ekonomis aset dan penyusutannya | fa_get fa_list
aset hilang dicuri | fa_dispose ga_asset_update
batalkan penyusutan aset | fa_depreciation_cancel
hapus supplier yang sudah tidak dipakai | party_delete
NPWP customer | party_get party_search
ganti alamat pelanggan | party_update
nomor WA bagian pembelian di PT Abadi | crm_contact_list party_get party_search
riwayat komunikasi dengan customer | crm_activity_list crm_party_overview
ringkasan lengkap satu pelanggan | crm_party_overview
siapa yang batalkan invoice ini | audit_list
aturan persetujuan pembelian di atas 10 juta | appr_rules_list appr_rule_create appr_check
tolak permintaan persetujuan | appr_reject
kirim ulang pengajuan yang diminta revisi | appr_resubmit payreq_submit
lihat lampiran di jurnal | att_list
unduh invoice pdf | doc_pdf_get
transfer pricing between warehouse a and b, move 10 bags | stf_create
who owes us money | rpt_aging get_receivable_schedule rpt_dash_overdue
pay a vendor bill | pay_record
stock count for main warehouse | opn_create
sales by product | rpt_profitability_sku rpt_hpp
create a credit note for returned goods | sret_create
employee advance not settled yet | payreq_advances_ledger payreq_advances_summary
`),
  // first score 83 of 106
  'other words': parse(`
ada orderan masuk dari warung bu sri 20 sak | so_create
edit SO yang tadi, tambahin 5 karung | so_update
SO sudah oke, lanjut proses | so_submit
buatkan nota buat pembeli | si_create
total nota yang belum ketagih | si_summary rpt_aging rpt_dash_overdue get_receivable_schedule si_list
perpanjang tempo pembayaran invoice toko sinar | si_update
kasih harga ke calon pembeli | quot_create
pelanggan setuju dengan penawaran | quot_accept
kiriman ke pelanggan hari ini apa saja | do_list
truk yang bawa barang ke surabaya platnya salah di surat jalan | do_patch
barang balik dari pembeli karena rusak | sret_create
lihat retur penjualan nomor 12 | sret_get sret_list
proforma sudah dibayar, jadikan invoice | proforma_convert_payload proforma_link si_create
uang titipan pelanggan masih ada berapa | cdep_balance cdep_list cdep_summary
customer minta uangnya dikembalikan | cdep_refund
langganan yang udah jarang belanja | crm_reorder_radar
janji ketemu pelanggan minggu ini | crm_followup_list crm_activity_list
simpan nomor hp orang gudang di PT Lestari | crm_contact_create
gabah masuk 10 ton dari petani | gr_create
bikin pesanan pembelian pupuk | po_create
PO nomor 45 sudah sampai mana | po_get rpt_po_outstanding po_list
ajukan pembelian ini ke atasan | po_submit appr_request_create payreq_submit
supplier kirim tagihan 5 juta | pi_create
utang dagang total berapa | rpt_aging get_payable_schedule rpt_dash_aging_summary rpt_dashboard pi_summary
utang mana yang harus dibayar duluan | get_payable_schedule rpt_dash_upcoming_due rpt_dash_overdue rpt_aging
tagihan supplier dobel, hapus satu | pi_cancel
barang dari pemasok cacat, balikin | pret_create
beras premium tinggal berapa karung | inv_items_list wh_stock_snapshot
barang masuk hari ini | gr_list inv_mov_list inv_dash_recent_movements
stok di sistem beda dengan di gudang | opn_create inv_mov_create opn_system_stock
hasil opname bulan lalu | opn_list opn_get
geser 20 karung ke gudang timur | stf_create
apa saja isi gudang selatan | wh_get wh_stock_snapshot
nama gudang diganti | wh_update
batas minimum stok tepung dinaikkan | inv_item_update
hapus barang yang salah dibuat | inv_item_delete
pergerakan barang seminggu terakhir | inv_mov_list inv_dash_recent_movements
persediaan mati yang tidak bergerak | inv_dash_top_items inv_items_list inv_dash_metrics inv_mov_list
kemarin giling gabah 5 ton jadi beras 3 ton, catat | prod_draft_create
hasil produksi per shift | prod_dash_production prod_dash_oee prod_run_list
kenapa draft produksi gagal diposting | prod_draft_get prod_draft_list
kapasitas mesin giling diubah | mach_update
mesin pecah kulit berhenti terus | gm_wo_create prod_dash_oee
perbaikan mesin sudah kelar | gm_wo_complete
siapa teknisi yang ngerjain WO ini | gm_wo_get gm_wo_list
batalkan work order | gm_wo_cancel
setujui permintaan sparepart | gmr_approve
sparepart sudah datang | gmr_receive_item
permintaan barang yang belum diproses | gmr_list gmr_summary
stok kertas HVS | gi_items gi_item_get gi_items_summary
tambah barang ATK baru | gi_item_create
kapan terakhir mobil ganti oli | ga_veh_oil_logs
mobil avanza mau diservis di bengkel | ga_veh_create_service_request ga_veh_add_service
riwayat servis truk | ga_veh_services
tolak permintaan servis mobil | ga_veh_reject_service
KIR truk mau habis bulan depan | ga_veh_fleet ga_veh_fleet_summary ga_veh_taxes
sertifikat halal habis kapan | gd_list gd_summary gd_get
simpan dokumen izin usaha | gd_create
genset dipindah ke cabang lain | ga_asset_update ga_asset_bulk_update
siapa yang pegang laptop ini | ga_asset_get ga_asset_list
kontrak sewa gudang diakhiri | ga_bld_end_rental
bayarin tagihan internet kantor | pay_record payreq_create
aku mau kasbon 500 ribu | payreq_create
kapan pengajuanku cair | payreq_list payreq_get
setujuin semua pengajuan | payreq_approve appr_approve
tolak pengajuan kasbon Doni | payreq_reject
nota perjalanan dinas sudah lengkap, mau lapor | payreq_settlement_submit payreq_settlement_save
posting pertanggungjawaban | payreq_settlement_post
pembeli barusan transfer 2 juta ke BCA | pay_record
pembayaran salah nominal, batalin | pay_cancel
duit kas ada berapa | get_cash_position rpt_dashboard
uang keluar bulan ini berapa | pay_ledger_summary pay_ledger rpt_dash_cash_flow rpt_cash_flow rpt_dash_expense_breakdown
masukin catatan kas dari foto buku | kas_buat_draft_dari_baris
akun di draft buku kas salah, betulkan | kas_draft_ubah_baris
rekening koran bulan ini belum dicocokkan | recon_list recon_create recon_match
tagihan rutin apa saja yang jalan otomatis | rec_list
jaminan tender yang belum balik | pg_list pg_summary
buat jurnal memorial | je_create
lihat jurnal dari invoice ini | je_list je_get si_get
debit kredit tidak seimbang, periksa | hc_run
saldo semua akun | get_trial_balance coa_list rpt_ledger_book
nama akun mau diganti | coa_update
transaksi di akun biaya transport | rpt_ledger_detail
posisi keuangan perusahaan akhir desember | rpt_balance_sheet
labanya naik atau turun dibanding bulan kemarin | rpt_dash_monthly_profit rpt_profit_loss
pengeluaran operasional bulan ini | rpt_dash_expense_breakdown rpt_profit_loss rpt_dash_charts
untung per kilo beras | rpt_profitability_sku rpt_hpp rpt_production_cost_summary
lima pelanggan terbaik | rpt_dash_top_customers
lapor pajak bulan ini, datanya mana | tax_report
penyusutan mesin per bulan | fa_get fa_depreciate_bulk fa_list
catat pembelian mesin baru sebagai aset | fa_create
tahun buku mana yang aktif | fy_list
periode yang terkunci | period_lock_get
siapa yang nyetujui PO kemarin | audit_list appr_requests_list appr_request_get po_get
batas nominal yang perlu persetujuan | appr_rules_list appr_check
tambah aturan approval untuk pembelian | appr_rule_create
foto bukti bayar mau diunggah | att_upload
print invoice buat pelanggan | doc_pdf_get
who changed this invoice | audit_list
how is production going this month | prod_dash_production prod_dash_stats prod_run_summary
what do we have in the main warehouse | wh_get wh_stock_snapshot
vendor invoice is wrong, cancel it | pi_cancel
customer wants a price quote | quot_create
expenses by category | rpt_dash_expense_breakdown
new employee cash advance | payreq_create
remind me which bills are due next week | get_payable_schedule rpt_dash_upcoming_due
`),
  // first score 42 of 48
  'tools nobody asked for yet': parse(`
uang muka pelanggan yang sudah kita kembalikan apa saja | cdep_refund_list
penjualan yang HPP-nya belum tuntas | cogs_backfill_list cogs_backfill_summary
hapus catatan kunjungan pelanggan | crm_activity_delete
hapus kontak pelanggan yang sudah resign | crm_contact_delete
jabatan kontak pelanggan berubah | crm_contact_update
siapa saja sales kita | crm_sales_users
jam pengingat follow up diatur di mana | crm_settings_get crm_settings_update
tagihan servis kendaraan yang belum masuk pembukuan | eambill_list eambill_summary
nama aset tetap salah, ubah | fa_update
luas tanah dan bangunan pabrik | ga_bld_get
setujui pengajuan pajak mobil | ga_veh_approve_tax_request
batalkan pengajuan servis mobil | ga_veh_cancel_service_req
hapus catatan ganti oli | ga_veh_delete_oil_log
pengajuan pajak kendaraan yang masuk | ga_veh_tax_requests
kondisi ban truk | ga_veh_tires
ubah data plat nomor mobil | ga_veh_update
buat kategori aset baru | gam_asset_cat_create
cabang kita ada di mana saja | gam_branches
tambah cost center | gam_cost_center_create
tambah tipe dokumen legal | gam_doctype_create
tambah lokasi penyimpanan | gam_location_create
ringkasan inventaris kantor | gi_dashboard gi_items_summary
batalkan permintaan sparepart | gmr_cancel
ajukan permintaan barang ke atasan | gmr_submit appr_request_create
lihat isi STT | gr_get
hapus prospek | inq_delete
ubah catatan inquiry | inq_update
mutasi stok manual salah, batalkan | inv_mov_cancel
tambah baris di draft buku kas | kas_draft_tambah_baris
spesifikasi mesin penggiling | mach_get
gambaran umum piutang dan hutang mitra | party_dashboard rpt_dash_aging_summary party_summary
tentukan akun biaya untuk pengajuan | payreq_set_accounts
batalkan PO | po_cancel
rincian retur pembelian | pret_get
ganti nama proses produksi | prod_proc_update
batalkan proforma | proforma_cancel
lihat proforma | proforma_get proforma_list
batalkan penawaran | quot_cancel
masukkan mutasi rekening koran | recon_add_items
pencocokan bank salah, lepas lagi | recon_unmatch
ringkasan pemeliharaan aset | rpt_dash_maintenance gm_wo_summary
detail sales order | so_get
hitung dulu nilai retur sebelum disimpan | sret_preview
detail transfer gudang | stf_get
ganti sopir di surat jalan antar gudang | stf_update
hapus tarif pajak | tax_delete_config
minta uang muka kita kembali dari supplier | vdep_refund
catatan refund dari vendor | vdep_refund_list
`),
  // first score 43 of 50
  'said in passing': parse(`
tolong catatkan penjualan ke pak Hasan 10 karung | si_create so_create
kirim 30 karung ke Toko Rejeki besok pagi | do_create so_generate_do so_create
ada pesanan yang belum dikirim nggak | so_list so_summary
customer mana yang nunggak paling lama | rpt_aging rpt_dash_overdue get_receivable_schedule
tagihan pak Budi berapa ya | party_open_invoices party_get rpt_aging si_list get_receivable_schedule
pembayaran dari toko Makmur sudah masuk belum | pay_list pay_ledger si_get party_open_invoices si_list
bayar hutang ke pemasok karung | pay_record
kita hutang ke siapa saja | rpt_aging get_payable_schedule
order bahan baku lagi | po_create
barang dari supplier kurang 2 karung | gr_create pret_create inv_mov_create
stok menipis apa aja | rpt_dash_stock_alerts gi_low_stock
gudang penuh, pindahkan sebagian | stf_create
cek fisik gudang hari ini | opn_create
input produksi hari ini | prod_draft_create
hasil giling hari ini berapa | prod_dash_production prod_run_list prod_run_summary prod_dash_stats
kenapa produksi turun | prod_dash_production prod_dash_yield_trend prod_dash_oee prod_dash_stats
mesin 2 mati, tolong panggil teknisi | gm_wo_create
servis rutin mesin dijadwalkan | gm_schedule_create
isi bensin motor operasional 50 ribu | ga_veh_add_fuel_log
pajak mobil jatuh tempo kapan | ga_veh_taxes ga_veh_fleet ga_veh_fleet_summary
saya mau ganti uang parkir | payreq_create
pengajuan dana saya ditolak kenapa | payreq_get payreq_list
setujui kasbon Andi | payreq_approve
transfer uang dari kas ke bank | pay_record
saldo BCA | get_cash_position
uang masuk minggu ini | pay_ledger pay_list rpt_dash_cash_flow pay_ledger_summary rpt_cash_flow
untung bulan ini berapa | rpt_profit_loss rpt_dash_monthly_profit
biaya listrik bulan lalu berapa | rpt_ledger_detail rpt_dash_expense_breakdown rpt_ledger_book
bandingkan penjualan bulan ini dengan bulan lalu | rpt_dash_charts si_summary rpt_dash_monthly_profit
produk mana yang paling untung | rpt_profitability_sku rpt_hpp
total aset kita berapa | rpt_balance_sheet rpt_fa_dashboard fa_summary_by_category
beli motor untuk operasional, catat sebagai aset | fa_create ga_asset_create
tutup buku akhir tahun | fy_close
jurnal koreksi biaya | je_create
bikin akun biaya baru | coa_create
daftarin pelanggan baru namanya Toko Barokah | party_create
ganti nomor telepon supplier | party_update crm_contact_update
hapus pelanggan dobel | party_delete
naikkan harga jual beras | inv_item_update quot_update svc_update
masukkan barang baru ke daftar | inv_item_create
ada yang harus saya acc hari ini | appr_requests_list payreq_list
acc pembelian | appr_approve
siapa yang bikin jurnal ini | audit_list
cetak kuitansi pembayaran | doc_pdf_get
kirimkan PDF penawaran | doc_pdf_get quot_send
ringkasan bisnis hari ini | rpt_daily rpt_dashboard
apa kabar keuangan kita | rpt_dashboard rpt_dash_financial_ratios rpt_profit_loss rpt_balance_sheet
how much did we sell last month | si_summary si_list rpt_dash_charts
who hasn't paid yet | rpt_aging rpt_dash_overdue get_receivable_schedule si_list
send goods to customer | do_create so_generate_do
`),
  // first score 84 of 100
  'longer sentences': parse(`
bu Ani mau ambil 15 karung minggu depan, tolong dicatat dulu pesanannya | so_create
barusan ada telepon dari calon pelanggan minta daftar harga | inq_create crm_activity_create quot_create
surat jalan sudah ditandatangani, lanjut buat invoicenya | si_create
tolong cek SO nomor 210 statusnya apa | so_get so_list
ganti jumlah pesanan di SO | so_update
berapa surat jalan yang keluar minggu ini | do_list
pengiriman kemarin ditolak pelanggan, batalkan surat jalannya | do_cancel
penawaran mana yang masih menunggu jawaban | quot_list quot_summary crm_followup_list
buat ulang penawaran dengan diskon | quot_create quot_update
invoice yang dibatalkan bulan lalu | si_list pi_list
beri tahu saya semua tagihan yang belum tertagih | si_list rpt_aging rpt_dash_overdue get_receivable_schedule do_pending rpt_dash_pending_do
pelanggan lunas hari ini, tolong input | pay_record
kelebihan bayar dari pelanggan | pay_record cdep_refund cdep_list
DP sudah masuk, potongkan ke faktur | cdep_apply
pembeli minta tukar barang yang cacat | sret_create
nilai retur bulan ini | sret_list pret_list
order ke vendor kemasan | po_create
PO dibatalkan karena supplier kehabisan barang | po_cancel
draft PO dibuang saja | po_delete
penerimaan barang belum ada fakturnya | gr_pending gr_list
salah input penerimaan barang | gr_cancel
STT hari ini | gr_list gr_create
masukkan faktur dari PT Kemasan Indah | pi_create
faktur supplier beda harga dengan PO | pi_match_preview pi_revise_price
total hutang jatuh tempo bulan ini | get_payable_schedule rpt_dash_upcoming_due pi_summary rpt_dash_overdue
kapan terakhir kita beli dari supplier ini | pi_list po_list gr_list
lunasi hutang supplier | pay_record
jumlah stok sekarang per item | inv_items_list wh_stock_snapshot inv_items_summary
stok pupuk masih cukup nggak | inv_items_list wh_stock_snapshot rpt_dash_stock_alerts
barang mana yang minus stoknya | rpt_dash_negative_stock
kirim stok ke cabang Bogor | stf_create
opname gudang belakang selesai, masukkan hasilnya | opn_create
barang expired dibuang, keluarkan dari stok | inv_mov_create
tambah produk baru untuk dijual | inv_item_create
matikan gudang yang sudah tidak dipakai | wh_update wh_delete
nilai stok total | inv_dash_stock_value inv_items_summary wh_stock_snapshot inv_dash_metrics
produksi shift malam, inputkan | prod_draft_create
draft produksi salah, perbaiki | prod_draft_update
berapa ton yang diproduksi minggu ini | prod_run_summary prod_dash_production prod_run_list prod_dash_stats rpt_production_cost_summary
bahan 100 kg jadi berapa kg | prod_dash_yield_trend prod_dash_production prod_dash_stats prod_run_summary prod_run_get
mesin mana yang paling sering berhenti | prod_dash_oee prod_dash_production
forklift perlu diperbaiki | gm_wo_create ga_veh_create_service_request
teknisi sudah selesai, tutup WO nya | gm_wo_close gm_wo_complete
biaya perbaikan mesin bulan ini | gm_wo_list gm_wo_summary rpt_dash_maintenance
jadwal servis yang sudah lewat | gm_schedules rpt_dash_maintenance
catat km dan bensin mobil dinas | ga_veh_add_fuel_log
mobil siapa yang STNK nya mati | ga_veh_fleet ga_veh_fleet_summary ga_veh_taxes
pembelian spare part untuk truk | gmr_create po_create
daftar alat ukur dan kapan dikalibrasi | ga_eqp_calibration_logs ga_eqp_get
alat kantor apa saja yang kita punya | ga_asset_list gi_items
surat izin mana yang harus diperpanjang | gd_list gd_summary
unggah sertifikat baru | gd_create att_upload
mau pinjam uang kantor dulu | payreq_create
bensin saya talangi, minta diganti | payreq_create
pengajuan mana yang siap dibayarkan | payreq_list
pengajuan dana sudah disetujui atasan, tinggal dibayar | payreq_pay
saya salah isi pengajuan, mau diubah | payreq_update
pengajuan pembayaran listrik | payreq_create payreq_list
lapor sisa uang dinas | payreq_settlement_submit payreq_settlement_save
bank BRI ada uang berapa | get_cash_position
catat setoran modal | je_create pay_record
pengeluaran kas kecil hari ini | pay_ledger rpt_dash_cash_flow kas_draft_list pay_cash_journals
kasih lihat transaksi bank kemarin | pay_ledger pay_list
ada transaksi bank yang tidak cocok | recon_get recon_match recon_list recon_create
listrik tiap bulan dijurnal otomatis | rec_create
deposit jaminan yang masih di pemberi proyek | pg_list pg_summary
jurnal kemarin debitnya salah | je_cancel je_create je_list
rincian akun biaya gaji | rpt_ledger_detail
kode akun untuk ongkos kirim | coa_flat coa_list kas_daftar_akun
hasil usaha tahun ini | rpt_profit_loss rpt_dash_monthly_profit
perbandingan laba bulan ke bulan | rpt_dash_monthly_profit
berapa modal kerja kita | rpt_dash_financial_ratios rpt_balance_sheet
hutang pajak PPN bulan ini | tax_report
aset apa saja yang masih disusutkan | fa_list rpt_fa_dashboard
laptop rusak total, hapuskan dari aset | fa_dispose
tahun 2024 mau ditutup | fy_close
jangan sampai transaksi Oktober diubah lagi | period_lock_set
supplier baru, daftarkan | party_create
email pelanggan salah | party_update crm_contact_update
cari kontak Pak Rudi | crm_contact_list party_search
jadwal ketemu pelanggan besok | crm_followup_list crm_activity_create
pelanggan yang sudah lama tidak beli | crm_reorder_radar
siapa saja yang harus ditelepon hari ini | crm_followup_list
ada pengajuan yang menunggu saya tidak | appr_requests_list payreq_list
tolak PO ini | appr_reject
siapa yang terakhir mengedit harga | audit_list
cetak PO untuk dikirim ke supplier | doc_pdf_get
simpan foto surat jalan yang sudah ditandatangani | att_upload
kemarin saya tanya apa ya ke AIRA | chat_cari_riwayat
nomor NPWP perusahaan | set_company_get
update sales order quantity | so_update
customer paid in cash | pay_record
which purchase orders are late | rpt_po_outstanding po_list rpt_supplier_performance
money in the bank | get_cash_position
goods received but not invoiced | gr_pending gr_list
truck needs an oil change | ga_veh_add_oil_log ga_veh_create_service_request
employee expense claim | payreq_create
why is stock negative | rpt_dash_negative_stock
profit by product | rpt_profitability_sku rpt_hpp
show me overdue receivables | rpt_dash_overdue rpt_aging get_receivable_schedule
`),
  // first score 57 of 69
  'told as a story': parse(`
Pak Surya mau beli 2 ton pelet, tolong bikinkan penawarannya dulu | quot_create
penawaran buat Pak Surya jadi, dia setuju, tolong diproses | quot_accept quot_convert_payload so_create
barangnya sudah diambil pembeli tadi pagi, bikin surat jalannya | do_create so_generate_do
saya lupa sudah menagih Toko Aneka atau belum, tolong dicek | si_list party_open_invoices do_pending rpt_dash_pending_do
Toko Aneka komplain barang rusak 3 karung, mereka mau kembalikan | sret_create
ada pelanggan bayar setengah dulu, sisanya bulan depan | pay_record
kok invoice yang ini masih merah ya, padahal sudah dibayar | si_get pay_list si_list party_open_invoices rpt_dash_overdue
bos tanya piutang siapa saja yang belum dibayar lebih dari sebulan | rpt_aging rpt_dash_overdue get_receivable_schedule
truk supplier sudah di depan bawa 200 karung, mau saya input | gr_create
stok karung kosong, tolong pesankan lagi 500 lembar ke supplier biasa | po_create
supplier bilang sisa pesanan tidak bisa dikirim, tutup saja | po_close
tagihan dari PT Kemas sudah datang, nilainya 12 juta | pi_create
minggu ini kita harus bayar ke siapa saja | get_payable_schedule rpt_dash_upcoming_due rpt_aging payreq_list
sudah saya transfer ke PT Kemas 12 juta dari Mandiri | pay_record
kelihatannya stok di komputer tidak sama dengan yang ada di gudang | opn_create inv_mov_create opn_system_stock
tolong pindahkan 30 karung dari gudang depan ke gudang belakang | stf_create
berapa sih sisa stok sekam di semua gudang | wh_stock_snapshot inv_items_list
hari ini kita produksi 8 ton, bahan yang dipakai 10 ton | prod_draft_create
bos mau lihat hasil produksi seminggu terakhir | prod_run_list prod_dash_production prod_run_summary prod_dash_stats
mesin pelletizer bunyinya aneh, minta dicek teknisi | gm_wo_create
bulan ini berapa kali mesin rusak | gm_wo_list gm_wo_summary prod_dash_oee rpt_dash_maintenance
mobil Avanza sudah waktunya ganti oli | ga_veh_add_oil_log ga_veh_create_service_request ga_veh_oil_logs
tadi isi pertalite 100 ribu buat motor kantor | ga_veh_add_fuel_log
STNK mobil box mau habis, ajukan perpanjangannya | ga_veh_create_tax_request
kita punya berapa mobil | ga_veh_fleet ga_veh_fleet_summary
AC ruang meeting rusak | gm_wo_create ga_asset_set_condition
saya barusan beli ATK pakai uang sendiri, mau minta ganti | payreq_create
besok saya dinas ke Medan, butuh uang muka 3 juta | payreq_create
saya sudah pulang dinas, ini nota-notanya | payreq_settlement_save payreq_settlement_submit payreq_attachment_add att_upload
uang dinas saya sisa 200 ribu, bagaimana mengembalikannya | payreq_settlement_submit payreq_settlement_save
pengajuan dana saya kemarin sudah sampai siapa | payreq_get payreq_list
pengajuan Rina kurang bukti, suruh lengkapi dulu | payreq_return appr_request_revision
apa ada yang menunggu persetujuan saya | appr_requests_list payreq_list
semua uang kita di bank dan kas totalnya berapa | get_cash_position
kemarin ada uang masuk 5 juta tidak tahu dari siapa | pay_ledger pay_list pay_cash_journals rpt_dash_cash_flow
saldo di sistem beda dengan rekening koran | recon_create recon_match recon_get recon_list
tiap tanggal 1 kita bayar sewa, bisa dibuat otomatis | rec_create
bos mau tahu bulan ini untung berapa | rpt_profit_loss rpt_dash_monthly_profit
kenapa biaya bulan ini naik | rpt_dash_expense_breakdown rpt_dash_charts rpt_profit_loss rpt_dash_monthly_profit
produk apa yang untungnya paling tipis | rpt_profitability_sku rpt_hpp
akuntan minta neraca per 30 September | rpt_balance_sheet
akuntan minta data PPN bulan lalu | tax_report
saya mau tutup bulan Oktober supaya tidak ada yang ubah | period_lock_set
sudah bisa tutup buku tahun ini belum | fy_close_checklist fy_close fy_list
kita baru beli mesin pengering 150 juta | fa_create mach_create
mesin lama dijual ke tukang rongsok | fa_dispose
catat biaya materai 10 ribu | pay_record je_create kas_buat_draft_dari_baris payreq_create
kemarin salah masukkan jurnal, tolong dihapus | je_cancel
ini ada catatan kas tulisan tangan, tolong dimasukkan | kas_buat_draft_dari_baris
ada pelanggan baru, namanya Toko Cahaya, di Lampung | party_create
Toko Cahaya pindah alamat | party_update
siapa kontak kita di PT Mandala | crm_contact_list party_get
tadi saya ketemu calon pembeli, dia tertarik pelet 5 ton | inq_create crm_activity_create
ingatkan saya hubungi Pak Tono lusa | crm_activity_create crm_followup_settle inq_update
siapa pelanggan paling setia | rpt_dash_top_customers crm_reorder_radar
data pelanggan ini kok ada dua | party_similar
siapa yang utak-atik harga barang kemarin | audit_list
kirimkan invoice ini ke pelanggan dalam bentuk PDF | doc_pdf_get
tolong simpan foto nota ini di pembayaran tadi | att_upload
izin lingkungan kita masih berlaku tidak | gd_list gd_summary gd_get
rangkum kondisi perusahaan hari ini | rpt_dashboard rpt_daily
can you check if this customer still owes us | rpt_aging party_open_invoices party_get get_receivable_schedule
we just received 50 bags from the supplier | gr_create
please bill the customer for yesterday's delivery | si_create
I need to pay the electricity bill | pay_record payreq_create
what did we spend the most on this month | rpt_dash_expense_breakdown
the pellet machine broke down again | gm_wo_create
how much cash do we have right now | get_cash_position
customer is returning 3 bags | sret_create
`),
  // first score 81 of 91
  'mixed': parse(`
tolong buatkan invoice untuk PT Sinar Jaya | si_create
invoice ini batal, pelanggannya tidak jadi beli | si_cancel
pesanan mana yang harus dikirim hari ini | so_list
bikinin SJ dong buat order kemarin | so_generate_do do_create
SJ nomor 88 salah barang | do_update do_cancel
apa saja penawaran yang sudah kita kirim | quot_list
hitung ulang total penawaran, tambah ongkir | quot_update
barang retur sudah sampai gudang, catat | sret_create gr_create
siapa yang belum lunas bulan ini | rpt_aging rpt_dash_overdue get_receivable_schedule si_list
kasih diskon di invoice yang belum diposting | si_update quot_update si_create
bayaran dari Toko Maju 5 juta, tunai | pay_record
pelanggan bayar pakai giro | pay_record
beli bahan baku dari petani 3 ton | po_create gr_create pi_create
minta harga ke supplier lalu buat ordernya | po_create
PO yang sudah lewat tanggal kirim | rpt_po_outstanding rpt_supplier_performance po_list
timbangan barang masuk 4.850 kg, supplier CV Tani | gr_create
kita sudah bayar invoice supplier ini belum | pi_get pi_list pay_list party_open_invoices
faktur dari supplier hilang, unduh lagi | doc_pdf_get att_download_link att_list
batalkan pemakaian uang muka supplier | vdep_apply_cancel
retur ke pemasok yang belum selesai | pret_list
barang yang paling banyak stoknya | inv_dash_top_items inv_items_list
stok kemarin sore berapa | wh_stock_snapshot inv_items_list
barang susut 20 kg | inv_mov_create opn_create
lihat pergerakan stok gudang Cikarang | inv_mov_list
lokasi gudang kita di mana saja | wh_list gam_locations
stok opname harus dibatalkan | opn_cancel
transfer stok nomor berapa yang tadi | stf_list
masukkan data giling shift 2 | prod_draft_create
berapa yield rata-rata | prod_dash_yield_trend prod_dash_stats
hasil produksi kemarin salah input | prod_run_update prod_run_cancel prod_draft_update
mesin apa yang paling produktif | prod_dash_oee prod_dash_production
tolong perbaiki lampu gudang | gm_wo_create
WO mana yang belum dikerjakan | gm_wo_list
batalkan permintaan perbaikan | gm_wo_cancel
kapan genset terakhir diservis | gm_wo_list gm_schedules
bengkel minta uang servis truk 2 juta | payreq_create ga_veh_add_service ga_veh_create_service_request pay_record
ban truk bocor | ga_veh_add_tire ga_veh_create_service_request ga_veh_update_tire gm_wo_create
siapa sopir mobil box sekarang | ga_veh_fleet ga_asset_get ga_veh_get
laptop baru untuk staf admin, catat di inventaris | ga_asset_create gi_item_create fa_create
stok tisu dan sabun habis | gi_low_stock gi_items gmr_create
minta dibelikan tinta printer | gmr_create payreq_create
simpan akta perusahaan | gd_create
minta dana 2 juta untuk bayar tukang | payreq_create
atasan saya sudah setuju belum | payreq_get payreq_list appr_requests_list
pengajuan ini tidak masuk akal, tolak saja | payreq_reject appr_reject
berapa kasbon yang belum dipertanggungjawabkan | payreq_advances_ledger payreq_advances_summary
bayar gaji lewat bank Mandiri | pay_record je_create payreq_create
tarik tunai 10 juta untuk kas | pay_record
kas keluar terbesar bulan ini | pay_ledger rpt_dash_expense_breakdown rpt_dash_cash_flow rpt_cash_flow
cocokkan data bank bulan September | recon_create recon_match
bayar internet rutin setiap bulan | rec_create
jaminan penawaran proyek jembatan 50 juta | pg_create
jurnal bulan lalu ada yang salah | je_list je_cancel
akun mana untuk beban sewa | coa_flat coa_list kas_daftar_akun
laba tahun lalu dibanding tahun ini | rpt_profit_loss rpt_dash_monthly_profit
perusahaan kita sehat tidak keuangannya | rpt_dash_financial_ratios rpt_dashboard
kewajiban perusahaan apa saja | rpt_balance_sheet rpt_aging get_payable_schedule
kirim laporan laba rugi dalam PDF | doc_pdf_get
PPN yang harus disetor | tax_report
pajak penjualan bulan lalu | tax_report
aset baru dibeli kemarin 30 juta | fa_create ga_asset_create
sisa umur aset mesin | fa_get fa_list
penyusutan salah, batalkan | fa_depreciation_cancel
buka lagi buku tahun 2025 | fy_reopen
supplier ganti nomor rekening | party_update
gabungkan pelanggan yang kembar | party_similar party_delete
pelanggan ini blacklist, nonaktifkan | party_update party_delete
siapa sales yang pegang Toko Abadi | crm_party_overview crm_sales_users party_get
jadwalkan telepon ke pelanggan besok | crm_activity_create crm_followup_settle
prospek bulan ini berapa yang jadi beli | inq_stats inq_summary
ada berapa dokumen yang harus saya setujui | appr_requests_list payreq_list
pengajuan edit produksi ditolak saja | appr_reject
siapa yang boleh menyetujui invoice pembelian | appr_rules_list
kapan data ini terakhir diubah | audit_list
tempel bukti bayar di pengajuan | payreq_attachment_add att_upload
print surat jalan antar gudang | doc_pdf_get stf_mark_printed
rekap semua kegiatan hari ini | rpt_daily
ada peringatan apa hari ini | notif_list notif_unread_count
cari dokumen dengan nomor 0045 | search_global
nama perusahaan di faktur salah | set_company_update
how many orders are still open | so_list so_summary po_list rpt_po_outstanding
add a payment for invoice 123 | pay_record
who are our best customers | rpt_dash_top_customers
cancel the delivery note | do_cancel
list low stock products | rpt_dash_stock_alerts inv_items_list gi_low_stock
move stock to another warehouse | stf_create
record production output | prod_draft_create
vehicle tax due dates | ga_veh_taxes ga_veh_fleet ga_veh_fleet_summary
request a cash advance | payreq_create
close the month | period_lock_set fy_close
stock card for an item | inv_item_stock_card
`),
};
