/**
 * Frozen expectations of the "Langsung" parity test (plan step 13 §2.11, P1 and P11): the tools of
 * local/s10-top before step 13, by what a call does today, and the decision rule of that code. Rows
 * may be added for new tools; changing or removing one needs an owner decision.
 */
import type { AiraTier } from '../../mcp/constants';
import { queueApproval } from '../../services/approvalGate';
import type { McpToken, Person } from './mcpHarness';
import type { Tx } from './routeHarness';

const names = (text: string): readonly string[] => text.trim().split(/\s+/);

/** Tool names by risk; "Draft" = draftCapable (it only makes a draft or a pending request). */
export const PARITY_TOOLS = {
  read: names(`
    appr_check appr_pending appr_request_context appr_request_get appr_requests_list appr_rules_list att_counts att_download_link att_invoice_related att_list audit_facets audit_get audit_list audit_summary
    cdep_balance cdep_list cdep_refund_list cdep_summary chat_ambil_sesi chat_cari_riwayat coa_flat coa_get_opening coa_list cogs_backfill_list cogs_backfill_summary crm_activity_get crm_activity_list
    crm_contact_list crm_followup_list crm_party_overview crm_reorder_radar crm_sales_users crm_settings_get do_get do_list do_pending doc_pdf_get eambill_list eambill_summary fa_categories fa_dispose_preview
    fa_get fa_list fa_summary_by_category fy_close_checklist fy_list ga_asset_get ga_asset_list ga_asset_next_code ga_bld_get ga_bld_rentals ga_eqp_calibration_logs ga_eqp_get ga_veh_fleet ga_veh_fleet_report
    ga_veh_fleet_summary ga_veh_fuel_logs ga_veh_get ga_veh_incidents ga_veh_inspection_categories ga_veh_inspection_checkpoints ga_veh_inspections ga_veh_insurances ga_veh_oil_logs ga_veh_report
    ga_veh_service_request_get ga_veh_service_requests ga_veh_services ga_veh_tax_request_get ga_veh_tax_requests ga_veh_taxes ga_veh_tires gam_asset_categories gam_branches gam_cost_centers gam_document_types
    gam_inventory_categories gam_locations gd_get gd_list gd_summary get_cash_position get_payable_schedule get_receivable_schedule get_trial_balance gi_dashboard gi_export gi_item_get gi_items gi_items_summary
    gi_low_stock gi_movements gm_schedules gm_wo_get gm_wo_list gm_wo_summary gmr_get gmr_list gmr_summary gr_get gr_landed_targets gr_list gr_pending hc_preview hc_run inq_get inq_list inq_stats inq_summary
    inv_dash_by_category inv_dash_metrics inv_dash_movement_trend inv_dash_recent_movements inv_dash_stock_value inv_dash_top_items inv_item_batches inv_item_stock_card inv_items_list inv_items_summary inv_mov_get
    inv_mov_list inv_mov_summary je_get je_list kas_daftar_akun kas_daftar_karyawan kas_draft_get kas_draft_list kas_pola_terpelajari mach_get mach_list notif_list notif_types notif_unread_count opn_get opn_list
    opn_system_stock party_dashboard party_get party_open_invoices party_search party_similar party_summary pay_cash_journals pay_get pay_ledger pay_ledger_summary pay_list payreq_advances_ledger
    payreq_advances_summary payreq_get payreq_list payreq_meta payreq_settlement_preview payreq_summary payreqtype_list period_lock_get pg_get pg_list pg_summary pi_get pi_list pi_match_preview pi_revise_preview
    pi_summary po_get po_list pret_eligible pret_get pret_list pret_sources prod_cost_list prod_dash_oee prod_dash_production prod_dash_stats prod_dash_yield_trend prod_draft_get prod_draft_list prod_proc_list prod_run_get
    prod_run_list prod_run_summary proforma_convert_payload proforma_get proforma_list quot_convert_payload quot_get quot_list quot_stats quot_summary rec_list recon_get recon_list rpt_aging rpt_balance_sheet
    rpt_cash_flow rpt_daily rpt_dash_aging_summary rpt_dash_cash_flow rpt_dash_charts rpt_dash_expense_breakdown rpt_dash_financial_ratios rpt_dash_maintenance rpt_dash_monthly_profit rpt_dash_negative_stock
    rpt_dash_overdue rpt_dash_pending_do rpt_dash_stock_alerts rpt_dash_top_customers rpt_dash_top_vendors rpt_dash_upcoming_due rpt_dashboard rpt_fa_dashboard rpt_hpp rpt_ledger_book rpt_ledger_detail
    rpt_po_outstanding rpt_production_cost_summary rpt_profit_loss rpt_profitability_sku rpt_supplier_performance search_global set_company_get si_get si_list si_summary so_get so_list so_summary sret_eligible
    sret_get sret_invoices sret_list sret_preview stf_get stf_list svc_list sysacct_get tax_get_config tax_report tdn_get tdn_linkable tdn_list tdn_summary vdep_balance vdep_list vdep_refund_list vdep_summary wh_get wh_list
    wh_stock_snapshot
  `),
  write: names(`
    coa_create coa_update crm_activity_delete crm_contact_delete crm_party_bulk_owner do_from_invoice do_patch fa_update fy_create ga_asset_bulk_update ga_asset_create ga_asset_delete_photo ga_asset_set_condition
    ga_asset_update ga_bld_add_rental ga_bld_end_rental ga_bld_update ga_bld_update_rental ga_eqp_add_calibration ga_eqp_update_calibration ga_eqp_update ga_veh_add_fuel_log ga_veh_add_incident ga_veh_add_inspection ga_veh_add_insurance
    ga_veh_add_oil_log ga_veh_add_tax ga_veh_add_tire ga_veh_assign_driver ga_veh_delete_fuel_log ga_veh_delete_incident ga_veh_delete_inspection ga_veh_delete_inspection_photo ga_veh_delete_oil_log
    ga_veh_delete_tire ga_veh_update ga_veh_update_incident ga_veh_update_insurance ga_veh_update_service ga_veh_update_tax ga_veh_update_tire gam_asset_cat_create gam_asset_cat_delete gam_asset_cat_update
    gam_branch_create gam_branch_delete gam_branch_update gam_cc_delete gam_cc_update gam_cost_center_create gam_doctype_create gam_doctype_delete gam_doctype_update gam_invcat_create gam_invcat_delete
    gam_invcat_update gam_location_create gam_location_delete gam_location_update gd_create gd_update gi_item_create gi_item_image_delete gi_item_update gm_schedule_create gm_schedule_update gm_wo_assign
    gm_wo_close gm_wo_complete gm_wo_start gmr_procurement_update inq_convert_payload inq_delete inq_link inq_set_status inv_item_create inv_item_update kas_draft_konfirmasi_duplikat mach_create mach_update
    notif_read notif_read_all party_create party_update payreq_attachment_delete payreq_set_accounts payreqtype_create payreqtype_delete payreqtype_update pi_update prod_cost_create prod_cost_update
    prod_proc_create prod_proc_update proforma_delete proforma_link proforma_send quot_accept quot_delete quot_link quot_reject quot_send rec_create rec_delete rec_update si_close_remainder si_update so_submit
    stf_mark_printed stf_update svc_create svc_delete svc_update tax_create_config tax_update_config tdn_link wh_create wh_update
  `),
  writeDraft: names(`
    appr_request_create appr_resubmit appr_withdraw att_upload crm_activity_create crm_contact_create crm_contact_update crm_followup_settle crm_party_profile_update ga_veh_create_service_request ga_veh_create_tax_request
    gm_wo_create gmr_create gmr_create_from_wo gmr_submit gmr_update inq_create inq_update kas_buat_draft_dari_baris kas_draft_buang kas_draft_tambah_baris kas_draft_ubah_baris kas_draft_ubah_header
    payreq_attachment_add payreq_create payreq_settlement_save payreq_settlement_submit payreq_submit payreq_update po_create po_delete po_submit po_update prod_draft_create prod_draft_delete prod_draft_update
    proforma_create proforma_update quot_create quot_update recon_add_items recon_create recon_delete recon_match recon_unmatch so_create so_update tdn_create tdn_update
  `),
  critical: names(`
    appr_approve appr_reject appr_request_revision appr_rule_create appr_rule_delete appr_rule_update cdep_apply cdep_apply_cancel cdep_cancel cdep_refund cdep_refund_cancel cdep_refund_payment_cancel coa_delete
    coa_set_balance crm_settings_update do_cancel do_create do_update eambill_cancel eambill_pay fa_cancel_registration fa_confirm_legacy fa_create fa_depreciate fa_depreciate_bulk fa_depreciation_arrears
    fa_depreciation_cancel fa_dispose fa_dispose_cancel fa_import fy_close fy_reopen ga_asset_bulk_delete ga_bld_delete_rental ga_eqp_delete_calibration ga_veh_approve_service ga_veh_approve_tax_request
    ga_veh_cancel_service_journal ga_veh_cancel_service_req ga_veh_cancel_tax_request ga_veh_delete_insurance ga_veh_delete_service ga_veh_delete_tax ga_veh_post_service_journal ga_veh_reject_service
    ga_veh_reject_tax_request gd_delete gi_movement_create gi_stock_set gm_wo_add_parts gm_wo_cancel gmr_approve gmr_cancel gmr_receive_item gmr_reject gr_cancel gr_create inv_item_delete inv_mov_cancel
    inv_mov_create inv_mov_update je_cancel je_create kas_baris_tetapkan_karyawan kas_draft_posting mach_delete opn_cancel opn_create party_delete pay_cancel pay_record payreq_approve payreq_cancel
    payreq_cancel_payment payreq_pay payreq_reject payreq_return payreq_settlement_approve payreq_settlement_cancel_posting payreq_settlement_post payreq_settlement_return period_lock_set pg_cancel pg_create
    pg_settle pg_settlement_cancel pi_cancel po_cancel po_close pret_cancel prod_cost_delete prod_proc_delete prod_run_cancel proforma_cancel quot_cancel rec_execute recon_complete set_company_update si_cancel
    si_close_remainder_cancel si_create so_cancel so_generate_do sret_cancel stf_cancel stf_create sysacct_sweep sysacct_update tax_delete_config tdn_cancel vdep_apply vdep_apply_cancel vdep_cancel vdep_refund
    vdep_refund_cancel vdep_refund_payment_cancel wh_delete
  `),
  criticalDraft: names(`
    ga_veh_add_service pi_create pi_revise_price pret_create prod_draft_post prod_run_update sret_create
  `),
} as const;

export type ParityKind = keyof typeof PARITY_TOOLS;
export type ParitySetting = 'auto' | 'must_approve' | null;
export type ParityDecision = 'execute' | 'queue' | 'deny';

/** What a call did before step 13, for a tool kind, the person's level, a group chat and the Admin's tool setting. */
export function decisionBefore(kind: ParityKind, level: AiraTier, group: boolean, setting: ParitySetting): ParityDecision {
  if (kind === 'read') return 'execute';
  if (level === 'read') return 'deny';
  if (setting === 'must_approve') return 'queue';
  if (setting === 'auto') return 'execute';
  if (level === 'direct' && !group) return 'execute';
  return kind === 'writeDraft' ? 'execute' : 'queue';
}

/**
 * A difference P1 allows (row 8 of the plan's §2.2 table, open question #9): light steps that ran
 * at once on level Langsung only and now do on level Standar too, outside a group chat and unless the
 * Admin set the tool to must_approve.
 */
export const NOW_DIRECT_ON_STANDARD: ReadonlySet<string> = new Set(names(`
  inv_item_create notif_read notif_read_all party_create proforma_send quot_accept quot_reject quot_send so_submit
`));

/**
 * The other one (row 7, open question #5): the route of these tools makes its own approval request for a
 * role without approval.bypass, so on level Standar the call goes there instead of waiting for AIRA first.
 * On level Langsung it always did; there only the setting must_approve changes. Not in a group chat.
 */
export const DOCUMENT_APPROVAL_ONLY: ReadonlySet<string> = new Set(names(`
  pi_create pi_revise_price pret_create prod_draft_post prod_run_update si_close_remainder sret_create
`));

/** Imports are for a super-admin role only (owner decision, UI/UX 30): refused for anybody else on every level. */
export const SUPER_ADMIN_ONLY: ReadonlySet<string> = new Set(['fa_import']);

export interface GuardWorld { tx: Tx; admin: Person; token: McpToken; journal: () => Record<string, unknown> }

interface GuardCall { tool: string; args: Record<string, unknown>; /** Sent from a group chat, where level Langsung counts as Standar. */ group?: boolean; /** Sent twice in one request. */ twice?: boolean }

/**
 * One row per guard option (P12): a call of an Admin on level Langsung that runs (`status`, 201 unless
 * given) while the option is off, before and after, and what its answer says while it is on. A new
 * option needs a row (airaSwitches.test.ts compares the keys).
 */
export const GUARD_PROBES: Readonly<Record<string, {
  arrange?: (w: GuardWorld) => Promise<unknown>;
  call: (w: GuardWorld) => GuardCall | Promise<GuardCall>;
  status?: number | 'pending_approval';
  on: Record<string, unknown>;
}>> = {
  wajib_kunci: {
    call: (w) => ({ tool: 'je_create', args: w.journal() }),
    on: { ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' },
  },
  tahan_sesudah_tak_pasti: {
    arrange: ({ tx, admin, token }) => tx.mcpCallLog.create({
      data: { tokenId: token.id, actorUserId: admin.userId, tool: 'je_create', risk: 'critical', argsHash: 'panggilan lain', decision: 'uncertain' },
    }),
    call: (w) => ({ tool: 'je_create', args: w.journal() }),
    on: { ok: true, status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti' },
  },
  putusan_oleh_orang: {
    call: async ({ tx, admin }) => {
      const { id } = await queueApproval(tx, { documentType: 'PurchaseInvoice', payload: {}, amount: 1, requestedBy: admin.userId });
      return { tool: 'appr_reject', args: { id, notes: 'IT-13C1a uji kesetaraan' } };
    },
    status: 200,
    on: { ok: false, code: 'HUMAN_ONLY' },
  },
  kendali_oleh_orang: {
    call: ({ admin }) => ({ tool: 'appr_rule_create', args: { documentType: 'PurchaseOrder', minAmount: 5, requiredRole: admin.role } }),
    on: { ok: false, code: 'HUMAN_ONLY' },
  },
  // Never holds level Langsung itself; in a group chat it counts as Standar, where the setting matters.
  kunci_auto: {
    arrange: ({ tx }) => tx.aiToolConfig.create({ data: { toolName: 'je_create', tier: 'auto' } }),
    call: (w) => ({ tool: 'je_create', args: w.journal(), group: true }),
    on: { ok: true, status: 'pending_approval' },
  },
  // An agent approves a colleague's request that came through a token revoked since.
  tahan_antrean_dicabut: {
    call: async ({ tx, admin }) => {
      const requester = await tx.user.create({ data: { username: `it-13c1b-${Date.now()}`, fullName: 'IT-13C1b', email: `it-13c1b-${Date.now()}@test.invalid`, passwordHash: '-', role: admin.role, airaEnabled: true } });
      const { id } = await queueApproval(tx, {
        documentType: 'PurchaseInvoice', payload: null, amount: 1, requestedBy: requester.id,
        session: { userId: requester.id, role: admin.role, via: 'mcp', mcpTokenId: 'sudah-dicabut', mcpTool: 'pi_create' },
      });
      return { tool: 'appr_approve', args: { id } };
    },
    status: 200,
    on: { ok: false, status: 409, details: { code: 'AIRA_REQUEST_HELD' } },
  },
  // Never holds a call that runs at once; in a group chat level Langsung counts as Standar and waits.
  batas_pending: {
    arrange: async ({ tx, admin }) => {
      for (let i = 0; i < 20; i++) await tx.approvalRequest.create({ data: { documentType: 'PurchaseInvoice', requestedBy: admin.userId, via: 'mcp' } });
    },
    call: () => ({ tool: 'wh_create', args: { code: 'IT-13C1b', name: 'IT-13C1b gudang' }, group: true }),
    status: 'pending_approval',
    on: { ok: false, code: 'AIRA_PENDING_LIMIT' },
  },
  konfirmasi_sendiri: {
    call: (w) => ({ tool: 'je_create', args: w.journal() }),
    on: { ok: true, status: 'pending_approval', konfirmasi_sendiri: true },
  },
  grup_ringkas: {
    call: () => ({ tool: 'je_list', args: {}, group: true }),
    status: 200,
    on: { ok: false, code: 'GROUP_LIMITED' },
  },
  satu_panggilan: {
    call: (w) => ({ tool: 'je_create', args: w.journal(), twice: true }),
    on: { code: 'one_call_only' },
  },
  argumen_ketat: {
    call: (w) => ({ tool: 'je_create', args: { ...w.journal(), narasi: 'nama yang salah' } }),
    on: { ok: false, code: 'UNKNOWN_ARGUMENT' },
  },
};
