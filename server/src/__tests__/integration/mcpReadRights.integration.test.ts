/**
 * What an agent may read (plan step 13 PR-13.H1), over HTTP to /mcp with every router of index.ts
 * behind it. Reference data without figures is open to every AIRA user, a PDF follows its document, and
 * nothing else opens: MCP is never looser than the route, and where it is stricter the tool says why
 * ("Lewat AIRA ..." in its access note). Nothing is posted; every test is rolled back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
/** A cash balance no other figure repeats; also the residue a former system account still holds. */
const BALANCE = '987654321.98';
const residue = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../services/systemAccountRemap', async (original) => ({ ...(await original<object>()), findFormerResidues: async () => residue.rows }));

import { getTool, listTools } from '../../ai/registry';
import type { ToolDef } from '../../ai/types';
import { DEFAULT_CAPS, DEFAULT_MATRIX } from '../../constants/modules';
import { PDF_DOCS, type PdfKind } from '../../services/documentPdf';
import { can, hasCap } from '../../services/permissionService';
import { apiMountsOfIndex } from '../helpers/apiMounts';
import { McpHarness, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;

const NEW_TOOL = 'coa_reference';
const REFERENCE = [NEW_TOOL, 'fy_list', 'payreqtype_list', 'sysacct_get', 'tax_get_config'];
/** Shown to some roles whose call the route then refuses, as before: it asks for more than the tool's module. */
const ROUTE_ASKS_MORE = ['eambill_list', 'eambill_summary', 'gr_landed_targets'];
/** Owner decisions of step 14: only a super-admin imports (30), StaffProduksi fills in count drafts without posting (32). */
const LOST: Readonly<Record<string, readonly string[]>> = { Accountant: ['fa_import', 'fa_import_check'] };
const DRAFT_TOOLS = ['opn_draft_create', 'opn_draft_discard', 'opn_draft_get', 'opn_draft_list', 'opn_draft_recheck', 'opn_draft_update', 'opn_shrinkage', 'opn_system_stock'];
const NO_ID = '00000000-0000-4000-8000-000000000000';
const READ = listTools().filter((t) => t.risk === 'read');

let mcp: McpHarness;
beforeAll(async () => { if (process.env.DATABASE_URL) mcp = await new McpHarness(await apiMountsOfIndex()).start(); }, 120_000);
afterAll(async () => { await mcp?.stop(); });

const run = (fn: (tx: Tx) => Promise<void>) => inRollback(state, fn);

type Perms = Parameters<typeof createCapUser>[2];
async function airaPerson(tx: Tx, caps: readonly string[], perms: NonNullable<Perms>['perms']): Promise<Person> {
  const person = await createCapUser(tx, caps, { perms });
  await tx.user.update({ where: { id: person.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
  return person;
}
const BUILT_IN = ['Admin', 'Accountant', 'StaffProduksi', 'Viewer'];
const builtIn = (tx: Tx, role: string) => (role === 'Admin' ? airaAdmin(tx, 'direct') : airaPerson(tx, DEFAULT_CAPS[role], DEFAULT_MATRIX[role]));

/** The rule before this change, frozen: the tool's module, except four that no role matrix has. */
async function mayBefore(role: string, tool: ToolDef): Promise<boolean> {
  if (tool.name === NEW_TOOL) return false;
  const module = tool.name === 'doc_pdf_get' ? 'sales_order' : tool.module;
  if (!['notifications', 'attachments', 'payment_request', 'chat_history'].includes(module) && !(await can(role, module, tool.permAction))) return false;
  return !tool.requiresCapability || hasCap(role, tool.requiresCapability);
}

async function listed(token: McpToken): Promise<Set<string>> {
  const { body } = await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  return new Set((body.result.tools as { name: string }[]).map((t) => t.name));
}

async function dataOf(token: McpToken, tool: string, args: Record<string, unknown> = {}): Promise<any> { // body of any route
  const answer = await mcp.call(token, tool, args);
  expect(answer.isError, `${tool}: ${answer.text}`).toBe(false);
  return answer.body.data;
}

/** Marks every mapped cash account with BALANCE (the stored figure the account routes answer). */
async function markCash(tx: Tx): Promise<void> {
  const cash = await tx.systemAccountMapping.findMany({ where: { role: 'CASH' }, select: { accountId: true } });
  expect(cash.length).toBeGreaterThan(0);
  await tx.$executeRaw`UPDATE accounts SET balance = ${BALANCE}::numeric WHERE id = ANY(${cash.map((c) => c.accountId)})`;
  residue.rows = [{ role: 'INVENTORY', balance: BALANCE, sweepable: true }];
}

d('Read rights through AIRA', () => {
  it('each built-in role keeps every tool it had and gains only the reference data, but for the decided changes', async () => {
    await run(async (tx) => {
      for (const role of BUILT_IN) {
        const person = await builtIn(tx, role);
        const names = await listed(await mcpToken(person));
        const before = new Set<string>();
        for (const tool of listTools()) if (await mayBefore(person.role, tool)) before.add(tool.name);
        expect([...before].filter((n) => !names.has(n)), `${role} lost`).toEqual(LOST[role] ?? []);
        const gained = listTools().map((t) => t.name).filter((n) => names.has(n) && !before.has(n)).sort();
        expect(gained, `${role} gained`).toEqual(role === 'Admin' ? [NEW_TOOL] : [...REFERENCE, ...(role === 'StaffProduksi' ? DRAFT_TOOLS : [])].sort());
      }
    });
  }, 180_000);

  it('no read tool is looser than its route, and a stricter one says why', async () => {
    await run(async (tx) => {
      const refused = new Set<string>();
      const stricter = new Set<string>();
      const failed: string[] = [];
      for (const role of [...BUILT_IN, 'no rights']) {
        const person = role === 'no rights' ? await airaPerson(tx, [], {}) : await builtIn(tx, role);
        const token = await mcpToken(person);
        const names = await listed(token);
        for (const tool of READ) {
          const [method, path] = tool.handler.split(' ');
          const query = tool.name === 'party_open_invoices' ? '?side=purchase' : '';
          const { status } = await mcp.api(person, method, path.replace(/^\/api/, '').replace(/:\w+/g, NO_ID) + query, method === 'GET' ? undefined : {}, { via: 'mcp' });
          if (status >= 500) failed.push(`${role} ${tool.name}: ${status}`);
          if (names.has(tool.name) && status === 403) {
            refused.add(tool.name);
            expect((await mcp.call(token, tool.name)).body, `${role} ${tool.name}`).toMatchObject({ ok: false, status: 403 });
          }
          if (!names.has(tool.name) && status !== 403) stricter.add(tool.name);
        }
      }
      expect(failed).toEqual([]);
      expect([...refused].sort()).toEqual(ROUTE_ASKS_MORE);
      const explained = READ.filter((t) => t.accessNote?.includes('Lewat AIRA')).map((t) => t.name);
      expect(explained.sort()).toEqual([...stricter].sort());
    });
  }, 300_000);

  it('an Accountant reads fiscal years, taxes, system accounts and request types', async () => {
    await run(async (tx) => {
      const token = await mcpToken(await builtIn(tx, 'Accountant'));
      const year = await tx.fiscalYear.findFirstOrThrow({ select: { name: true } });
      expect((await dataOf(token, 'fy_list')).map((y: { name: string }) => y.name)).toContain(year.name);
      expect(await dataOf(token, 'tax_get_config')).toEqual(expect.any(Array));
      expect(await dataOf(token, 'payreqtype_list')).toEqual(expect.any(Array));
      expect((await dataOf(token, 'sysacct_get')).mappings.CASH.length).toBeGreaterThan(0);
    });
  }, 120_000);

  it('Staf Produksi gets the account list, never a balance or a profit', async () => {
    await run(async (tx) => {
      await markCash(tx);
      const staff = await mcpToken(await builtIn(tx, 'StaffProduksi'));
      const all = await dataOf(staff, NEW_TOOL);
      expect(all.length).toBe(await tx.account.count({ where: { isActive: true } }));
      for (const row of all) expect(Object.keys(row).sort()).toEqual(['accountNumber', 'accountType', 'id', 'isGroup', 'name', 'partyRole', 'rootType']);
      const cash = await dataOf(staff, NEW_TOOL, { rule: 'payment_account' });
      const mapped = (await dataOf(staff, 'sysacct_get')).mappings.CASH.map((m: { accountId: string }) => m.accountId);
      expect(cash.length).toBeGreaterThan(0);
      for (const { id } of cash) expect(mapped).toContain(id);

      for (const tool of ['coa_list', 'coa_flat', 'get_cash_position', 'rpt_balance_sheet', 'rpt_profit_loss', 'get_trial_balance', 'rpt_dash_monthly_profit']) {
        expect((await mcp.call(staff, tool)).body, tool).toMatchObject({ ok: false, error: expect.stringContaining('Akses ditolak') });
      }
      // Whatever the role may read without arguments.
      const names = await listed(staff);
      const leaks: string[] = [];
      for (const tool of READ) {
        if (!names.has(tool.name) || tool.params?.some((p) => p.required)) continue;
        const { text } = await mcp.call(staff, tool.name);
        if (text.includes('987654321')) leaks.push(tool.name);
      }
      expect(leaks).toEqual([]);
    });
  }, 300_000);

  it('figures inside the reference answers stay with those who had them', async () => {
    await run(async (tx) => {
      await markCash(tx);
      const type = await tx.paymentRequestType.create({ data: { code: 'IT-13H1', name: 'IT-13H1', kind: 'OTHER' } });
      const typeOf = async (token: McpToken) => (await dataOf(token, 'payreqtype_list')).find((t: { id: string }) => t.id === type.id);
      const staffPerson = await builtIn(tx, 'StaffProduksi');
      const staff = await mcpToken(staffPerson);
      expect(await dataOf(staff, 'sysacct_get')).not.toHaveProperty('formerResidues');
      expect(await typeOf(staff)).not.toHaveProperty('_count');
      // The Bagan Akun right covers balances, the Pengaturan right all of it, as before.
      const viewer = await mcpToken(await builtIn(tx, 'Viewer'));
      expect((await dataOf(viewer, 'sysacct_get')).formerResidues).toEqual(residue.rows);
      expect(await typeOf(viewer)).not.toHaveProperty('_count');
      for (const person of [await airaAdmin(tx, 'direct'), await airaPerson(tx, [], { settings: 'view' })]) {
        const token = await mcpToken(person);
        expect((await dataOf(token, 'sysacct_get')).formerResidues).toEqual(residue.rows);
        expect((await typeOf(token))._count).toEqual({ requests: 0 });
      }
      // The screens of a person keep every field.
      expect((await mcp.api(staffPerson, 'GET', '/system-accounts')).body.formerResidues).toEqual(residue.rows);
      expect((await mcp.api(staffPerson, 'GET', '/payment-request-types')).body.find((t: { id: string }) => t.id === type.id)._count).toEqual({ requests: 0 });
    });
  }, 120_000);

  it('a PDF follows the right on its document, and none that worked is refused', async () => {
    await run(async (tx) => {
      const docId = (kind: PdfKind) => (kind === 'report_aging' ? 'Customer' : ['report_balance_sheet', 'report_daily'].includes(kind) ? '2026-01-31' : kind.startsWith('report_') ? '2026-01-01..2026-01-31' : NO_ID);
      const kinds = Object.keys(PDF_DOCS) as PdfKind[];
      const linked = async (token: McpToken) => {
        const out: PdfKind[] = [];
        for (const docType of kinds) if ((await mcp.call(token, 'doc_pdf_get', { docType, docId: docId(docType) })).body.ok) out.push(docType);
        return out.sort();
      };
      const reports = kinds.filter((k) => k.startsWith('report_'));
      const requests: PdfKind[] = ['payment_request', 'payment_request_settlement'];
      expect(await linked(await mcpToken(await builtIn(tx, 'Admin')))).toEqual([...kinds].sort());
      expect(await linked(await mcpToken(await builtIn(tx, 'Accountant')))).toEqual([...kinds].sort());
      expect(await linked(await mcpToken(await builtIn(tx, 'StaffProduksi')))).toEqual(['delivery_order', 'goods_receipt', 'production_run', 'purchase_invoice', 'purchase_order', 'sales_order', 'sales_return', 'stock_transfer']);
      expect(await linked(await mcpToken(await builtIn(tx, 'Viewer')))).toEqual([
        'delivery_order', 'goods_receipt', 'proforma_invoice', 'purchase_order', 'quotation', 'sales_invoice', 'sales_order', ...reports,
      ].sort());

      // Roles without the Sales Order right: refused altogether before.
      expect(await linked(await mcpToken(await airaPerson(tx, [], { purchase_order: 'view' })))).toEqual(['purchase_order']);
      expect(await linked(await mcpToken(await airaPerson(tx, [], { payment_request: 'view' })))).toEqual(requests);
      expect(await linked(await mcpToken(await airaPerson(tx, [], {})))).toEqual([]);
    });
  }, 180_000);

  it('the PDF of a payment request opens for the people who can open the request, and for no one else', async () => {
    await run(async (tx) => {
      const [requester, supervisor, other] = [await builtIn(tx, 'StaffProduksi'), await airaPerson(tx, [], {}), await builtIn(tx, 'StaffProduksi')];
      const type = await tx.paymentRequestType.create({ data: { code: 'IT-13H1', name: 'IT-13H1', kind: 'OTHER' } });
      const request = await tx.paymentRequest.create({
        data: { number: `IT-13H1-${Date.now()}`, requesterId: requester.userId, supervisorId: supervisor.userId, typeId: type.id, payeeName: 'IT-13H1', purpose: 'IT-13H1', status: 'SUBMITTED' },
      });
      const link = async (person: Person, docId: string, docType = 'payment_request') => (await mcp.call(await mcpToken(person), 'doc_pdf_get', { docType, docId })).body;
      for (const person of [requester, supervisor]) {
        expect(await link(person, request.id)).toMatchObject({ ok: true, data: { docType: 'payment_request', url: expect.stringContaining('/api/files/dl/') } });
        expect(await link(person, request.id, 'payment_request_settlement')).toMatchObject({ ok: true });
      }
      const refused = await link(other, request.id);
      expect(refused).toMatchObject({ ok: false, status: 403 });
      expect(await link(other, NO_ID)).toEqual(refused);
    });
  }, 120_000);

  it('the reference tools read the route they are open for', () => {
    expect(REFERENCE.map((name) => getTool(name)?.handler)).toEqual([
      'GET /api/coa/reference', 'GET /api/fiscal-years', 'GET /api/payment-request-types', 'GET /api/system-accounts', 'GET /api/tax/config',
    ]);
  });
});
