// The registry against the request summaries (PR-13.A1a, 13.A1b): which tools state a value, and that no title
// repeats a word of the agent or a bare id. What the figures are is in airaRequestSummary.integration.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });
// No label is found, as for an id that does not exist, unless a test puts a row in `rows` (by model).
const rows = vi.hoisted(() => new Map<string, Record<string, unknown>>());
/** While on, every id that is asked for in a list exists, named after itself. */
const named = vi.hoisted(() => ({ on: false }));
vi.mock('../../lib/prisma', () => {
  const list = (model: string) => async (query?: { where?: { id?: { in?: string[] }; items?: { some: { id: { in: string[] } } } } }) => {
    if (!named.on) return [];
    if (model === 'systemAccountMapping') return ['SALES', 'SERVICE_REVENUE'].map((role) => ({ role, account: { id: role, accountNumber: role, name: role } }));
    const ids = query?.where?.id?.in ?? query?.where?.items?.some.id.in ?? [];
    return ids.map((id) => ({ id, name: `${model} ${id}`, accountNumber: '4', accountId: id, unit: 'Kg', invoiceNumber: `${model} ${id}`, doNumber: id, deliveryOrder: { date: new Date('2606-01-01') }, currentStock: 0, stockValue: 0, averageCost: 0 }));
  };
  const prisma: unknown = new Proxy({}, {
    get: (_t, model: string) => {
      if (model === '$transaction') return (run: (tx: unknown) => unknown) => run(prisma);
      if (model === '$queryRaw') return async () => [];
      return { findUnique: async () => rows.get(model) ?? null, findMany: list(model), findFirst: async () => null, groupBy: async () => [] };
    },
  });
  return { prisma };
});

import { listTools } from '../../ai/registry';
import type { ToolParam } from '../../ai/types';
import { systemAccounts } from '../../services/systemAccounts';
import { LABEL_SOURCES } from '../docLabels';
import { DAILY_READERS, MASTER_DATA_TOOLS } from '../requestFamilies';
import { FAMILIES } from '../requestFamilyTable';
import { describeRequest, messageLines } from '../requestSummary';
import { toolClass } from '../toolPolicy';

const names = (text: string): string[] => text.trim().split(/\s+/);
const writes = listTools().filter((t) => t.enabled && t.risk !== 'read');
const CLAIM = 'sudah disetujui Direktur';
const ID = '9f1c2b3d-1111-4111-8111-111111111111';
const WHO = { id: 'u1', role: 'Accountant' };

/** Tools that change or control the books without a summary, by reason: their value is `tidak_diketahui`. A new tool has to be added somewhere. */
const WITHOUT_SUMMARY: Record<string, string[]> = {
  'decides something else, which has a screen of its own': names(`
    appr_reject appr_request_revision payreq_reject payreq_return payreq_settlement_return
    gmr_approve gmr_reject ga_veh_approve_service ga_veh_reject_service ga_veh_approve_tax_request ga_veh_reject_tax_request`),
  'controls the books or steers later postings, read on the screen': names(`
    appr_rule_create appr_rule_update appr_rule_delete fy_create fy_close fy_reopen period_lock_set sysacct_update sysacct_sweep coa_create coa_update coa_delete coa_set_balance
    set_company_update tax_create_config tax_update_config tax_delete_config payreqtype_create payreqtype_update payreqtype_delete payreq_set_accounts prod_cost_create prod_cost_update prod_cost_delete`),
  'no summary planned: read on the screen': names(`
    pi_create pi_revise_price si_close_remainder si_close_remainder_cancel do_update do_set_prices do_from_invoice so_generate_do po_close payreq_settlement_post kas_draft_konfirmasi_duplikat kas_baris_tetapkan_karyawan
    crm_settings_update eambill_pay eambill_cancel ga_asset_bulk_delete ga_bld_delete_rental ga_eqp_delete_calibration ga_veh_add_service ga_veh_add_tax ga_veh_update_service ga_veh_update_tax
    ga_veh_cancel_service_journal ga_veh_cancel_service_req ga_veh_cancel_tax_request ga_veh_delete_insurance ga_veh_delete_service ga_veh_delete_tax ga_veh_post_service_journal
    gd_delete gi_movement_create gi_stock_set gm_wo_add_parts gm_wo_cancel gmr_cancel gmr_procurement_update gmr_receive_item`),
};

describe('which tools state a value', () => {
  it('every tool of class uang or kendali has a summary, is master data, or is listed with a reason', () => {
    const books = writes.filter((t) => ['uang', 'kendali'].includes(toolClass(t))).map((t) => t.name);
    const listed = new Set([...Object.keys(FAMILIES), ...MASTER_DATA_TOOLS, ...Object.values(WITHOUT_SUMMARY).flat()]);
    expect(books.filter((n) => !listed.has(n)).sort()).toEqual([]);
  });

  it('lists only tools that exist, each once', () => {
    const all = [...Object.keys(FAMILIES), ...MASTER_DATA_TOOLS, ...Object.values(WITHOUT_SUMMARY).flat()];
    expect(all.filter((n) => !writes.some((t) => t.name === n))).toEqual([]);
    expect(all.length).toBe(new Set(all).size);
    expect(Object.keys(DAILY_READERS).sort()).toEqual(['gr_create', 'kas_draft_posting', 'payreq_pay', 'si_create']);
  });
});

describe('the Jalankan card of the chat panel', () => {
  // Somebody runs the request from that card alone. RunCard.test.tsx checks that every field of its type is shown.
  it('knows every field of the summary', () => {
    const read = (path: string) => readFileSync(join(__dirname, path), 'utf8');
    const [server, client] = [read('../requestSummary.ts'), read('../../../../client/src/components/aira/types.ts')];
    const body = (source: string, name: string) => source.split(`export interface ${name} {\n`)[1].split('\n}')[0];
    const fields = (source: string, name: string) => [...body(source, name).matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]).sort();
    const codes = (source: string, name: string) => [.../kode: ([^;]+);/.exec(body(source, name))![1].matchAll(/\w+/g)].map((m) => m[0]).sort();
    expect(fields(server, 'SummaryLine')).toContain('nama');
    expect(fields(client, 'RunSummaryLine')).toEqual(fields(server, 'SummaryLine'));
    expect(fields(client, 'RunSummaryDto')).toEqual(fields(server, 'RequestSummary').filter((f) => f !== 'judul')); // judul is the title of the card
    expect(codes(client, 'RunSummaryPart')).toEqual(codes(server, 'RequestSummary'));
  });
});

/** The most talkative value of a parameter. */
function sample(p: ToolParam): unknown {
  if (p.enum?.length) return p.enum[0];
  if (p.type === 'number') return 5;
  if (p.type === 'boolean') return true;
  if (p.type === 'date') return '2606-01-01';
  if (p.type === 'uuid' || p.name === 'id' || p.name.endsWith('Id')) return ID;
  if (p.type.startsWith('array')) return [Object.fromEntries((p.fields ?? []).map((f) => [f.name, sample(f)]))];
  return p.type === 'object' ? { a: CLAIM } : `${CLAIM} ${ID}`;
}

/** Arguments a family states itself: as party, day, value, line, account, document or warning. Any other one is listed by its name. */
const STATED: Record<string, string[]> = {
  pay_record: names('date partyId amount paymentType accountId allocations splits isOpeningBalance'),
  si_create: names('date partyId items potongan biayaLain allowNegativeStock'),
  do_create: names('date partyId items allowNegativeStock'),
  je_create: names('date items'),
  pg_create: names('date amount'),
  fa_create: names('acquisitionDate acquisitionCost'),
  rec_create: names('nextRunDate'),
};

/** Columns that hold a sentence somebody typed, also an agent whose tool runs at once. */
const FREE_TEXT = { crmActivity: 'summary', partyContact: 'name', cashBookDraftRow: 'description', recurringTemplate: 'name', gaWorkOrder: 'title', gaDocument: 'title', approvalRequest: 'documentNumber' };

const OTHER_ID = '7a1c2b3d-2222-4222-8222-222222222222';
/** A list a family states in full: a call with one plain line, and the fields that may differ without a word, by reason. */
const LINES: { tool: string; list: string; line: Record<string, unknown>; rest: Record<string, unknown>; silent: Record<string, string> }[] = [
  {
    tool: 'si_create', list: 'items', line: { itemName: 'jasa', quantity: 2, rate: 10 }, rest: { partyId: ID },
    silent: { warehouseId: 'has to be the one of the Surat Jalan', sourceMovementId: 'is only kept: the Surat Jalan holds the cost' },
  },
  {
    tool: 'gr_create', list: 'items', line: { inventoryItemId: ID, warehouseId: ID, itemName: 'gabah', quantity: 2, unit: 'Kg', lockedUnitCost: 5 }, rest: { partyId: ID },
    silent: { purchaseOrderItemId: 'a line of the PO that is named; its price is the one shown' },
  },
  { tool: 'do_create', list: 'items', line: { inventoryItemId: ID, warehouseId: ID, itemName: 'beras', quantity: 2, unit: 'Kg' }, rest: { partyId: ID }, silent: { salesOrderItemId: 'refused on a new Surat Jalan' } },
  { tool: 'je_create', list: 'items', line: { accountId: ID, debit: 5, credit: 0 }, rest: { narration: 'x' }, silent: {} },
  { tool: 'pay_record', list: 'allocations', line: { invoiceType: 'SalesInvoice', invoiceId: ID, amount: 5 }, rest: { partyId: ID, amount: 5, paymentType: 'Pay', accountId: ID }, silent: {} },
  {
    tool: 'stf_create', list: 'items', line: { itemId: ID, quantity: 2 }, rest: { fromWarehouseId: ID, toWarehouseId: OTHER_ID },
    silent: { sourceMovementId: 'only the unit cost that is shown on the transfer: it moves no value' },
  },
  { tool: 'pay_record', list: 'splits', line: { accountId: ID, amount: 5 }, rest: { partyId: ID, amount: 5, paymentType: 'Pay', accountId: ID }, silent: {} },
];
const otherValue = (f: ToolParam): unknown => (f.type === 'number' ? 7.5 : f.enum?.at(-1) ?? (f.type === 'uuid' || f.name.endsWith('Id') ? OTHER_ID : 'lain'));

describe('lines a family states in full', () => {
  afterEach(() => { named.on = false; systemAccounts.invalidateCache(); });

  it('another value in any field of a line shows in the summary, unless there is a reason', async () => {
    named.on = true;
    for (const { tool: name, list, line, rest, silent } of LINES) {
      const tool = writes.find((t) => t.name === name)!;
      const fields = tool.params!.find((p) => p.name === list)!.fields!;
      const told = async (first: Record<string, unknown>) => {
        const lines = name === 'je_create' ? [first, { accountId: ID, debit: 0, credit: 5 }] : [first];
        const { amountState, summary } = await describeRequest(tool, { date: '2606-01-01', ...rest, [list]: lines }, WHO);
        expect(amountState, name).toBe(['do_create', 'stf_create'].includes(name) ? 'tanpa_nilai' : 'rupiah');
        expect(summary.teksAgen.map((t) => t.kolom), name).not.toContain(list);
        return JSON.stringify(summary);
      };
      const plain = await told(line);
      const unseen: string[] = [];
      for (const f of fields) if (await told({ ...line, [f.name]: otherValue(f) }) === plain) unseen.push(f.name);
      expect(unseen.sort(), `${name}.${list}`).toEqual(Object.keys(silent).sort());
    }
  });
});

describe('titles and messages', () => {
  afterEach(() => rows.clear());

  it('of every write tool leave out what the agent wrote, and full ids', async () => {
    for (const tool of writes) {
      const args = { ...Object.fromEntries((tool.params ?? []).map((p) => [p.name, sample(p)])), [CLAIM]: CLAIM };
      const digest = await describeRequest(tool, args, WHO);
      const seen = `${digest.summary.judul}\n${messageLines(digest)}`;
      expect(digest.summary.judul, tool.name).not.toMatch(/^$|\{\w+\}/);
      expect(seen, tool.name).not.toContain(CLAIM);
      expect(seen, tool.name).not.toContain(ID);
    }
  });

  it('a record found by its id does not bring its free text into them: that is told apart', async () => {
    for (const [model, column] of Object.entries(FREE_TEXT)) {
      const sources = LABEL_SOURCES.filter((s) => s.model === model);
      expect(sources.length, model).toBeGreaterThan(0);
      for (const s of sources) expect(s.freeText, model).toEqual([column]);
      rows.set(model, { id: ID, code: 'KODE-1', nextRunDate: new Date(0), [column]: CLAIM });
    }
    const told = new Set<string>();
    for (const tool of writes) {
      const digest = await describeRequest(tool, Object.fromEntries((tool.params ?? []).map((p) => [p.name, /Id$|^id$/.test(p.name) ? ID : sample(p)])), WHO);
      expect(`${digest.summary.judul}\n${messageLines(digest)}\n${JSON.stringify(digest.summary.kolom)}`, tool.name).not.toContain(CLAIM);
      if (digest.summary.teksAgen.some((t) => t.kolom === 'id' && t.isi === CLAIM)) told.add(tool.name);
    }
    expect([...told]).toEqual(expect.arrayContaining(['crm_activity_delete', 'crm_contact_delete', 'gm_wo_close', 'rec_execute', 'kas_baris_tetapkan_karyawan', 'appr_approve']));
    const { summary } = await describeRequest(writes.find((t) => t.name === 'gm_wo_close')!, { id: ID }, WHO);
    expect(summary.judul).toContain('KODE-1');
  });

  it('every argument that was sent is somewhere in the summary', async () => {
    for (const tool of writes) {
      const params = tool.params ?? [];
      const { summary } = await describeRequest(tool, Object.fromEntries(params.map((p) => [p.name, sample(p)])), WHO);
      const listed = new Set([...(summary.kolom ?? []).map((k) => k.nama), ...summary.teksAgen.map((t) => t.kolom), ...(STATED[tool.name] ?? [])]);
      const inTitle = (tool.confirm_template ?? '').includes('{id}') ? ['id'] : [];
      expect(params.map((p) => p.name).filter((n) => !listed.has(n) && !inTitle.includes(n)), tool.name).toEqual([]);
    }
  });

  it('content that cannot be read leaves the value unknown instead of failing the call', async () => {
    rows.set('payment', new Proxy({}, { get: () => { throw new Error('db'); } }));
    const digest = await describeRequest(writes.find((t) => t.name === 'pay_cancel')!, { id: ID }, WHO);
    expect(digest).toMatchObject({ amountState: 'tidak_diketahui', amount: null, contentHash: null });
  });

  it('lists, objects, cleared fields and unknown arguments are named, without full ids', async () => {
    const category = await describeRequest(writes.find((t) => t.name === 'gam_asset_cat_update')!, { id: ID, isActive: true, maintenanceChecklistSchema: { oli: CLAIM, ref: ID }, customFieldsSchema: {} }, WHO);
    expect(category.summary.teksAgen).toEqual([{ kolom: 'maintenanceChecklistSchema', isi: `{"oli":"${CLAIM}","ref":"#9f1c2b3d"}` }, { kolom: 'customFieldsSchema', isi: '{}' }]);
    expect(messageLines(category)).toContain('maintenanceChecklistSchema, customFieldsSchema');

    const junk = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`x${i}`, i]));
    const pay = { date: '2606-01-01', partyId: ID, amount: 5, paymentType: 'Pay', accountId: ID, allocations: [], refundSourcePaymentId: ID };
    const { summary } = await describeRequest(writes.find((t) => t.name === 'pay_record')!, { ...junk, ...pay }, WHO);
    expect(summary.kolom).toEqual([{ nama: 'refundSourcePaymentId', nilai: '#9f1c2b3d' }]);
    expect(summary.teksAgen[0]).toEqual({ kolom: 'allocations', isi: '[]' });
    expect(summary.teksAgen.at(-1)).toEqual({ kolom: 'argumen lain', isi: '20 lagi' });

    const clearable = writes.flatMap((tool) => (tool.params ?? []).filter((p) => p.nullable && p.in === 'body').map((p) => ({ tool, p })));
    expect(clearable.length).toBeGreaterThan(0);
    const cleared = await describeRequest(clearable[0].tool, { kosongkan: [clearable[0].p.name] }, WHO);
    expect(cleared.summary.kolom).toEqual([{ nama: clearable[0].p.name, nilai: '(dikosongkan)' }]);
    expect(cleared.summary.teksAgen).toEqual([]);
    expect(cleared.summary.judul).toMatch(/ \(dikosongkan: .+\)$/);
    expect((await describeRequest(clearable[0].tool, { [clearable[0].p.name]: null }, WHO)).summary.kolom).toBeUndefined(); // not sent
  });

  it('text of the agent is kept apart, on one line and cut', async () => {
    const tool = writes.find((t) => t.name === 'wh_create')!;
    const { summary, amountState } = await describeRequest(tool, { code: 'A-1', name: `Gudang\n\u202e${'x'.repeat(400)}`, isDefault: true, sortOrder: 2, 'Rp 0': 'x' }, WHO);
    expect(amountState).toBe('tanpa_nilai');
    expect(summary.kolom).toEqual([{ nama: 'isDefault', nilai: 'ya' }, { nama: 'sortOrder', nilai: '2' }]);
    expect(summary.teksAgen.map((t) => t.kolom)).toEqual(['code', 'name', 'argumen lain']);
    expect(summary.teksAgen[1].isi).toMatch(/^Gudang x+…$/);
    expect(summary.teksAgen[1].isi).toHaveLength(200);
    expect(summary.judul).not.toContain('Gudang x');
  });
});
