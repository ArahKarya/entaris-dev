// Which class a write tool has and what a call of it comes to (plan step 13 §2.2). `decideTool` is the
// only decision; its row numbers are those of that table, and rows not built yet belong there too.
//
// The lists are the source of who may do what: never derived from documentation text (postingEffect,
// desc, guides). A tool that is not listed counts as `uang`, so a new one waits for approval until
// someone classifies it (toolPolicy.test.ts holds the full list of write tools).

import type { EffectiveTool } from '../ai/types';
import type { AiraSwitchKey } from '../services/airaSwitches';
import { isGroupTool } from './groupAnswer';
import { CONFIRM_LEVEL } from './constants';
import { effectiveUserTier } from './policy';

/** kendali: decides approvals or controls the books. bebas: runs at once on level Standar. biasa: no effect on figures. uang: all others. */
export type ToolClass = 'kendali' | 'bebas' | 'biasa' | 'uang';
export type HumanOnlyOption = Extract<AiraSwitchKey, 'putusan_oleh_orang' | 'kendali_oleh_orang'>;

const names = (text: string): readonly string[] => text.trim().split(/\s+/);

/** The option that leaves something to people, and the screen where they do it. */
export interface HumanOnlyLock { option: HumanOnlyOption; screen: string }

/** The 24 control tools per option and screen. Their routes carry humanOnlyWhen(option) as well. */
const CONTROL_SCREENS: Readonly<Record<HumanOnlyOption, Readonly<Record<string, readonly string[]>>>> = {
  putusan_oleh_orang: {
    '/approvals': names('appr_approve appr_reject appr_request_revision'),
    '/payment-requests': names('payreq_approve payreq_reject payreq_return payreq_settlement_approve payreq_settlement_return'),
    '/ga/material-requests': names('gmr_approve gmr_reject'),
    '/ga/vehicle': names('ga_veh_approve_service ga_veh_reject_service ga_veh_approve_tax_request ga_veh_reject_tax_request'),
  },
  kendali_oleh_orang: {
    '/approvals?tab=rules': names('appr_rule_create appr_rule_update appr_rule_delete'),
    '/settings?tab=fiscal': names('fy_close fy_reopen period_lock_set'),
    '/settings?tab=accounts': names('sysacct_update sysacct_sweep'),
    '/settings': names('set_company_update'),
    '/coa': names('coa_set_balance'),
  },
};

export const CONTROL_TOOLS: ReadonlyMap<string, HumanOnlyLock> = new Map(
  (Object.keys(CONTROL_SCREENS) as HumanOnlyOption[]).flatMap((option) =>
    Object.entries(CONTROL_SCREENS[option]).flatMap(([screen, tools]) => tools.map((tool) => [tool, { option, screen }] as const))),
);

/** The control tools one option leaves to people: those that decide on requests, or those that control the books. */
export const controlToolsOf = (option: HumanOnlyOption): readonly string[] => Object.values(CONTROL_SCREENS[option]).flat();

/** Arguments that make a call of another tool a control of the books: an opening balance, a system account. */
const CONTROL_ARGS: Readonly<Record<string, HumanOnlyLock & { arg: string }>> = {
  pay_record: { arg: 'isOpeningBalance', option: 'kendali_oleh_orang', screen: '/payments' },
  coa_create: { arg: 'mapAsCash', option: 'kendali_oleh_orang', screen: '/coa' },
};

/** Write tools that ran at once on level Standar before these classes: they make a draft or a pending request. att_upload_link is newer and does what att_upload does. */
const DRAFT_TOOLS = names(`
  appr_request_create appr_resubmit att_upload att_upload_link crm_activity_create crm_contact_create crm_contact_update crm_followup_settle crm_party_profile_update
  ga_veh_create_service_request ga_veh_create_tax_request gm_wo_create gmr_create gmr_create_from_wo gmr_submit gmr_update inq_create inq_update
  opn_draft_create opn_draft_discard opn_draft_update
  kas_buat_draft_dari_baris kas_draft_buang kas_draft_tambah_baris kas_draft_ubah_baris kas_draft_ubah_header
  payreq_attachment_add payreq_create payreq_settlement_save payreq_settlement_submit payreq_submit payreq_update
  po_create po_delete po_submit po_update prod_draft_create prod_draft_delete prod_draft_update proforma_create proforma_update quot_create quot_update
  recon_add_items recon_create recon_delete recon_item_delete recon_item_update recon_match recon_unmatch so_create so_update tdn_create tdn_update
`);

/** Steps without an effect on figures that no longer wait on level Standar. A group chat stays as it was: there they do. */
const LIGHT_STEPS: ReadonlySet<string> = new Set(names(`
  so_submit quot_send quot_accept quot_reject proforma_send notif_read notif_read_all party_create inv_item_create
`));

/**
 * Tools whose route asks for approval of the document itself from a role without approval.bypass
 * (services/approvalGate.needsApproval), whatever the arguments, on the screen too. toolPolicy.test.ts
 * looks for every place that makes such a request; do_create is not here because it only asks below
 * zero stock.
 */
export const DOCUMENT_APPROVAL_TOOLS: ReadonlySet<string> = new Set(names(`
  pi_create pi_revise_price pret_create prod_draft_post prod_run_update si_close_remainder sret_create
`));

/** The person's own request, taken back before anybody approved it. Waiting for approval of that would be absurd, in a group chat too. */
const OWN_REQUEST_TOOLS = names('appr_withdraw');

const FREE_TOOLS: ReadonlySet<string> = new Set([...DRAFT_TOOLS, ...LIGHT_STEPS, ...OWN_REQUEST_TOOLS]);

const PLAIN_TOOLS: ReadonlySet<string> = new Set(names(`
  crm_activity_delete crm_contact_delete crm_party_bulk_owner do_patch fa_update
  ga_asset_bulk_update ga_asset_create ga_asset_delete_photo ga_asset_set_condition ga_asset_update
  ga_bld_add_rental ga_bld_end_rental ga_bld_update ga_bld_update_rental ga_eqp_add_calibration ga_eqp_update
  ga_veh_add_fuel_log ga_veh_add_incident ga_veh_add_inspection ga_veh_add_insurance ga_veh_add_oil_log ga_veh_add_tire ga_veh_assign_driver
  ga_veh_delete_fuel_log ga_veh_delete_incident ga_veh_delete_inspection ga_veh_delete_inspection_photo ga_veh_delete_oil_log ga_veh_delete_tire
  ga_veh_update ga_veh_update_incident ga_veh_update_insurance ga_veh_update_tire
  gam_asset_cat_create gam_asset_cat_delete gam_asset_cat_update gam_branch_create gam_branch_delete gam_branch_update
  gam_cc_delete gam_cc_update gam_cost_center_create gam_doctype_create gam_doctype_delete gam_doctype_update
  gam_invcat_create gam_invcat_delete gam_invcat_update gam_location_create gam_location_delete gam_location_update
  gd_create gd_update gi_item_create gi_item_image_delete gi_item_update
  gm_schedule_create gm_schedule_update gm_wo_assign gm_wo_close gm_wo_complete gm_wo_start
  inq_convert_payload inq_delete inq_link inq_set_status mach_create mach_update payreq_attachment_delete pi_update
  prod_proc_create prod_proc_update proforma_delete proforma_link quot_delete quot_link si_update
  stf_mark_printed stf_update tdn_link wh_create wh_update
`));

/**
 * Write tools that only serve through their answer, which is a secret. An approval runs the call later and
 * keeps that answer redacted, so a request for one would be approved and give the agent nothing.
 */
const ANSWER_ONLY_TOOLS: ReadonlySet<string> = new Set(['att_upload_link']);

/** Class of a write tool. A critical tool is never bebas or biasa, whatever the lists say. */
export function toolClass(tool: Pick<EffectiveTool, 'name' | 'risk'>): ToolClass {
  if (CONTROL_TOOLS.has(tool.name)) return 'kendali';
  if (tool.risk === 'critical') return 'uang';
  if (FREE_TOOLS.has(tool.name)) return 'bebas';
  return PLAIN_TOOLS.has(tool.name) ? 'biasa' : 'uang';
}

/** The lock that covers this call; it only counts while its option is on. */
export function humanOnlyLock(tool: string, args: Record<string, unknown> = {}): HumanOnlyLock | undefined {
  const byArg = Object.hasOwn(CONTROL_ARGS, tool) ? CONTROL_ARGS[tool] : undefined;
  return CONTROL_TOOLS.get(tool) ?? (byArg && String(args[byArg.arg]) === 'true' ? byArg : undefined);
}

/** Whether a tool changes or controls the books: what kunci_auto and tahan_sesudah_tak_pasti cover. */
export const touchesBooks = (tool: Pick<EffectiveTool, 'name' | 'risk'>): boolean => ['uang', 'kendali'].includes(toolClass(tool));

/** Whether an Admin's setting `tier` makes a tool run without approval ('draft' on one that is draftCapable has always meant: run it). */
export const isAutoSetting = (tool: Pick<EffectiveTool, 'draftCapable'>, tier: EffectiveTool['tier']): boolean => tier === 'auto' || (tier === 'draft' && !!tool.draftCapable);

/** The same for a tool that touches the books. */
export const isAutoOnBooks = (tool: Pick<EffectiveTool, 'name' | 'risk' | 'draftCapable'>, tier: EffectiveTool['tier']): boolean => touchesBooks(tool) && isAutoSetting(tool, tier);

/** A guard option that is on and takes something of a tool away from agents: all of it, the calls with `arg`, or its automatic setting. */
export interface ToolLock { option: AiraSwitchKey; scope: 'tool' | 'argument' | 'auto'; arg?: string }

/** What the settings screen says about a tool while guards are on. */
export function locksOn(tool: Pick<EffectiveTool, 'name' | 'risk'>, guards: ReadonlySet<AiraSwitchKey>): ToolLock[] {
  if (tool.risk === 'read') return [];
  const whole = CONTROL_TOOLS.get(tool.name);
  const byArg = Object.hasOwn(CONTROL_ARGS, tool.name) ? CONTROL_ARGS[tool.name] : undefined;
  const locks: ToolLock[] = [
    ...(whole ? [{ option: whole.option, scope: 'tool' as const }] : []),
    ...(byArg ? [{ option: byArg.option, scope: 'argument' as const, arg: byArg.arg }] : []),
    ...(touchesBooks(tool) ? [{ option: 'kunci_auto' as const, scope: 'auto' as const }] : []),
  ];
  return locks.filter((lock) => guards.has(lock.option));
}

export interface PolicyInput {
  /** `tier`: the registry default, or the Admin's setting when `pinned`. */
  tool: Pick<EffectiveTool, 'name' | 'risk' | 'draftCapable' | 'tier' | 'toolset'>;
  pinned: boolean;
  airaTier: string | null | undefined;
  groupFloor: boolean;
  /** The route will ask for approval of the document: one of DOCUMENT_APPROVAL_TOOLS and a role without approval.bypass. */
  documentApproval?: boolean;
  /** Limits of the token (mcp/tokenLimits.ts): highest level (null = the person's own) and toolsets (empty = all). */
  maxTier?: string | null;
  toolsets?: readonly string[];
  /** The route will ask for approval of the document: one of DOCUMENT_APPROVAL_TOOLS and a role without approval.bypass. */
  documentApproval?: boolean;
  /** Guard options that are on; none by default. */
  guards?: ReadonlySet<AiraSwitchKey>;
  args?: Record<string, unknown>;
}

export type PolicyVerdict =
  /** `awaitsDocument`: it runs because its route makes the one request a person decides (rows 5 and 7). */
  /** `confirmSelf`: it waits for one press of the person it is for, not for somebody else (rows 5a and 6). */
  /** `heldBy`: it waits only because of this option, so a person decides it, never an agent. */
  /** `brief`: a group chat gets the answer cut down (mcp/groupAnswer.ts). */
  | { decision: 'execute' | 'queue'; brief?: true; awaitsDocument?: true; confirmSelf?: true; heldBy?: AiraSwitchKey }
  | { decision: 'deny'; reason: 'tier' | 'toolset' | 'group' | 'answer_not_deliverable' }
  | { decision: 'deny'; reason: 'human_only'; lock: HumanOnlyLock };

const NO_GUARDS: ReadonlySet<AiraSwitchKey> = new Set();

/** What a call comes to by level, tool class, tool setting and guard options. The first row that applies decides. */
export function decideTool({ tool, pinned, airaTier, groupFloor, documentApproval, maxTier, toolsets = [], guards = NO_GUARDS, args }: PolicyInput): PolicyVerdict {
  // Before the table, reads included: the token does not reach this tool at all.
  if (toolsets.length > 0 && !(tool.toolset && toolsets.includes(tool.toolset))) return { decision: 'deny', reason: 'toolset' };
  if (tool.risk === 'read') return { decision: 'execute' };
  // 1
  const lock = humanOnlyLock(tool.name, args);
  if (lock && guards.has(lock.option)) return { decision: 'deny', reason: 'human_only', lock };
  // 2 (reads too)
  const brief = groupFloor && guards.has('grup_ringkas');
  if (brief && !isGroupTool(tool)) return { decision: 'deny', reason: 'group' };
  if (tool.risk === 'read') return brief ? { decision: 'execute', brief } : { decision: 'execute' };
  // 3
  const level = effectiveUserTier(airaTier, groupFloor, maxTier);
  if (level === 'read') return { decision: 'deny', reason: 'tier' };
  // A group chat stays as it was: there such a call waits for AIRA first.
  const awaitsDocument = !!documentApproval && !groupFloor;
  // 5 (the approval of the document is the one must_approve asks for)
  if (pinned && tool.tier === 'must_approve') {
    if (ANSWER_ONLY_TOOLS.has(tool.name)) return { decision: 'deny', reason: 'answer_not_deliverable' };
    return awaitsDocument ? { decision: 'execute', awaitsDocument } : { decision: 'queue' };
  }
  const free = toolClass(tool) === 'bebas' && !(groupFloor && LIGHT_STEPS.has(tool.name));
  // 5a (a cloud connection, or a token limited to this level): nothing below counts, so neither does the setting 'auto'
  if (maxTier === CONFIRM_LEVEL) {
    if (awaitsDocument) return { decision: 'execute', awaitsDocument };
    if (free) return { decision: 'execute' };
    return level === CONFIRM_LEVEL ? { decision: 'queue', confirmSelf: true } : { decision: 'queue' };
  }
  // 6
  const auto = pinned && isAutoSetting(tool, tool.tier) && !(guards.has('kunci_auto') && isAutoOnBooks(tool, tool.tier));
  if (level === 'direct' || auto) {
    if (airaTier !== 'direct' || !guards.has('konfirmasi_sendiri') || toolClass(tool) === 'bebas') return { decision: 'execute' };
    // In a group chat an 'auto' tool of such a person waits as well, for somebody else like their other calls there.
    return groupFloor ? { decision: 'queue', heldBy: 'konfirmasi_sendiri' } : { decision: 'queue', confirmSelf: true };
  }
  // 7
  if (awaitsDocument) return { decision: 'execute', awaitsDocument };
  // 8
  if (free) return { decision: 'execute' };
  // 10
  return { decision: 'queue' };
}
