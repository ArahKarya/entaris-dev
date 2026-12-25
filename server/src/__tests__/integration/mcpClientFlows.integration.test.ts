/**
 * Package 1 of the AIRA layer end to end with the official MCP client (plan step 13 PR-13.E1, fixture
 * year 2608): whole business flows through /mcp and the real /api chain, on a token made in the settings
 * and signed per person. Counts the requests a person has to decide, and compares books, audit trail
 * and daily summary with the documents. Every guard option and risky feature is off.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { listTools } from '../../ai/registry';
import type { AiraTier } from '../../mcp/constants';
import { META_TOOL_NAMES } from '../../mcp/meta';
import { AIRA_SUMMARY_TYPE, runAiraDailySummary } from '../../services/airaDailySummary';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { McpAgent, closeAgents, stepsOf, waitsOn } from '../helpers/mcpClient';
import { McpHarness, airaAccountant, airaAdmin, inRollback, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { createPurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';
import { bookOf, createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { SearchingAgent } from '../helpers/searchingAgent';
import { mappedCashAccountId } from '../helpers/systemAccountNumbers';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2608;
const DAY = `${Y}-03-10`;
const mcp = new McpHarness();
/** WIB clock on DAY. */
const clock = (time: string) => vi.setSystemTime(new Date(`${DAY}T${time}+07:00`));

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); clock('09:00:00'); });
afterEach(async () => { await closeAgents(); vi.useRealTimers(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; boss: Person; person: Person; token: McpToken; agent: McpAgent }
type Who = (tx: Tx) => Promise<Person>;
const accountant = (level: AiraTier): Who => (tx) => airaAccountant(tx, level);
const admin = (level: AiraTier): Who => (tx) => airaAdmin(tx, level);

async function issueToken(boss: Person, body: Args): Promise<McpToken> {
  const res = await mcp.api(boss, 'POST', '/ai/mcp/tokens', { name: 'IT-13E1', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

/** An agent of `who`, connected with the official client, and the super-admin who decides on the screen. */
const withAgent = (who: Who, fn: (c: World) => Promise<void>) => inRollback(state, async (tx) => {
  await tx.mcpCallLog.deleteMany();
  await tx.notification.deleteMany({ where: { type: AIRA_SUMMARY_TYPE } });
  await setCutoverDay(tx, `${Y}-01-01`);
  const [boss, person] = [await airaAdmin(tx, 'read'), await who(tx)];
  await tx.user.update({ where: { id: person.userId }, data: { fullName: 'Citra' } });
  const token = await issueToken(boss, { allowedUserIds: [person.userId] });
  await fn({ tx, boss, person, token, agent: await McpAgent.connect(mcp, token, { as: person }) });
  expect(await tx.airaSwitch.count()).toBe(0);
});

async function approve(c: World, id: string): Promise<void> {
  expect((await mcp.api(c.boss, 'POST', `/approvals/requests/${id}/approve`, {})).body).toMatchObject({ ok: true, status: 'Approved' });
}

/** One step of the agent, a minute after the last. When it waits, a person approves and the agent asks what became of it. */
async function work(c: World, tool: string, args: Args): Promise<any> {
  vi.setSystemTime(Date.now() + 60_000);
  const answer = await c.agent.call(tool, args);
  expect(answer.isError, `${tool}: ${answer.text}`).toBe(false);
  const id = waitsOn(answer);
  if (!id) return answer.body.data;
  await approve(c, id);
  const [step] = stepsOf(answer);
  expect(step).toMatchObject({ tool: 'appr_request_get', args: { id } });
  const { data } = (await c.agent.call(step.tool, step.args)).body;
  expect(data.status, tool).toBe('Approved');
  return { id: data.documentId };
}

const requestTypes = async (c: World) =>
  (await c.tx.approvalRequest.findMany({ where: { requestedBy: c.person.userId }, orderBy: { createdAt: 'asc' } })).map((r) => r.documentType);

/** Every journal of the fixture year balances and the reports agree with the ledger. */
async function assertBooks(tx: Tx, agingParties: string[]): Promise<void> {
  const rows = await tx.$queryRaw<{ diff: string }[]>`
    SELECT (SUM(i.debit) - SUM(i.credit))::text AS diff FROM journal_entry_accounts i JOIN journal_entries e ON e.id = i.journal_entry_id
     WHERE e.date >= ${`${Y}-01-01`}::date AND e.date <= ${`${Y}-12-31`}::date GROUP BY e.id`;
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.filter((r) => Number(r.diff) !== 0)).toEqual([]);
  await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties });
}

/** The audit trail names the agent and its token for each write; what the approver pressed stays a person's. */
async function assertAudited(c: World, tools: string[]): Promise<void> {
  await vi.waitFor(async () => {
    const rows = await c.tx.auditLog.findMany({ where: { userId: c.person.userId, via: 'mcp' } });
    expect([...new Set(rows.map((r) => (r.viaMeta as { tool: string }).tool))].sort()).toEqual([...tools].sort());
    expect(rows.every((r) => (r.viaMeta as { token: string }).token === 'IT-13E1')).toBe(true);
  }, { timeout: 5_000 });
  expect(await c.tx.auditLog.count({ where: { userId: c.boss.userId, via: 'mcp' } })).toBe(0);
}

/** What the super-admins are told at 17:00. */
async function summaryOf(c: World): Promise<string> {
  clock('17:00:30');
  expect(await runAiraDailySummary(new Date())).toBeGreaterThan(0);
  return (await c.tx.notification.findFirstOrThrow({ where: { type: AIRA_SUMMARY_TYPE, userId: c.boss.userId } })).message;
}
const rupiah = (n: number) => `Rp ${n.toLocaleString('id-ID')}`;
/** One line per posting: what it is, its value (null = the document has none), and whether a person approved it. */
const postings = (lines: [label: string, amount: number | null, approved: boolean][]) =>
  `DIPOSTING (${lines.length})\n${lines.map(([label, amount, approved]) => `- Citra: ${label} 1, ${amount === null ? 'nilai tidak diketahui' : rupiah(amount)}${approved ? '; 1 lewat persetujuan' : ''}`).join('\n')}`;

d('Connecting with the official client', () => {
  it('a one-person token with static headers: full and compact list, search, document, preview; nothing is recorded', () => withAgent(admin('direct'), async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const token = await issueToken(c.boss, { tokenKind: 'satu_orang', allowedUserIds: [c.person.userId] });
    const agent = await McpAgent.connect(mcp, token);
    expect(agent.client.getServerVersion()).toMatchObject({ name: 'entaris' });
    expect(agent.client.getInstructions()).toContain('cari_tool');
    const meta = META_TOOL_NAMES.filter((name) => name !== 'panggil_tool' && name !== 'baca_tool'); // the wrappers of the compact list
    const listed = await agent.tools();
    expect(listed.map((t) => t.name).sort()).toEqual([...meta, ...listTools().map((t) => t.name)].sort());

    const compact = await McpAgent.connect(mcp, token, { compact: true });
    expect((await compact.tools()).map((t) => t.name).sort()).toEqual([...META_TOOL_NAMES].sort());

    const party = { name: 'IT-13E1 Customer baru', partyType: 'Customer' };
    for (const client of [agent, compact]) {
      expect((await client.call('whoami')).body).toMatchObject({ actor: { id: c.person.userId }, aira: { level: 'direct', level_efektif: 'direct' }, identitas_dari: 'aktor_default_token' });
      const { tools } = (await client.call('cari_tool', { query: 'bayar supplier' })).body;
      expect(tools[0]).toMatchObject({ name: 'pay_record', tier: 'langsung' });
      const doc = (await client.call('dokumen_tool', { name: tools[0].name })).body;
      expect(doc).toMatchObject({ boleh_dipakai: true, inputSchema: { required: expect.arrayContaining(tools[0].wajib) } });
      const args = { date: DAY, partyId: w.supplierA.id, paymentType: 'Pay', accountId: w.accounts.cash.id, amount: 1_000 };
      expect((await client.call('pratinjau_tool', { tool: 'pay_record', args })).body).toMatchObject({ ok: true, tindakan: 'langsung', perlu_konfirmasi: true });
    }
    expect(await c.tx.payment.count({ where: { partyId: w.supplierA.id } })).toBe(0);
    expect(await c.tx.party.count({ where: { name: party.name } })).toBe(0);
    // The compact list calls the same tools, by name.
    expect((await compact.call('panggil_tool', { tool: 'party_create', args: party })).body).toMatchObject({ ok: true, status: 201 });
    expect(await c.tx.party.count({ where: { name: party.name } })).toBe(1);
  }), 120_000);
});

const STT = 'Penerimaan barang (STT)';
const BUYERS: [label: string, who: Who, requests: string[], approved: boolean[]][] = [
  ['Accountant, Standar: 3', accountant('standard'), ['ai_tool:gr_create', 'PurchaseInvoice', 'ai_tool:pay_record'], [true, true, true]],
  ['Accountant, Langsung: 1', accountant('direct'), ['PurchaseInvoice'], [false, true, false]],
  ['Admin, Langsung: 0', admin('direct'), [], [false, false, false]],
];

d('Buying: PO, STT, Invoice, payment', () => {
  it.each(BUYERS)('approvals of a person (%s)', (_label, who, requests, [stt, invoice, payment]) => withAgent(who, async (c) => {
    const { tx } = c;
    const w = await createPurchaseFlowWorld(tx, Y);
    const goods = { inventoryItemId: w.item.id, itemName: w.item.name, unit: w.item.unit };
    const ordered = await work(c, 'po_create', { date: DAY, partyId: w.supplierA.id, warehouseId: w.warehouse.id, items: [{ ...goods, quantity: 100, estimatedRate: 5_000, taxPct: 11 }] });
    const po = await work(c, 'po_get', { id: ordered.id });
    expect(po.status).toBe('Submitted');
    const received = await work(c, 'gr_create', { date: DAY, partyId: w.supplierA.id, purchaseOrderId: po.id, items: [{ ...goods, warehouseId: w.warehouse.id, quantity: 100, purchaseOrderItemId: po.items[0].id }] });
    const receipt = await work(c, 'gr_get', { id: received.id });
    const billed = await work(c, 'pi_create', { date: DAY, partyId: w.supplierA.id, items: [{ goodsReceiptItemId: receipt.items[0].id, itemName: w.item.name, unit: w.item.unit, quantity: 100, rate: 5_000, taxPct: 11 }] });
    const bill = await work(c, 'pi_get', { id: billed.id });
    expect(Number(bill.outstanding)).toBe(555_000);
    const paid = await work(c, 'pay_record', {
      date: DAY, partyId: w.supplierA.id, paymentType: 'Pay', accountId: await mappedCashAccountId(tx), amount: 555_000,
      allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: bill.id, amount: 555_000 }],
    });

    expect(await requestTypes(c)).toEqual(requests);
    expect(await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: bill.id } })).toMatchObject({ status: 'Paid', createdBy: c.person.userId });
    expect(Number((await tx.payment.findUniqueOrThrow({ where: { id: paid.id } })).amount)).toBe(555_000);
    expect(await Promise.all([tx.purchaseOrder, tx.goodsReceipt, tx.purchaseInvoice, tx.payment].map((t: any) => t.count({ where: { partyId: w.supplierA.id } })))).toEqual([1, 1, 1, 1]);
    expect((await bookOf(tx, w.item.id)).stock).toBe('100.000');
    await assertLedgerInvariant(tx, [w.item.id]);
    await assertBooks(tx, [w.supplierA.id]);
    await assertAudited(c, ['po_create', 'gr_create', 'pi_create', 'pay_record']);

    const text = await summaryOf(c);
    expect(text).toContain('3 diposting, 0 dibatalkan');
    for (const line of postings([[STT, null, stt], ['Invoice pembelian', 555_000, invoice], ['Pembayaran ke Supplier', 555_000, payment]]).split('\n')) expect(text).toContain(line);
    expect(text).not.toContain('MENUNGGU PERSETUJUAN DOKUMEN');
  }), 170_000);
});

/** 100 kg in warehouse A before the agent starts. */
async function stocked(tx: Tx): Promise<SalesFlowWorld> {
  const w = await createSalesFlowWorld(tx, Y);
  await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 5_000, day: `${Y}-02-01` });
  return w;
}
const SOLD = ['ai_tool:so_generate_do', 'ai_tool:si_create', 'ai_tool:pay_record'];
/** 40 kg sold and paid for, for `total`. */
async function assertSold(c: World, w: SalesFlowWorld, total: number, approved: boolean): Promise<void> {
  const invoice = await c.tx.salesInvoice.findFirstOrThrow({ where: { partyId: w.customer.id } });
  expect({ status: invoice.status, total: Number(invoice.grandTotal), left: Number(invoice.outstanding) }).toEqual({ status: 'Paid', total, left: 0 });
  expect(await Promise.all([c.tx.salesOrder, c.tx.deliveryOrder, c.tx.salesInvoice, c.tx.payment].map((t: any) => t.count({ where: { partyId: w.customer.id } })))).toEqual([1, 1, 1, 1]);
  expect((await bookOf(c.tx, w.item.id)).stock).toBe('60.000');
  await assertLedgerInvariant(c.tx, [w.item.id]);
  await assertBooks(c.tx, [w.customer.id]);
  await assertAudited(c, ['so_create', 'so_submit', 'so_generate_do', 'si_create', 'pay_record']);
  const text = await summaryOf(c);
  for (const line of postings([['Surat Jalan', null, approved], ['Invoice penjualan', total, approved], ['Penerimaan dari Customer', total, approved]]).split('\n')) expect(text).toContain(line);
}

d('Selling: Sales Order, Surat Jalan, Invoice, money received', () => {
  it.each<[string, Who, string[]]>([
    ['Accountant, Standar: 3', accountant('standard'), SOLD],
    ['Accountant, Langsung: 0', accountant('direct'), []],
  ])('approvals of a person (%s)', (_label, who, requests) => withAgent(who, async (c) => {
    const w = await stocked(c.tx);
    const draft = await work(c, 'so_create', { date: DAY, partyId: w.customer.id, items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 40, unit: 'kg', rate: 9_000 }] });
    await work(c, 'so_submit', { id: draft.id });
    const order = await work(c, 'so_get', { id: draft.id });
    const sent = await work(c, 'so_generate_do', { id: order.id, date: DAY, items: [{ salesOrderItemId: order.items[0].id, quantity: 40, warehouseId: w.warehouseA.id }] });
    const note = await work(c, 'do_get', { id: sent.id });
    const billed = await work(c, 'si_create', {
      date: DAY, partyId: w.customer.id, items: [{ deliveryOrderItemId: note.items[0].id, inventoryItemId: w.item.id, itemName: w.item.name, quantity: 40, unit: 'kg', rate: 9_000, taxPct: 11 }],
    });
    await work(c, 'pay_record', {
      date: DAY, partyId: w.customer.id, paymentType: 'Receive', accountId: await mappedCashAccountId(c.tx), amount: 399_600,
      allocations: [{ invoiceType: 'SalesInvoice', invoiceId: billed.id, amount: 399_600 }],
    });
    expect(await requestTypes(c)).toEqual(requests);
    await assertSold(c, w, 399_600, requests.length > 0);
  }), 170_000);

  it('an agent that knows no tool name gets there with cari_tool and what the answers say', () => withAgent(accountant('standard'), async (c) => {
    const script = readFileSync(join(__dirname, '../helpers/searchingAgent.ts'), 'utf8');
    const named = [...listTools().map((t) => t.name), ...META_TOOL_NAMES].filter((name) => new RegExp(`\\b${name}\\b`).test(script));
    expect(named).toEqual(['cari_tool']);

    const w = await stocked(c.tx);
    const cash = await c.tx.account.findUniqueOrThrow({ where: { id: await mappedCashAccountId(c.tx) } });
    const agent = await new SearchingAgent(c.agent, { decide: (id) => approve(c, id) }).start();
    const nameOf = async (table: 'party' | 'warehouse', id: string) => (await (c.tx[table] as Tx['party']).findUniqueOrThrow({ where: { id } })).name;
    await agent.sell({
      date: DAY, customer: await nameOf('party', w.customer.id), item: w.item.name, warehouse: await nameOf('warehouse', w.warehouseA.id),
      cashAccount: cash.name, quantity: 40, unit: 'kg', rate: 9_000,
    });
    expect(agent.path.filter((name) => ['so_create', 'so_submit', 'so_generate_do', 'si_create', 'pay_record'].includes(name)), agent.path.join(' > '))
      .toEqual(['so_create', 'so_submit', 'so_generate_do', 'si_create', 'pay_record']);
    expect(await requestTypes(c)).toEqual(SOLD);
    await assertSold(c, w, 360_000, true);
  }), 170_000);
});

d('Cash book from the lines of receipts', () => {
  it.each<[string, AiraTier, string[]]>([
    ['Standar: 1', 'standard', ['ai_tool:kas_draft_posting']],
    ['Langsung: 0', 'direct', []],
  ])('one journal per line, approvals of a person (%s)', (_label, level, requests) => withAgent(accountant(level), async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const income = await c.tx.account.create({ data: { name: 'IT-13E1 pendapatan lain', accountNumber: `IT-13E1-${Date.now()}`, accountType: 'REVENUE', rootType: 'REVENUE' } });
    const { accountNumber: expense } = await c.tx.account.findUniqueOrThrow({ where: { id: w.accounts.expense.id } });
    const draft = await work(c, 'kas_buat_draft_dari_baris', {
      entryDate: DAY, cashAccountId: w.accounts.cash.id, sourceNote: 'Nota 10 Maret',
      rows: [
        { description: 'IT-13E1 beli ATK', keluar: 125_000, txnType: 'pengeluaran', accountCode: expense, confidence: 0.95 },
        { description: 'IT-13E1 jual karung bekas', masuk: 300_000, txnType: 'pemasukan', accountCode: income.accountNumber, confidence: 0.95 },
      ],
    });
    expect(await c.tx.journalEntry.count({ where: { sourceType: 'CASH_BOOK', date: { gte: new Date(`${Y}-01-01`) } } })).toBe(0);
    await work(c, 'kas_draft_posting', { id: draft.id });

    expect(await requestTypes(c)).toEqual(requests);
    expect(await c.tx.cashBookDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'Posted' });
    const journals = await c.tx.journalEntry.findMany({ where: { sourceType: 'CASH_BOOK', date: { gte: new Date(`${Y}-01-01`) } }, include: { items: true } });
    const lines = journals.flatMap((j) => j.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)]));
    expect(journals).toHaveLength(2);
    expect(lines).toHaveLength(4);
    expect(lines).toEqual(expect.arrayContaining([
      [w.accounts.expense.id, 125_000, 0], [w.accounts.cash.id, 0, 125_000], [w.accounts.cash.id, 300_000, 0], [income.id, 0, 300_000],
    ]));
    await assertBooks(c.tx, []);
    await assertAudited(c, ['kas_buat_draft_dari_baris', 'kas_draft_posting']);
    expect(await summaryOf(c)).toContain(`DIPOSTING (1)\n- Citra: Buku kas 1`);
  }), 120_000);
});

d('Refused without any option of the Admin', () => {
  const journal = (w: PaymentFlowWorld, date = DAY): Args => ({
    date, narration: 'IT-13E1 jurnal', items: [{ accountId: w.accounts.expense.id, debit: 1_000, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: 1_000 }],
  });
  const recorded = async (c: World) => [
    await c.tx.journalEntry.count({ where: { createdBy: c.person.userId } }), await c.tx.approvalRequest.count({ where: { requestedBy: c.person.userId } }),
  ];

  it('level Baca saja, and a person without the right: the tool is not listed and a call to it does nothing', () => withAgent(admin('read'), async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const risk = new Map(listTools().map((t) => [t.name, t.risk]));
    expect((await c.agent.tools()).filter((t) => (risk.get(t.name) ?? 'read') !== 'read')).toEqual([]);
    expect((await c.agent.call('je_list')).body).toMatchObject({ ok: true, status: 200 });
    expect((await c.agent.call('je_create', journal(w))).isError).toBe(true);

    const clerk = await createCapUser(c.tx, [], { perms: { parties: 'edit' } });
    await c.tx.user.update({ where: { id: clerk.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
    const agent = await McpAgent.connect(mcp, await issueToken(c.boss, { allowedUserIds: [clerk.userId] }), { as: clerk });
    const listed = (await agent.tools()).map((t) => t.name);
    expect(listed).toContain('party_create');
    expect(listed).not.toContain('je_create');
    expect((await agent.call('je_create', journal(w))).isError).toBe(true);
    expect(await c.tx.journalEntry.count({ where: { createdBy: clerk.userId } })).toBe(0);
    expect(await recorded(c)).toEqual([0, 0]);
  }), 120_000);

  it('a locked period and a closed year, on level Langsung', () => withAgent(admin('direct'), async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    await createFiscalYear(c.tx, { year: Y - 1, isClosed: true });
    const lock = new Date(`${Y}-02-28`);
    await c.tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate: lock }, update: { lockDate: lock } });
    for (const [date, code] of [[`${Y}-02-28`, 'PERIOD_LOCKED'], [`${Y - 1}-06-30`, 'PERIOD_CLOSED']]) {
      expect((await c.agent.call('je_create', journal(w, date))).body, date).toMatchObject({ ok: false, details: { code } });
    }
    expect(await recorded(c)).toEqual([0, 0]);
    expect((await c.agent.call('je_create', journal(w))).body).toMatchObject({ ok: true, status: 201 });
    expect(await recorded(c)).toEqual([1, 0]);
    await assertBooks(c.tx, []);
  }), 120_000);

  it('kill switch, a revoked token, and a person the token does not name: the client gets the HTTP refusal', () => withAgent(admin('direct'), async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const post = () => c.agent.call('je_create', journal(w));
    const setAira = async (agenticEnabled: boolean) => expect((await mcp.api(c.boss, 'PUT', '/ai/mcp/status', { agenticEnabled })).body).toEqual({ enabled: agenticEnabled });
    await setAira(false);
    await expect(post()).rejects.toMatchObject({ code: 503, message: expect.stringContaining('agentic_disabled') });
    await setAira(true);

    const outsider = await airaAccountant(c.tx, 'direct');
    await expect(McpAgent.connect(mcp, c.token, { as: outsider })).rejects.toMatchObject({ code: 403, message: expect.stringContaining('actor_not_allowed') });
    expect(await recorded(c)).toEqual([0, 0]);
    expect((await post()).body).toMatchObject({ ok: true, status: 201 });

    expect((await mcp.api(c.boss, 'POST', `/ai/mcp/tokens/${c.token.id}/revoke`)).status).toBe(200);
    await expect(post()).rejects.toMatchObject({ code: 401, message: expect.stringContaining('token_revoked') });
    await expect(McpAgent.connect(mcp, c.token, { as: c.person })).rejects.toMatchObject({ code: 401 });
    expect(await recorded(c)).toEqual([1, 0]);
    await assertBooks(c.tx, []);
  }), 120_000);
});
