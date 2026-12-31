// Requests by the way people put them, not by module: written after a measurement with requests from outside this
// repository found 34 of 40. That measurement gave the kinds of misses, never the sentences.
// Every batch was written before it was scored and then became tuning material; "first score" is what it found
// at that moment, "before" is the version of the ranking that the measurement was about. The author of the
// ranking wrote them. Names of people and companies are invented.

import { parseRequests, type SearchRequest } from './toolSearchRequests';

/** Name of the batch -> its requests. */
export const STORY_REQUESTS: Record<string, SearchRequest[]> = {
  // first score 5 of 12, 28 of 71 for the first six batches together
  'an outcome told as a story': parseRequests(`
toko sinar akhirnya deal sama harga yang kita tawarkan | quot_accept
pembeli dari solo bilang harganya cocok, jadi ambil | quot_accept so_create
customer bilang penawaran kita kemahalan, tidak jadi | quot_reject inq_set_status
mereka pilih pemasok lain, penawaran kita kalah | quot_reject inq_set_status
penawarannya sudah dioke pelanggan | quot_accept
pak direktur tidak mengizinkan pengajuan dana itu | payreq_reject
atasan sudah oke dengan reimburse saya | payreq_approve payreq_list
supplier tidak sanggup kirim sisanya, PO dianggap selesai | po_close
the customer agreed to our quotation | quot_accept
the client turned down our offer | quot_reject
bengkel bilang mesinnya sudah beres | gm_wo_complete
calon pelanggan itu akhirnya beli di tempat lain | inq_set_status quot_reject
`),
  // Written for step 12, before its tools were scored.
  'rests, consigned goods and VAT': parseRequests(`
customer cuma terima 95 dari 100 sak, sisa surat jalannya tidak usah ditagih | do_close_remainder
tutup sisa surat jalan yang tidak ditagih | do_close_remainder
sisa surat jalan yang ditutup kemarin mau ditagih lagi | do_reopen_remainder
surat jalan mana saja yang belum ditagih dari semua customer | do_unbilled do_pending rpt_dash_pending_do
isi harga surat jalan itu 12 ribu per kilo | do_set_prices
siapa yang transfernya kelebihan | pay_rests
kembalikan kelebihan bayar customer itu | pay_rest_decide
batalkan keputusan kelebihan bayar tadi | pay_rest_decision_cancel
tandai barang-barang ini kena PPN | inv_items_vat_status
gudang mana yang belum opname bulan ini | opn_by_warehouse
berapa susut stok bulan lalu | opn_shrinkage
aset apa saja yang dijual atau dibuang tahun ini | fa_disposals
akrual apa yang ikut diposting kalau periode dikunci | period_lock_accruals
which deliveries are not invoiced yet | do_unbilled do_pending rpt_dash_pending_do
`),
  'a document to pass on': parseRequests(`
pak hendra minta file invoice yang kemarin, mau saya wa | doc_pdf_get
minta softcopy surat jalan buat dikirim ke bu rina lewat email | doc_pdf_get
kirim penawaran ke pak joko lewat whatsapp, butuh pdfnya | doc_pdf_get quot_send
bu sari telepon minta salinan kwitansi | doc_pdf_get
mau forward PO ke supplier via WA | doc_pdf_get
saya butuh berkas laporan laba rugi untuk dikirim ke bank | doc_pdf_get rpt_profit_loss
email the invoice to the customer, I need the file | doc_pdf_get
tolong siapkan dokumen invoice yang bisa saya teruskan ke pelanggan | doc_pdf_get
file nota yang dilampirkan di pembayaran itu mana | att_list att_download_link att_invoice_related
bu ani mau lihat invoice bulan lalu di hp, kirimkan filenya | doc_pdf_get
`),
  'a new record with its details': parseRequests(`
tambah pelanggan baru toko jaya, telepon 0812345678, alamat jalan merdeka 5 | party_create
daftarkan supplier CV Tani Makmur, NPWP 01.234, kontak pak dedi | party_create
input customer baru namanya bu lastri nomor wa 081298 | party_create
buat barang baru beras premium 5 kg harga jual 70 ribu stok minimum 20 | inv_item_create
tambah gudang baru di jalan pahlawan, penanggung jawab pak tono | wh_create
catat pemasok baru: UD Sumber Rejeki, email sumber@contoh.id, hp 0857 | party_create
new supplier Green Farm, phone 555-1234, address 12 Main St | party_create
simpan nomor hp pak rudi, bagian pembelian di toko maju | crm_contact_create
daftarin mesin giling baru kapasitas 2 ton per jam | mach_create
tambah kendaraan baru truk hino plat BE 1234 | ga_asset_create ga_veh_update fa_create
bikin akun baru biaya parkir nomor 6-1050 | coa_create
ada langganan baru, bu yuni, alamatnya di pasar baru, telponnya 0813 | party_create
`),
  'what lies ahead': parseRequests(`
minggu depan kita harus bayar siapa saja | get_payable_schedule rpt_dash_upcoming_due
supplier mana yang harus dilunasi bulan depan | get_payable_schedule rpt_dash_upcoming_due
sampai akhir bulan ini ada kewajiban bayar ke siapa saja | get_payable_schedule rpt_dash_upcoming_due
who do we have to pay next week | get_payable_schedule rpt_dash_upcoming_due
customer mana yang harus bayar minggu depan | get_receivable_schedule rpt_dash_upcoming_due
uang yang bakal masuk dari pelanggan bulan depan | get_receivable_schedule rpt_dash_upcoming_due
7 hari ke depan ada tagihan apa yang harus dibayar | get_payable_schedule rpt_dash_upcoming_due
servis mesin apa saja yang jadwalnya minggu depan | gm_schedules rpt_dash_maintenance
pajak kendaraan yang harus dibayar bulan depan | ga_veh_fleet ga_veh_fleet_summary ga_veh_taxes rpt_dash_maintenance
sewa gedung yang habis tahun depan | ga_bld_rentals
siapa saja pemasok yang mesti kita transfer lusa | get_payable_schedule rpt_dash_upcoming_due
invoices we need to pay this week | get_payable_schedule rpt_dash_upcoming_due
barang apa yang akan datang minggu depan | rpt_po_outstanding po_list
`),
  'a process told by its quantities': parseRequests(`
10 ton gabah jadi 6 ton beras, simpan dulu jangan diposting | prod_draft_create
tadi pagi masuk 5 ton gabah keluar 3 ton beras dan 500 kilo dedak | prod_draft_create
dari 200 karung padi dapat 120 karung beras | prod_draft_create
2 ton jagung digiling jadi 1,8 ton tepung | prod_draft_create
pakai 1000 kg sekam menghasilkan 900 kg pelet, catat sementara | prod_draft_create
used 4 tons of paddy and got 2.5 tons of rice | prod_draft_create
shift malam habis 3 ton bahan, hasilnya 2 ton | prod_draft_create
50 sak beras dipindah dari gudang utama ke gudang cabang | stf_create
stok di sistem 100 sak tapi di gudang cuma 95 | opn_create inv_mov_create
beras 3 karung basah kena hujan, tidak bisa dijual | inv_mov_create
truk isi solar 80 liter 600 ribu | ga_veh_add_fuel_log
beli gabah 8 ton dari pak karno, barangnya sudah di gudang | gr_create
`),
  'off the books': parseRequests(`
laptop lama sudah tidak ada, keluarkan dari daftar aset | fa_dispose ga_asset_update ga_asset_bulk_delete
mobil box sudah laku, coret dari daftar aset | fa_dispose
supplier ini sudah bangkrut, tidak usah ada di daftar lagi | party_delete party_update
barang ini sudah tidak kita jual, hilangkan dari daftar | inv_item_delete inv_item_update
mesin lama sudah dibuang, jangan muncul lagi di daftar mesin | mach_delete mach_update
pak budi sudah keluar dari toko maju, copot dari kontak | crm_contact_delete crm_contact_update
genset kantor hilang dicuri, bereskan catatannya | fa_dispose
the old truck was scrapped, take it off the asset register | fa_dispose
gudang sewaan sudah dikembalikan, tidak dipakai lagi | wh_update wh_delete ga_bld_end_rental
meja rusak parah sudah dibuang, keluarkan dari inventaris | fa_dispose ga_asset_bulk_delete ga_asset_update ga_asset_set_condition
jasa angkut sudah tidak ditawarkan, singkirkan dari daftar jasa | svc_delete svc_update
polis asuransi yang dobel dibuang saja | ga_veh_delete_insurance
`),
  // first score 29 of 36, before: 20
  'the same six ways again': parseRequests(`
pelanggan sudah tanda tangan penawaran kita | quot_accept
ternyata customer keberatan dengan harganya dan mundur | quot_reject inq_set_status
bos menolak permintaan barang itu | gmr_reject appr_reject
pemasok menaikkan harga di tagihan yang sudah kita catat | pi_revise_price
proyeknya selesai, uang jaminan kita sudah dikembalikan | pg_settle
the buyer said yes to the offer | quot_accept
minta pdf penawaran buat pak anton | doc_pdf_get
kirimin saya salinan PO yang kemarin | doc_pdf_get
bu maya minta neraca dalam bentuk pdf | doc_pdf_get rpt_balance_sheet
bisa minta surat jalannya? mau dikasih ke sopir lewat wa | doc_pdf_get
share the delivery note with the warehouse by email | doc_pdf_get
cetakkan kwitansi untuk pak surya | doc_pdf_get
ada supplier baru, PT Agro Sentosa, bayarnya tempo 30 hari, telp 0721 | party_create
register a new item: rice bran, unit kg, category by-product | inv_item_create
tambah jasa baru ongkos bongkar tarif 50 ribu | svc_create
buatkan data pelanggan untuk warung bu tini, email dan nomornya menyusul | party_create
gudang baru kita di natar, tolong dimasukkan ke sistem | wh_create
input barang baru dedak satuan kg | inv_item_create
utang yang mesti dibereskan dalam dua minggu ini | get_payable_schedule rpt_dash_upcoming_due
kita bakal terima uang dari siapa saja minggu depan | get_receivable_schedule rpt_dash_upcoming_due
besok ada yang harus dibayar tidak | get_payable_schedule rpt_dash_upcoming_due
bills coming up in the next ten days | get_payable_schedule rpt_dash_upcoming_due
pembayaran ke pemasok yang akan datang | get_payable_schedule rpt_dash_upcoming_due
dokumen izin apa yang harus diperpanjang tahun depan | gd_list gd_summary
kemarin giling 7 ton, dapat berasnya 4,3 ton | prod_draft_create
bahan 500 kg sekam hasil 430 kg pellet, belum mau diposting | prod_draft_create
turned 300 kg of corn into 280 kg of flour | prod_draft_create
menghabiskan 12 karung bahan untuk 9 karung hasil jadi | prod_draft_create
dari gudang A diangkut 40 karung ke gudang B | stf_create
yang datang 95 sak padahal pesan 100 | gr_create rpt_po_outstanding
mesin jahit karung sudah dijual, hapus dari aset | fa_dispose
customer lama yang sudah tutup usahanya, bersihkan dari data | party_delete party_update
komputer admin rusak total, tidak bisa dipakai lagi, keluarkan dari pembukuan | fa_dispose
kontak pak yanto sudah tidak berlaku | crm_contact_delete crm_contact_update
we no longer sell this product, take it out | inv_item_delete inv_item_update
motor operasional hilang | fa_dispose
`),
  // first score 32 of 39, before: 32
  'an ordinary week': parseRequests(`
sudah berapa kali customer ini telat bayar | si_list rpt_aging party_open_invoices party_get rpt_dash_overdue
tolong bikinin tagihan buat pengiriman kemarin | si_create
SO nya pak hadi sudah dikirim semua belum | so_get so_list
gabah dari pak slamet sudah diterima belum | gr_list po_get po_list rpt_po_outstanding
bayar listrik 2 juta dari kas kecil | pay_record je_create
uang kas kecil keluar buat apa saja minggu ini | pay_ledger pay_list rpt_ledger_detail kas_draft_list
bank BCA beda sama pembukuan, tolong dicek | recon_create recon_list recon_get recon_match get_cash_position
lunasi hutang ke UD Berkah pakai transfer mandiri | pay_record
ada berapa invoice yang belum lunas | si_list si_summary pi_list pi_summary party_open_invoices rpt_aging
nyicil bayar ke pemasok 5 juta dulu | pay_record
PO nomor 12 isinya apa | po_get
ganti jumlah barang di sales order | so_update
untung kita per produk berapa | rpt_profitability_sku rpt_hpp
beban gaji bulan ini masuk akun mana | coa_flat coa_list kas_daftar_akun rpt_dash_expense_breakdown rpt_ledger_detail
modal untuk 1 kg beras berapa | rpt_production_cost_summary rpt_hpp inv_item_batches
buat jadwal perawatan genset tiap 3 bulan | gm_schedule_create
sparepart apa saja yang dipakai di perbaikan ini | gm_wo_get
beli kertas dan tinta, minta dulu | gmr_create payreq_create
truk mana yang paling boros | ga_veh_fleet_report
bpkb dan stnk disimpan di data mana | ga_veh_get gd_list ga_veh_taxes
kasbon saya sudah disetujui belum | payreq_list payreq_get
kembalikan sisa uang dinas | payreq_settlement_submit payreq_settlement_save
pindah buku dari bca ke mandiri | pay_record
hitung ulang stok di gudang utama | opn_create
batalkan retur dari customer | sret_cancel
penyusutan mobil box per bulan berapa | fa_get
omzet hari ini | si_summary rpt_daily rpt_dashboard
sales mana yang pegang toko makmur | crm_party_overview party_get
ingatkan saya follow up toko abadi | crm_activity_create crm_followup_list inq_update
siapa pembeli terbesar tahun lalu | rpt_dash_top_customers
ongkos angkut gabah dimasukkan ke harga barang | gr_landed_targets pi_create
jangan ada yang bisa ubah data bulan lalu | period_lock_set
laporan keuangan untuk bank | rpt_balance_sheet rpt_profit_loss doc_pdf_get
barang titipan surat jalan sementara mana yang belum resmi | tdn_list tdn_summary
salah pilih customer di surat jalan | do_update do_cancel
diskon untuk toko baru di penawaran | quot_update quot_create
kapan terakhir mesin 2 diservis | gm_wo_list gm_schedules
naikkan batas persetujuan PO jadi 20 juta | appr_rule_update
tutup sisa tagihan 500 perak | si_close_remainder
`),
  // first score 40 of 44, before: 40
  'another ordinary week': parseRequests(`
tolong cek pembayaran dari toko sejahtera sudah masuk apa belum | pay_list pay_ledger party_open_invoices pay_get si_list
faktur dari supplier salah harga satuannya | pi_revise_price pi_cancel
buatkan pesanan penjualan 20 karung untuk pak eko | so_create
siapa saja karyawan yang masih bawa uang kantor | payreq_advances_ledger payreq_advances_summary
barang yang paling untung apa | rpt_profitability_sku rpt_hpp
rugi laba tahun lalu dibanding tahun ini | rpt_profit_loss rpt_dash_monthly_profit rpt_dash_charts
masukkan saldo awal piutang | coa_set_balance
bayar pajak kendaraan truk | ga_veh_create_tax_request ga_veh_add_tax eambill_pay
laporan kinerja mesin minggu ini | prod_dash_oee prod_dash_production
gudang mana yang paling banyak isinya | wh_list wh_stock_snapshot wh_get inv_dash_top_items
ada stok yang selisih waktu opname kemarin | opn_get opn_list
pasang bukti transfer di pembayaran ini | att_upload
tolak PO yang diajukan andi | appr_reject
ganti nama gudang | wh_update
nota dari toko besi mau dibayar pakai kas | pay_record kas_buat_draft_dari_baris pi_create payreq_create
berapa liter solar yang dipakai bulan ini | ga_veh_fuel_logs ga_veh_report ga_veh_fleet_report
pelanggan minta retur sebagian | sret_create
uang muka dari pak joni dipakai untuk melunasi invoice | cdep_apply
bayar DP ke supplier mesin | pay_record
sisa DP pak joni masih berapa | cdep_balance cdep_list party_get
tagihan yang sudah lewat sebulan belum dibayar | rpt_dash_overdue rpt_aging si_list pi_list get_receivable_schedule get_payable_schedule
hapus barang yang dobel | inv_item_delete inv_item_update
kenapa laba bulan ini turun | rpt_profit_loss rpt_dash_monthly_profit rpt_dash_charts
simpan sertifikat halal yang baru terbit | gd_create
tambah lokasi baru untuk aset | gam_location_create
surat jalan nomor 45 sopirnya diganti | do_patch do_update
minta persetujuan untuk belanja di atas 10 juta | payreq_create payreq_submit appr_request_create po_submit
aset apa saja yang ada di cabang metro | ga_asset_list
ikut sertakan ongkir di invoice pembelian | gr_landed_targets pi_create
cek duplikat pelanggan sebelum ditambah | party_similar
print purchase order | doc_pdf_get
show me last month's sales | si_summary si_list rpt_daily rpt_dash_charts so_list
which products are running low | rpt_dash_stock_alerts inv_items_list
pay the electricity bill | pay_record payreq_create je_create
move ten bags to the branch warehouse | stf_create
who approved this request | audit_list appr_request_get payreq_get appr_requests_list
undo the stock transfer | stf_cancel
what do we owe to PT Sumber | party_open_invoices rpt_aging get_payable_schedule party_get
start a stocktake | opn_create opn_system_stock
record a new truck service | ga_veh_add_service
how is the business doing | rpt_dashboard rpt_daily rpt_profit_loss
make a price offer for toko indah | quot_create
is the october period locked | period_lock_get
assets that need maintenance | gm_schedules rpt_dash_maintenance gm_wo_list
`),
  // first score 37 of 44, before: 34
  'a third ordinary week': parseRequests(`
rekanan kita sudah sepakat dengan harga penawaran kemarin | quot_accept
toko anugerah batal, katanya dapat harga lebih murah di tempat lain | quot_reject inq_set_status so_cancel quot_cancel
supplier setuju menurunkan harga di faktur | pi_revise_price
finance sudah oke, kasbonnya tinggal dicairkan | payreq_pay
boleh minta invoice pdf-nya buat pak lurah | doc_pdf_get
saya perlu cetakan surat jalan untuk sopir | doc_pdf_get
teruskan laporan stok ke bos | doc_pdf_get wh_stock_snapshot inv_items_list
pelanggan baru: ibu ratna, jualan beras di pasar tugu, wa 0822 | party_create
masukin karyawan toko jaya bernama dedi sebagai kontak, hp 0811 | crm_contact_create
rekening bank baru BRI nomor 1234 tolong dibuatkan akunnya | coa_create
siapa yang jatuh tempo minggu depan | get_receivable_schedule get_payable_schedule rpt_dash_upcoming_due
kebutuhan uang untuk bayar supplier bulan depan | get_payable_schedule rpt_dash_upcoming_due
cicilan yang harus kita lunasi sebelum tanggal 10 | get_payable_schedule rpt_dash_upcoming_due
payments due next month | get_payable_schedule rpt_dash_upcoming_due
kemarin olah gabah 6000 kg hasilnya beras 3900 kg | prod_draft_create
habis 40 sak bahan baku, jadi 32 sak barang jadi | prod_draft_create
pagi ini produksi 3 ton beras dari 5 ton gabah, belum final | prod_draft_create
ban serep truk sudah tidak ada, hapus catatannya | ga_veh_delete_tire ga_veh_update_tire
kursi patah sudah kita buang, hapus asetnya | fa_dispose ga_asset_bulk_delete
bersihkan daftar supplier yang tidak pernah dipakai | party_delete party_update party_search
cabut akses gudang lama, nonaktifkan | wh_update
bukti bayar pajak bulan lalu dilampirkan ke mana | att_list att_upload
stok pupuk tinggal berapa sak | inv_items_list wh_stock_snapshot inv_item_stock_card
bahan baku yang harus dibeli lagi | rpt_dash_stock_alerts inv_items_list
barang keluar gudang tanpa surat jalan, catat | inv_mov_create do_create
rekap pembelian per supplier | rpt_dash_top_vendors pi_summary pi_list
rincian jurnal nomor 88 | je_get
uang muka supplier dikembalikan ke kita | vdep_refund
approval PO saya sampai mana | appr_requests_list po_list po_get appr_pending
berapa persen gabah jadi beras | prod_dash_yield_trend prod_dash_stats prod_run_summary prod_dash_production
perbaikan mesin sudah selesai, tutup WO nya | gm_wo_close gm_wo_complete
permintaan barang ke gudang disetujui | gmr_approve
jual beras 2 ton ke toko sinar tunai | si_create so_create do_create
jurnal gaji otomatis tiap tanggal 25 | rec_create
tahun buku mana yang masih buka | fy_list
undo the payment I just made | pay_cancel
send the quotation to the customer | quot_send
what did we buy from CV Tani last month | pi_list po_list gr_list pi_summary
change the due date on a purchase invoice | pi_update
issue a credit note | sret_create
how much VAT do we need to pay | tax_report
cost of goods for each item | rpt_hpp rpt_profitability_sku
add a phone number for a customer contact | crm_contact_update crm_contact_create
where did the money go this month | rpt_dash_expense_breakdown pay_ledger rpt_cash_flow rpt_dash_cash_flow pay_ledger_summary
`),
  // first score 36 of 39, before: 27
  'a last look': parseRequests(`
toko makmur jaya bilang oke sama harga yang kita ajukan | quot_accept
yang di palembang tidak jadi ambil penawaran kita | quot_reject inq_set_status quot_cancel
pak kepala menolak kasbon saya, tolong dicatat | payreq_reject
teknisi bilang perbaikannya sudah kelar | gm_wo_complete
our offer lost to a competitor | quot_reject inq_set_status
pak lukman nunggu file penawarannya di whatsapp | doc_pdf_get
saya mau kirim invoice ini ke email akunting mereka | doc_pdf_get
butuh laba rugi versi pdf buat rapat | doc_pdf_get rpt_profit_loss
tolong unduhkan surat jalan pak darto | doc_pdf_get
catatkan pembeli baru, namanya haji umar, rumahnya di kalianda, nomornya 0813 | party_create
register supplier Delta Packaging, contact Mr Lee, terms 14 days | party_create
barang baru: karung 25 kg, satuan lembar, harga beli 2000 | inv_item_create
akhir bulan nanti kita mesti setor ke siapa saja | get_payable_schedule rpt_dash_upcoming_due
minggu depan siapa yang bakal bayar ke kita | get_receivable_schedule rpt_dash_upcoming_due
berapa yang harus kita siapkan untuk hutang bulan depan | get_payable_schedule rpt_dash_upcoming_due
what bills are due this friday | get_payable_schedule rpt_dash_upcoming_due
gabah 9 ton masuk mesin, keluar beras 5,5 ton | prod_draft_create
tadi 15 karung bahan habis dan jadi 11 karung, disimpan saja dulu | prod_draft_create
hari ini dari 4 ton jagung dapat 3 ton pakan | prod_draft_create
ac ruang rapat sudah dijual ke tetangga, coret saja | fa_dispose
printer lama dihibahkan, tidak tercatat lagi sebagai milik kita | fa_dispose
pemasok yang ini sudah tidak kerja sama lagi, hapus saja | party_delete party_update
buang akun beban yang tidak pernah kepakai | coa_delete coa_update
berapa sisa hutang kita ke pak karno | party_get party_open_invoices rpt_aging get_payable_schedule
surat jalan hari ini ada berapa | do_list
order dari toko baru, 30 sak beras | so_create
customer bayar pakai transfer tapi lebih 5 ribu | pay_record
pindahkan 20 sak dari gudang depan ke belakang | stf_create
cek invoice pembelian sesuai PO atau tidak | pi_match_preview pi_get
mesin 3 bocor lagi | gm_wo_create
oli truk terakhir diganti kapan | ga_veh_oil_logs ga_veh_report
setujui PO pak rudi | appr_approve
hari ini uang masuk berapa | pay_ledger_summary pay_ledger rpt_dash_cash_flow rpt_daily pay_list rpt_cash_flow
invoice ini kenapa belum lunas | si_get pi_get party_open_invoices si_list pi_list
kasbon dinas ke medan 3 juta | payreq_create
bagian mana yang paling banyak makan biaya | rpt_dash_expense_breakdown
salah masukkan pembayaran supplier, hapus | pay_cancel
show stock movements for rice this week | inv_mov_list inv_item_stock_card
reopen last year's books | fy_reopen
`),
};
