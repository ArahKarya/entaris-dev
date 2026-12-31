// Where the documented parameters of a tool differ from its route on purpose, each with the reason.
// `ai-tools:check` fails on any other difference (catalog/paramCheck.ts) and on an entry here that no
// longer applies; the MCP layer reads NOT_OFFERED and OPEN_FIELDS before it calls a name unknown.

type Reasons = Readonly<Record<string, string>>;

/** The route reads this name although the tool does not offer it: never reported as ignored. */
export const NOT_OFFERED: Reasons = {
  'coa_set_balance.throughLock': 'rutenya menolak sesi AIRA (OPENING_LOCK_RIGHT)',
  'ga_veh_fleet.q': 'nama lama untuk search',
  'gd_summary.expiringDays': 'saringan lama daftar dokumen; di ringkasan memakai expiry',
  'gd_summary.expiringSoon': 'saringan lama daftar dokumen; di ringkasan memakai expiry',
  'gd_summary.q': 'nama lama untuk search',
  'gi_items_summary.q': 'nama lama untuk search',
  'rpt_aging.date': 'nama lama untuk asOf',
  'set_company_update.defaultCurrency': 'nama lama untuk currency; server selalu menyimpan IDR',
  'set_company_update.name': 'nama lama untuk companyName',
  'tdn_list.dateFrom': 'nama lama untuk startDate',
  'tdn_list.dateTo': 'nama lama untuk endDate',
};

/** The route's schema accepts this name but the route does nothing with it. */
export const NOT_USED: Reasons = {
  'ga_asset_bulk_update.condition': 'isi argumen data, bukan argumen tersendiri',
  'ga_asset_bulk_update.status': 'isi argumen data, bukan argumen tersendiri',
  'ga_veh_update_service.accountId': 'hanya dipakai saat log dibuat (ga_veh_add_service)',
  'ga_veh_update_service.creditAccountId': 'hanya dipakai saat log dibuat (ga_veh_add_service)',
  'ga_veh_update_service.postJournal': 'hanya dipakai saat log dibuat (ga_veh_add_service)',
  'gmr_summary.status': 'ringkasan menghitung semua status, jadi filter ini tidak dipakai',
  'gr_landed_targets.page': 'rutenya hanya memakai limit',
  'opn_create.items.unitCost': 'opname tidak menilai ulang stok; nilai dihitung server',
  'opn_draft_create.items.unitCost': 'opname tidak menilai ulang stok; rutenya menolak kolom ini',
  'opn_draft_update.items.unitCost': 'opname tidak menilai ulang stok; rutenya menolak kolom ini',
  'payreq_settlement_approve.duplicateInvoices': 'skema yang sama dengan payreq_approve; langkah ini hanya memakai note',
  'payreq_settlement_approve.duplicateReason': 'skema yang sama dengan payreq_approve; langkah ini hanya memakai note',
  'proforma_update.quotationId': 'asal proforma tidak bisa diganti sesudah dibuat',
  'proforma_update.salesOrderId': 'asal proforma tidak bisa diganti sesudah dibuat',
};

/**
 * Request fields of step 12 whose tool does not offer them yet, with the lane that makes the route read them.
 * A lane that adds a field adds its row here; lane L14 gives the tools the fields and empties the list.
 */
export const S12_PENDING_PARAMS: Reasons = {
  'do_create.items.price': 'L1',
  'do_create.items.priceDiscount': 'L1',
  'do_create.items.priceTaxPct': 'L1',
  'do_create.noteType': 'L1',
  'do_update.items.price': 'L1',
  'do_update.items.priceDiscount': 'L1',
  'do_update.items.priceTaxPct': 'L1',
  'do_update.noteType': 'L1',
  'fa_create.isLandOrBuilding': 'L5',
  'fa_create.purchasePrice': 'L8',
  'fa_create.vatAmount': 'L8',
  'fa_create.vatPct': 'L8',
  'fa_create.vatTreatment': 'L8',
  'fa_dispose.disposalProof': 'L8',
  'fa_import.assets.bookValue': 'L8',
  'fa_import.assets.isLandOrBuilding': 'L5',
  'fa_import.assets.purchasePrice': 'L8',
  'fa_import.assets.vatAmount': 'L8',
  'fa_import.assets.vatPct': 'L8',
  'fa_import.assets.vatTreatment': 'L8',
  'fa_import.controlTotals': 'L8',
  'fa_update.isLandOrBuilding': 'L5',
  'fy_reopen.fromDay': 'L3',
  'fy_reopen.untilDay': 'L3',
  'inv_item_create.vatStatus': 'L7',
  'inv_item_update.vatStatus': 'L7',
  'inv_items_list.ownerId': 'L9',
  'inv_items_list.vatStatus': 'L7',
  'inv_items_summary.ownerId': 'L9',
  'inv_items_summary.vatStatus': 'L7',
  'je_create.controlReason': 'L3',
  'je_create.originFiscalYearId': 'L3',
  'je_list.controlOnly': 'L3',
  'opn_create.items.reason': 'L4',
  'opn_create.ownerPartyId': 'L9',
  'opn_draft_create.items.reason': 'L4',
  'opn_draft_create.ownerPartyId': 'L9',
  'opn_draft_update.items.reason': 'L4',
  'opn_system_stock.ownerPartyId': 'L9',
  'pi_create.items.vatTreatment': 'L2',
  'pi_revise_preview.lines.vatTreatment': 'L2',
  'pi_revise_price.lines.vatTreatment': 'L2',
  'po_create.items.vatTreatment': 'L2',
  'po_update.items.vatTreatment': 'L2',
  'prod_draft_create.consignmentOwnerId': 'L9',
  'prod_draft_update.consignmentOwnerId': 'L9',
  'prod_run_update.consignmentOwnerId': 'L9',
  'set_company_update.defaultVatPct': 'L7',
  'set_company_update.deliveryAccrualFrom': 'L7',
  'set_company_update.pkpSince': 'L7',
  'set_company_update.pkpUntil': 'L7',
  'set_company_update.purchaseMonthDepreciationFrom': 'L7',
  'set_company_update.sharedVatCreditPct': 'L7',
  'set_company_update.taxStatus': 'L7',
  'si_create.consignmentReturnId': 'L9',
  'so_create.items.taxPct': 'L7',
  'so_update.items.taxPct': 'L7',
  'sret_create.buyerNoteNumber': 'L10',
  'sret_create.deliveryOrderId': 'L10',
  'sret_create.items.deliveryOrderItemId': 'L10',
  'sret_invoices.source': 'L10',
  'sret_preview.buyerNoteNumber': 'L10',
  'sret_preview.deliveryOrderId': 'L10',
  'sret_preview.items.deliveryOrderItemId': 'L10',
  'svc_create.vatStatus': 'L7',
  'svc_update.vatStatus': 'L7',
};

const UNION = 'skema rute berupa union; pembaca statis hanya melihat bentuk pertamanya';

/** The tool offers this name and the route reads it, but the static reader cannot see that. */
export const NOT_SEEN: Reasons = {
  'fa_confirm_legacy.acquisitionJournalEntryId': UNION,
  'fa_confirm_legacy.closedMonths': UNION,
  'fa_confirm_legacy.openingAccumulated': UNION,
  'fa_confirm_legacy.remainingMonths': UNION,
  'tdn_link.deliveryOrderId': 'skemanya ditulis langsung di dalam handler',
};

/** Documented fields inside these params are examples: the route takes others too, so no name in them is unknown. */
export const OPEN_FIELDS: Reasons = {
  'kas_buat_draft_dari_baris.rows': 'baris dibaca toleran (nama kolom Indonesia dan Inggris)',
  'kas_draft_tambah_baris.rows': 'baris dibaca toleran (nama kolom Indonesia dan Inggris)',
  'rec_create.templateData': 'isinya mengikuti templateType; yang tertulis hanya bentuk jurnal',
  'rec_update.templateData': 'isinya mengikuti templateType; yang tertulis hanya bentuk jurnal',
};

const REPLACES = 'rutenya mengganti seluruh isian: yang tidak dikirim sudah menjadi kosong';
const ACTION = 'isian sekali jalan dari sebuah tindakan, bukan kolom yang diubah';

/** Tools that change something and whose route accepts null, but that do not offer `kosongkan` for (all of) it. */
export const NOT_CLEARABLE: Reasons = {
  ...Object.fromEntries([
    'crm_contact_update', 'do_update', 'ga_bld_update', 'ga_eqp_update', 'ga_veh_update', 'gmr_update', 'inq_update',
    'inv_mov_update', 'payreq_settlement_save', 'payreq_update', 'po_update', 'prod_draft_update', 'prod_run_update',
    'proforma_update', 'quot_update', 'set_company_update', 'so_update', 'tdn_update',
  ].map((name) => [name, REPLACES])),
  ...Object.fromEntries([
    'cdep_cancel', 'gm_wo_complete', 'gmr_receive_item', 'inq_set_status', 'je_cancel', 'pg_cancel', 'stf_cancel', 'vdep_cancel',
  ].map((name) => [name, ACTION])),
  ga_asset_update: 'customFields: rutenya tidak mengubah apa pun untuk null',
  gam_asset_cat_update: 'rutenya tidak mengubah apa pun untuk null',
  gam_doctype_update: 'customFieldsSchema: rutenya tidak mengubah apa pun untuk null',
  gd_update: 'customFields: rutenya tidak mengubah apa pun untuk null',
  period_lock_set: 'membuka kunci memakai argumen clear',
  stf_update: 'rutenya tidak mengubah apa pun untuk null',
};
