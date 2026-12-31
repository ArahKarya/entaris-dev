/** Tool classes and the one decision (plan step 13 §2.2). A tool that is new or changes class fails here first. */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTool, listTools, riskToTier } from '../../ai/registry';
import type { ToolDef, ToolTier } from '../../ai/types';
import type { AiraSwitchKey } from '../../services/airaSwitches';
import { GROUP_TOOL_NAMES } from '../groupAnswer';
import { CONTROL_TOOLS, decideTool, DOCUMENT_APPROVAL_TOOLS, humanOnlyLock, isAutoOnBooks, toolClass } from '../toolPolicy';

const names = (text: string): string[] => text.trim().split(/\s+/);

const CONTROLS = {
  putusan_oleh_orang: names(`
    appr_approve appr_reject appr_request_revision ga_veh_approve_service ga_veh_approve_tax_request ga_veh_reject_service ga_veh_reject_tax_request
    gmr_approve gmr_reject payreq_approve payreq_reject payreq_return payreq_settlement_approve payreq_settlement_return
  `),
  kendali_oleh_orang: names(`
    appr_rule_create appr_rule_delete appr_rule_update coa_set_balance fy_close fy_reopen period_lock_set set_company_update sysacct_sweep sysacct_update
  `),
};
/** Direct on level Standar since these classes; every other `bebas` tool already was. */
const LIGHT = names('inv_item_create notif_read notif_read_all party_create proforma_send quot_accept quot_reject quot_send so_submit');
/** Every write tool that is not critical, by class; every critical tool that is no control is `uang`. */
const WRITES = {
  bebas: names(`
    appr_request_create appr_resubmit appr_withdraw att_upload att_upload_link crm_activity_create crm_contact_create crm_contact_update crm_followup_settle crm_party_profile_update ga_veh_create_service_request ga_veh_create_tax_request
    gm_wo_create gmr_create gmr_create_from_wo gmr_submit gmr_update inq_create inq_update inv_item_create kas_buat_draft_dari_baris kas_draft_buang kas_draft_tambah_baris kas_draft_ubah_baris
    kas_draft_ubah_header notif_read notif_read_all opn_draft_create opn_draft_discard opn_draft_recheck opn_draft_update party_create payreq_attachment_add payreq_create payreq_settlement_save payreq_settlement_submit payreq_submit payreq_update po_create po_delete po_submit
    po_update prod_draft_create prod_draft_delete prod_draft_update proforma_create proforma_send proforma_update quot_accept quot_create quot_reject quot_send quot_update recon_add_items recon_create
    recon_delete recon_item_delete recon_item_update recon_match recon_unmatch so_create so_submit so_update tdn_create tdn_update
  `),
  biasa: names(`
    crm_activity_delete crm_contact_delete crm_party_bulk_owner do_patch fa_update ga_asset_bulk_update ga_asset_create ga_asset_delete_photo ga_asset_set_condition ga_asset_update ga_bld_add_rental
    ga_bld_end_rental ga_bld_update ga_bld_update_rental ga_eqp_add_calibration ga_eqp_update ga_eqp_update_calibration ga_veh_add_fuel_log ga_veh_add_incident ga_veh_add_inspection ga_veh_add_insurance ga_veh_add_oil_log
    ga_veh_add_tire ga_veh_assign_driver ga_veh_delete_fuel_log ga_veh_delete_incident ga_veh_delete_inspection ga_veh_delete_inspection_photo ga_veh_delete_oil_log ga_veh_delete_tire ga_veh_update
    ga_veh_update_incident ga_veh_update_insurance ga_veh_update_tire gam_asset_cat_create gam_asset_cat_delete gam_asset_cat_update gam_branch_create gam_branch_delete gam_branch_update gam_cc_delete
    gam_cc_update gam_cost_center_create gam_doctype_create gam_doctype_delete gam_doctype_update gam_invcat_create gam_invcat_delete gam_invcat_update gam_location_create gam_location_delete
    gam_location_update gd_create gd_update gi_item_create gi_item_image_delete gi_item_update gm_schedule_create gm_schedule_update gm_wo_assign gm_wo_close gm_wo_complete gm_wo_start inq_convert_payload
    inq_delete inq_link inq_set_status mach_create mach_update payreq_attachment_delete pi_update prod_proc_create prod_proc_update proforma_delete proforma_link quot_delete quot_link si_update
    stf_mark_printed stf_update tdn_link wh_create wh_update
  `),
  uang: names(`
    coa_create coa_update do_from_invoice fy_create ga_veh_add_tax ga_veh_update_service ga_veh_update_tax gmr_procurement_update inv_item_update kas_draft_konfirmasi_duplikat party_update payreq_set_accounts
    payreqtype_create payreqtype_delete payreqtype_update prod_cost_create prod_cost_update rec_create rec_delete rec_update si_close_remainder svc_create svc_delete svc_update tax_create_config tax_update_config
  `),
};

const tools = listTools();
const writes = tools.filter((t) => t.risk === 'write');

describe('tool classes', () => {
  it('classifies every write tool of the registry as listed here', () => {
    const got = { bebas: [] as string[], biasa: [] as string[], uang: [] as string[], kendali: [] as string[] };
    for (const t of writes) got[toolClass(t)].push(t.name);
    for (const cls of ['bebas', 'biasa', 'uang'] as const) expect(got[cls].sort(), cls).toEqual(WRITES[cls]);
    expect(got.kendali).toEqual([]);
    expect(writes).toHaveLength(174);
  });

  it('has 24 control tools, all critical; every other critical tool is uang', () => {
    for (const option of ['putusan_oleh_orang', 'kendali_oleh_orang'] as const) {
      expect([...CONTROL_TOOLS].filter(([, l]) => l.option === option).map(([n]) => n).sort()).toEqual(CONTROLS[option]);
    }
    const critical = tools.filter((t) => t.risk === 'critical');
    expect(critical.filter((t) => toolClass(t) === 'kendali')).toHaveLength(24);
    expect(critical.filter((t) => !CONTROL_TOOLS.has(t.name) && toolClass(t) !== 'uang')).toEqual([]);
  });

  it('counts a tool that is not listed, or that became critical, as uang', () => {
    expect(toolClass({ name: 'tool_baru', risk: 'write' })).toBe('uang');
    for (const name of ['party_create', 'po_create', 'wh_create']) expect(toolClass({ name, risk: 'critical' }), name).toBe('uang');
  });
});

const LEVELS = ['read', 'standard', 'direct'] as const;
interface Call { setting?: ToolTier; group?: boolean; on?: AiraSwitchKey[]; args?: Record<string, unknown>; documentApproval?: boolean; maxTier?: string }
const decide = (tool: ToolDef, airaTier: string, { setting, group = false, on = [], args, documentApproval, maxTier }: Call = {}) =>
  decideTool({ tool: { ...tool, tier: setting ?? riskToTier(tool.risk) }, pinned: setting !== undefined, airaTier, groupFloor: group, documentApproval, maxTier, guards: new Set(on), args });
const outcome = (name: string, level: string, call?: Call) => decide(getTool(name)!, level, call).decision;

describe('decideTool', () => {
  it('reads run on every level; level Baca saja runs nothing else', () => {
    for (const level of LEVELS) expect(outcome('coa_list', level)).toBe('execute');
    for (const name of ['so_create', 'je_create', 'appr_approve']) {
      expect(decide(getTool(name)!, 'read')).toEqual({ decision: 'deny', reason: 'tier' });
      expect(outcome(name, 'read', { setting: 'auto' })).toBe('deny');
    }
  });

  it('level Langsung runs every write whatever its class; only must_approve holds it', () => {
    for (const t of tools.filter((x) => x.risk !== 'read')) {
      expect(decide(t, 'direct').decision, t.name).toBe('execute');
      // The one tool whose answer an approval cannot deliver is refused instead.
      expect(decide(t, 'direct', { setting: 'must_approve' }).decision, t.name).toBe(t.name === 'att_upload_link' ? 'deny' : 'queue');
    }
  });

  it('att_upload_link set to must_approve is refused on every level that writes, and never queued', () => {
    for (const level of ['standard', 'direct']) for (const group of [false, true]) {
      expect(decide(getTool('att_upload_link')!, level, { group, setting: 'must_approve' })).toEqual({ decision: 'deny', reason: 'answer_not_deliverable' });
      expect(outcome('att_upload_link', level, { group })).toBe('execute');
    }
    expect(decide(getTool('att_upload_link')!, 'read', { setting: 'must_approve' })).toEqual({ decision: 'deny', reason: 'tier' });
  });

  it('level Standar runs class bebas and queues the rest; a group chat stays as it was', () => {
    for (const t of tools.filter((x) => x.risk !== 'read')) {
      const free = WRITES.bebas.includes(t.name);
      expect(decide(t, 'standard').decision, t.name).toBe(free ? 'execute' : 'queue');
      for (const level of ['standard', 'direct']) expect(decide(t, level, { group: true }).decision, `${t.name} group ${level}`).toBe(free && !LIGHT.includes(t.name) ? 'execute' : 'queue');
    }
    expect(outcome('party_create', 'standard', { setting: 'must_approve' })).toBe('queue');
  });

  it('a setting of the Admin works as before: auto runs, and so does draft on a tool that makes a request', () => {
    for (const name of ['je_create', 'wh_create', 'appr_approve']) expect(outcome(name, 'standard', { setting: 'auto' }), name).toBe('execute');
    expect(outcome('pi_create', 'standard', { setting: 'draft' })).toBe('execute');
    expect(outcome('je_create', 'standard', { setting: 'draft' })).toBe('queue');
  });

  it('row 7: a tool whose route asks for approval of the document goes there, also with must_approve; not in a group chat', () => {
    const documentApproval = true;
    for (const name of DOCUMENT_APPROVAL_TOOLS) {
      const tool = getTool(name)!;
      for (const setting of [undefined, 'must_approve'] as const) {
        expect(decide(tool, 'standard', { setting, documentApproval }), name).toEqual({ decision: 'execute', awaitsDocument: true });
        expect(decide(tool, 'direct', { setting, documentApproval, group: true }), name).toEqual({ decision: 'queue' });
        // A role with approval.bypass posts at once there, so its call still waits for AIRA.
        expect(decide(tool, 'standard', { setting }), name).toEqual({ decision: 'queue' });
      }
      expect(decide(tool, 'direct', { documentApproval }), name).toEqual({ decision: 'execute' });
      // It runs, but is not announced as direct: the Admin asked for a person.
      expect(decide(tool, 'direct', { documentApproval, setting: 'must_approve' }), name).toEqual({ decision: 'execute', awaitsDocument: true });
      expect(decide(tool, 'read', { documentApproval }), name).toEqual({ decision: 'deny', reason: 'tier' });
      expect(outcome(name, 'standard', { documentApproval, on: ['kunci_auto'], setting: 'auto' }), name).toBe('execute');
    }
  });

  it('row 5a: under the limit confirm only class bebas and the approval of a document go on; the rest is one press on level Langsung and a decision on Standar', () => {
    const maxTier = 'confirm';
    const press = { decision: 'queue', confirmSelf: true };
    for (const t of writes) {
      const free = WRITES.bebas.includes(t.name);
      for (const setting of [undefined, 'auto'] as const) {
        expect(decide(t, 'direct', { maxTier, setting }), t.name).toEqual(free ? { decision: 'execute' } : press);
        expect(decide(t, 'standard', { maxTier, setting }), t.name).toEqual({ decision: free ? 'execute' : 'queue' });
      }
      // An approval cannot hand its link to the agent.
      expect(decide(t, 'direct', { maxTier, setting: 'must_approve' }), t.name).toEqual(t.name === 'att_upload_link' ? { decision: 'deny', reason: 'answer_not_deliverable' } : { decision: 'queue' });
      expect(decide(t, 'read', { maxTier }), t.name).toEqual({ decision: 'deny', reason: 'tier' });
      // In a group chat level Langsung counts as Standar, so somebody else decides.
      expect(decide(t, 'direct', { maxTier, group: true }), t.name).toEqual({ decision: free && !LIGHT.includes(t.name) ? 'execute' : 'queue' });
    }
    for (const name of DOCUMENT_APPROVAL_TOOLS) {
      for (const level of ['standard', 'direct']) expect(decide(getTool(name)!, level, { maxTier, documentApproval: true }), name).toEqual({ decision: 'execute', awaitsDocument: true });
    }
    expect(decide(getTool('appr_approve')!, 'direct', { maxTier, on: ['putusan_oleh_orang'] })).toMatchObject({ decision: 'deny', reason: 'human_only' });
    expect(outcome('coa_list', 'direct', { maxTier })).toBe('execute');
  });

  it('does not depend on what the documentation says', () => {
    const texts: Partial<ToolDef>[] = [{ postingEffect: 'Tidak ada efek GL/stok.' }, { postingEffect: 'Memposting jurnal.', desc: 'x' }, { postingEffect: undefined, draftCapable: true }];
    for (const t of writes) for (const text of texts) {
      const changed = { ...t, ...text };
      expect(toolClass(changed)).toBe(toolClass(t));
      for (const level of LEVELS) expect(decide(changed, level), `${t.name} ${level}`).toEqual(decide(t, level));
    }
  });
});

describe('decideTool with the options on', () => {
  it('each lock covers its own control tools on every level, before level and setting, and nothing else', () => {
    for (const [option, locked] of Object.entries(CONTROLS) as [keyof typeof CONTROLS, string[]][]) {
      for (const t of tools) for (const level of LEVELS) for (const setting of [undefined, 'auto', 'must_approve'] as const) {
        const got = decide(t, level, { on: [option], setting });
        if (locked.includes(t.name)) expect(got, t.name).toEqual({ decision: 'deny', reason: 'human_only', lock: { option, screen: expect.stringMatching(/^\//) } });
        else expect(got, t.name).toEqual(decide(t, level, { setting }));
      }
    }
  });

  it('kendali_oleh_orang also covers an opening deposit and mapping a new account as cash', () => {
    const on: AiraSwitchKey[] = ['kendali_oleh_orang'];
    for (const [name, arg] of [['pay_record', 'isOpeningBalance'], ['coa_create', 'mapAsCash']]) {
      for (const value of [true, 'true']) expect(decide(getTool(name)!, 'direct', { on, args: { [arg]: value } }), name).toMatchObject({ decision: 'deny', reason: 'human_only' });
      for (const args of [{}, { [arg]: false }, { [arg]: 'false' }]) expect(outcome(name, 'direct', { on, args }), name).toBe('execute');
      expect(outcome(name, 'direct', { on: ['putusan_oleh_orang'], args: { [arg]: true } }), name).toBe('execute');
      expect(outcome(name, 'direct', { args: { [arg]: true } }), name).toBe('execute');
    }
    expect(humanOnlyLock('constructor')).toBeUndefined();
  });

  it('grup_ringkas leaves a group chat seven reads at any level and setting, and never touches a private chat', () => {
    const on: AiraSwitchKey[] = ['grup_ringkas'];
    for (const t of tools) for (const level of LEVELS) for (const setting of [undefined, 'auto', 'must_approve'] as const) {
      const want = GROUP_TOOL_NAMES.includes(t.name) ? { decision: 'execute', brief: true } : { decision: 'deny', reason: 'group' };
      expect(decide(t, level, { on, group: true, setting }), t.name).toEqual(want);
      expect(decide(t, level, { on, setting }), t.name).toEqual(decide(t, level, { setting }));
    }
    // A listed tool that starts to write is no longer one of them.
    expect(decide({ ...getTool('so_get')!, risk: 'write' }, 'direct', { on, group: true })).toEqual({ decision: 'deny', reason: 'group' });
    // Row 1 of the table comes first.
    expect(decide(getTool('fy_close')!, 'direct', { on: ['grup_ringkas', 'kendali_oleh_orang'], group: true })).toMatchObject({ reason: 'human_only' });
  });

  it('kunci_auto ignores auto on classes uang and kendali, and never holds level Langsung', () => {
    const on: AiraSwitchKey[] = ['kunci_auto'];
    for (const t of tools.filter((x) => x.risk !== 'read')) {
      const books = ['uang', 'kendali'].includes(toolClass(t));
      expect(decide(t, 'standard', { on, setting: 'auto' }).decision, t.name).toBe(books ? 'queue' : 'execute');
      expect(decide(t, 'direct', { on, setting: 'auto' }).decision, t.name).toBe('execute');
      expect(isAutoOnBooks(t, 'auto'), t.name).toBe(books);
      expect(isAutoOnBooks(t, 'must_approve'), t.name).toBe(false);
    }
    for (const name of [...CONTROLS.putusan_oleh_orang, ...CONTROLS.kendali_oleh_orang]) expect(outcome(name, 'direct', { on, group: true, setting: 'auto' }), name).toBe('queue');
    // `draft` on a critical tool that makes a request runs it too.
    expect(outcome('pi_create', 'standard', { on, setting: 'draft' })).toBe('queue');
    expect(outcome('je_create', 'direct', { on, group: true, setting: 'auto' })).toBe('queue');
  });

  it('konfirmasi_sendiri: level Langsung presses for every class but bebas, also with auto or a document approval; nothing else changes', () => {
    const on: AiraSwitchKey[] = ['konfirmasi_sendiri'];
    for (const t of tools) for (const documentApproval of [false, DOCUMENT_APPROVAL_TOOLS.has(t.name)]) for (const setting of [undefined, 'auto', 'must_approve'] as const) {
      const waits = t.risk !== 'read' && toolClass(t) !== 'bebas' && setting !== 'must_approve';
      expect(decide(t, 'direct', { on, setting, documentApproval }), t.name).toEqual(waits ? { decision: 'queue', confirmSelf: true } : decide(t, 'direct', { setting, documentApproval }));
      for (const [level, group] of [['read', false], ['standard', false], ['standard', true]] as const) {
        expect(decide(t, level, { on, setting, documentApproval, group }), `${t.name} ${level} ${group}`).toEqual(decide(t, level, { setting, documentApproval, group }));
      }
      // In a group chat somebody else decides, as before; an 'auto' tool waits there only because of the option, so a person decides it.
      const inGroup = decide(t, 'direct', { setting, documentApproval, group: true });
      expect(decide(t, 'direct', { on, setting, documentApproval, group: true }), `${t.name} group`).toEqual(waits && setting === 'auto' ? { decision: 'queue', heldBy: 'konfirmasi_sendiri' } : inGroup);
    }
    // The locks come first.
    expect(decide(getTool('appr_approve')!, 'direct', { on: ['konfirmasi_sendiri', 'putusan_oleh_orang'] })).toMatchObject({ decision: 'deny', reason: 'human_only' });
  });
});

const SRC = path.resolve(__dirname, '../..');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(full);
  return /\.ts$/.test(e.name) && !e.name.endsWith('.test.ts') ? [full] : [];
});

/** Functions outside routes/ that make an approval request; a route calling one makes a request. */
const REQUEST_MAKERS = names('queueApproval queueEditApproval postDraftForApproval queueOpnameInTx queueOpnameDraftInTx submitPurchaseOrderInTx submitPurchaseOrderDraftInTx queueToolCall');
/** Where the makers themselves are; `queueToolCall` is the AIRA queue. */
const MAKER_FILES = names('mcp/queue.ts services/approvalEditRequests.ts services/approvalGate.ts services/inventory/opnameApproval.ts services/productionRunDraft.ts services/purchaseOrderSubmit.ts');
/** Calls that make a request but are no tool of DOCUMENT_APPROVAL_TOOLS, and why. */
const NOT_ALWAYS_GATED: Readonly<Record<string, string>> = {
  'mcp/callTool.ts': 'the AIRA queue itself',
  'routes/approvals.ts POST /requests': 'appr_request_create asks for the approval, and is class bebas',
  'routes/purchaseOrders.ts POST /': 'po_create makes a plan without effect on the books, and is class bebas',
  'routes/purchaseOrders.ts POST /:id/submit': 'po_submit: the same',
  'services/deliveryOrderQueue.ts': 'do_create asks only below zero stock and for goods given away; other notes post at once',
  // Step 12, lane L14: no tool yet; do_close_remainder and do_reopen_remainder move these to GATED_ROUTES.
  'routes/deliveryOrders.ts POST /:id/close-remainder': 'no tool yet',
  'routes/deliveryOrders.ts POST /:id/reopen-remainder': 'no tool yet',
  // Step 12, lane L14: both belong in DOCUMENT_APPROVAL_TOOLS once a StockOpname request carries the notes of the AIRA queue
  // (lines others counted, lines gone stale). Until then the count waits twice for a role without approval.bypass.
  'routes/stockOpname.ts POST /': 'opn_create: still through the AIRA queue',
  'routes/stockOpnameDrafts.ts POST /:id/post': 'opn_draft_post: still through the AIRA queue',
};

const GATED_ROUTES: Readonly<Record<string, string>> = {
  'routes/inventory/productionRunDrafts.ts POST /:id/post': 'prod_draft_post',
  'routes/inventory/productionRuns.ts PUT /:id': 'prod_run_update',
  'routes/purchase.ts POST /': 'pi_create',
  'routes/purchase.ts POST /:id/revise-price': 'pi_revise_price',
  'routes/purchaseReturns.ts POST /': 'pret_create',
  'routes/sales.ts POST /:id/close-remainder': 'si_close_remainder',
  'routes/salesReturns.ts POST /': 'sret_create',
};

describe('requests for approval of a document', () => {
  it('every place that makes one is a tool of DOCUMENT_APPROVAL_TOOLS, behind needsApproval, or listed with a reason', () => {
    const makes = new RegExp(`(?<!function )\\b(?:${REQUEST_MAKERS.join('|')})\\(|approvalRequest\\s*\\.\\s*(?:create|createMany|upsert)\\(`, 'g');
    const route = /router\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
    const found = new Set<string>();
    const gated = new Set<string>();
    for (const file of sources(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join('/');
      if (MAKER_FILES.includes(rel)) continue;
      const text = readFileSync(file, 'utf8');
      const routes = [...text.matchAll(route)];
      for (const m of text.matchAll(makes)) {
        const own = routes.filter((r) => r.index < m.index).at(-1);
        const place = own ? `${rel} ${own[1].toUpperCase()} ${own[2]}` : rel;
        found.add(place);
        if (place in NOT_ALWAYS_GATED) continue;
        expect(text.slice(own?.index, m.index), `${place} without needsApproval`).toContain('if (await needsApproval(req.user!.role)) {');
        gated.add(place);
      }
    }
    expect([...found].filter((p) => p in NOT_ALWAYS_GATED).sort()).toEqual(Object.keys(NOT_ALWAYS_GATED).sort());
    expect([...gated].sort()).toEqual(Object.keys(GATED_ROUTES).sort());
    expect(Object.values(GATED_ROUTES).sort()).toEqual([...DOCUMENT_APPROVAL_TOOLS].sort());
    for (const [place, tool] of Object.entries(GATED_ROUTES)) {
      const [, method, below] = place.split(' ');
      expect(getTool(tool)!.handler, tool).toMatch(new RegExp(`^${method} /api/.*${below === '/' ? '[^/]' : below}$`));
    }
  });
});
