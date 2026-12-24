// Requests that the ranking of cari_tool had not seen when they were scored (24 December 2026).
// NEVER tune the ranking on these sentences, not even on the ones that are missed. Once that happens they are
// tuning material, and the next measurement needs new ones.
// One per line, "request | tools that would do the job".

import { parseRequests } from './toolSearchRequests';

/**
 * 40 everyday requests, written by someone who had not worked on the ranking, one minute after it was committed
 * (2f1cdc54). First score: 39. That flatters a little: 22 of them ask for a tool that an earlier blind set
 * asked for too, and the kinds of misses of that earlier set had guided the tuning.
 */
export const BLIND_FIRST_SCORE = 39;
export const BLIND_REQUESTS = parseRequests(`
duit kita di bank skrg ada berapa | get_cash_position
siapa aja yg blm bayar padahal udah lewat tempo | rpt_dash_overdue get_receivable_schedule rpt_aging
bikinin invoice dari SJ kemarin yg ke CV Maju Jaya | si_create
batalin surat jalan 0123 ga jadi dikirim | do_cancel
sisa karung di gudang brp ya | inv_items_list wh_get wh_stock_snapshot
ada stok yg minus ga? | rpt_dash_negative_stock
pindahin 20 sak dari gudang depan ke gudang belakang | stf_create
truk bahan baku dari pak Slamet udah dateng, 8 ton, tolong catet | gr_create
harga di faktur suplier kemaren salah, harusnya 1.250 per kg | pi_revise_price pi_revise_preview
mau balikin barang jelek ke suplier | pret_create
customer balikin 5 karung krn basah | sret_create
bulan november kita untung apa rugi | rpt_profit_loss rpt_dash_monthly_profit
minta pdf invoice SI-202612-0045 dong mau dikirim ke orangnya | doc_pdf_get
ppn yg harus disetor bln ini berapa | tax_report
kunci bulan oktober biar ga ada yg ubah2 lagi | period_lock_set
input hasil giling shift pagi, masuk 3 ton jadi 2,6 ton | prod_draft_create
mesin pellet 2 kinerjanya gmn minggu ini, sering berhenti ga | prod_dash_oee
produksi tgl 12 salah input, udah keposting, batalin aja | prod_run_cancel
tambahin mesin hammer mill baru kapasitas 500 kg/jam | mach_create
truk B 9123 td ganti oli di km 84rb | ga_veh_add_oil_log
mobil mana aja yg stnknya mau abis | ga_veh_fleet ga_veh_fleet_summary rpt_dash_maintenance
truk mana yg paling boros biayanya taun ini | ga_veh_fleet_report
conveyor macet, buatin tiket perbaikan | gm_wo_create
minta dibeliin bearing 6205 4 biji buat bengkel | gmr_create
acc aja pengajuan reimburse bu Rina | payreq_approve
sy mau ajuin kasbon 500rb | payreq_create
PT Sinar udah transfer 15jt buat lunasin tagihannya | pay_record
dp nya pak Budi masih sisa brp | cdep_balance cdep_list
tagihan pabrik karton dipotong dari dp yg udah kita kasih | vdep_apply
buat penawaran 10 ton pelet ke PT Indo harga 1.900/kg | quot_create
langganan mana yg udah lama ga order lg | crm_reorder_radar
catet tadi udah telp bu Dewi, minta dihubungi lagi senin | crm_activity_create
ganti alamat sama npwp toko Berkah | party_update
siapa yg ngedit data barang kemaren sore | audit_list
udah itung fisik gudang utama, sesuaiin stoknya | opn_create
jalanin penyusutan semua aset bln ini | fa_depreciate_bulk
PO kemasan yg barangnya blm dateng2 apa aja | rpt_po_outstanding
bikin akun baru buat biaya parkir | coa_create
jurnal yg kmrn sy bikin salah, tolong dibatalin | je_cancel
ijin2 perusahaan yg mau kadaluarsa apa aja | gd_list gd_summary rpt_dash_maintenance
`);

/**
 * 30 requests for tools that neither blind set asks for, drawn by a hash of the tool name, so many are rare.
 * Written before they were scored, by someone who had read the ranking and a few of its
 * hints, but not the word lists or the situations.
 * First score: 25; the ranking before 13.S1 finds 8.
 */
export const RARE_FIRST_SCORE = 25;
export const RARE_TOOL_REQUESTS = parseRequests(`
pertanggungjawaban kasbon saya udah diisi, tolong dikirim ke finance | payreq_settlement_submit
tahapan produksi kita ada apa aja sih, giling sortir dll | prod_proc_list
pengajuan pajak truk yg kemarin gimana detailnya | ga_veh_tax_request_get ga_veh_tax_requests
WO conveyor udah beres semua, tutup aja | gm_wo_close
tarif jasa giling naik jadi 300 per kilo | svc_update
pengingat pagi buat sales itu diatur jam berapa | crm_settings_get
pesanan SO-0123 udah dikirim berapa dari total | so_get
keterangan nota apa aja yg udah dihafal sistem masuk akun mana | kas_pola_terpelajari
barang apa yg paling banyak makan modal di gudang | inv_dash_top_items
tagihan dari pabrik plastik udah dateng 4,5jt, masukin | pi_create
foto printer di inventaris salah, hapus fotonya | gi_item_image_delete
pergerakan stok manual kemarin salah jumlah, betulin jadi 40 | inv_mov_update
barang apa aja yg udah kita balikin ke supplier bulan ini | pret_list
proforma yg masih draft buat pak Anton dihapus aja | proforma_delete
tarif ppn di sistem skrg berapa persen | tax_get_config
nomor rangka mobil avanza salah, ganti | ga_veh_update
pengembalian dp dari supplier yg tercatat kemarin ternyata salah, batalin | vdep_refund_payment_cancel
catatan pajak motor dobel, hapus satu | ga_veh_delete_tax
ada pengajuan pajak kendaraan yg belum diproses? | ga_veh_tax_requests
gudang lama di jl. mawar udah ga ada, hapus dari sistem | wh_delete
kita punya gudang di mana aja | wh_list
mulai skrg PO di atas 25 juta harus disetujui direktur | appr_rule_create
proforma yg belum dibayar pelanggan mana aja | proforma_list
kita sewa ruko 2 tahun mulai januari 60jt, catet kontraknya | ga_bld_add_rental
draft buku kas yg tadi salah foto, buang aja | kas_draft_buang
tgl jatuh tempo pajak truk keliru, harusnya 12 maret | ga_veh_update_tax
total aset sama utang perusahaan per akhir tahun | rpt_balance_sheet
laporan kasbon andi kurang nota parkir, suruh benerin dulu | payreq_settlement_return
bulan ini ada berapa perbaikan yg selesai dan habis biaya berapa | gm_wo_summary
minggu lalu kita produksi apa aja | prod_run_list
`);
