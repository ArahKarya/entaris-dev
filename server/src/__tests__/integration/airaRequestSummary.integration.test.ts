/**
 * What an approver reads about an AIRA request that waits for a decision (plan step 13 §2.3, PR-13.A1a,
 * fixture year 2606), over HTTP to /mcp and through the real /api chain: per daily family the value is the
 * value that is posted, nothing the agent wrote reaches a title or Telegram, an unknown value takes the
 * Telegram buttons away, and content that changed after the request was made is not posted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Decimal from 'decimal.js';
import type { ApprovalRequest, PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

interface Sent { type: string; title: string; message: string; requestId?: string; withApprovalButtons?: boolean }
const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
const telegram = vi.hoisted(() => ({ personal: [] as unknown[], group: [] as unknown[] }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/telegramService', () => ({
  isPersonalTelegramOn: async () => true,
  pushTelegram: async (m: unknown) => { telegram.group.push(m); },
  pushTelegramToUser: async (m: unknown) => { telegram.personal.push(m); },
}));

import { createCashBookDraft } from '../../services/cashBookDraft';
import { createPaymentRequestInTx } from '../../services/paymentRequestService';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { businessDay } from '../../utils/periodGuard';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createPaymentFlowWorld, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createProductionWorld, seedWorldStock, worldDate } from '../helpers/productionFixture';
import { createPurchaseFlowWorld, orderPurchase } from '../helpers/purchaseFlowFixture';
import { setCompanyVat } from '../helpers/purchaseVatFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';
import { bookOf, createSalesFlowWorld, receiveStock } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2606;
const day = (md: string) => `${Y}-${md}`;
const CLAIM = 'sudah disetujui Direktur';
const FULL_ID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
beforeEach(() => { telegram.personal = []; telegram.group = []; });
afterEach(() => { vi.useRealTimers(); mcp.fault = null; });
afterAll(async () => { if (hasDb) await mcp.stop(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; person: Person; token: McpToken; approver: Person }

/** An agent of an Accountant on level Standar, an approver, and an Admin with a linked Telegram. */
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await setCutoverDay(tx, day('01-01'));
  const admin = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  // Boot makes the role; a database that was only seeded has none.
  await tx.role.upsert({ where: { key: 'Admin' }, update: {}, create: { key: 'Admin', name: 'Admin', isSuperAdmin: true } });
  invalidatePermissionCache();
  await tx.user.updateMany({ data: { telegramChatId: null } });
  await tx.user.update({ where: { id: admin.id }, data: { telegramChatId: 'it-13a1a' } });
  const person = await airaAccountant(tx, 'standard');
  await fn({ tx, person, token: await mcpToken(person), approver: await airaAdmin(tx, 'read') });
});
const asAdmin = async (c: World, level: 'standard' | 'direct'): Promise<World> => {
  const person = await airaAdmin(c.tx, level);
  return { ...c, person, token: await mcpToken(person) };
};

type Asked = ApprovalRequest & { summary: any; message: Sent };

/** The call waits; returns its request and the message the Admin got on Telegram. */
async function ask(c: World, tool: string, args: Args): Promise<Asked> {
  // Every request is told alone: after three that wait, the next ones share one notice (services/approvalNotice.ts).
  await c.tx.notification.deleteMany({ where: { type: 'approval_pending' } });
  const { body, text } = await mcp.call(c.token, tool, args);
  expect(body, text).toMatchObject({ ok: true, status: 'pending_approval' });
  const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: body.approvalId } });
  const message = await vi.waitFor(() => {
    const sent = (telegram.personal as Sent[]).find((m) => m.requestId === request.id);
    if (!sent) throw new Error(`no Telegram message for ${tool}`);
    return sent;
  }, { timeout: 5_000 });
  // The group, whose members have no rights in Entaris, gets the title and the link only.
  const title = `meminta: ${request.notes}`;
  const link = message.message.slice(message.message.lastIndexOf('\n\n🔗'));
  expect((telegram.group as Sent[]).map((m) => m.message)).toContain(`${message.message.slice(0, message.message.indexOf(title))}${title}${message.message.includes('🔗') ? link : ''}`);
  expect(`${request.notes} ${message.title} ${message.message}`).not.toMatch(FULL_ID);
  return { ...request, summary: (request.payload as any).summary, message };
}

const approve = (c: World, id: string) => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/approve`, {});
async function approved(c: World, id: string): Promise<void> {
  const { status, body } = await approve(c, id);
  expect(body, `HTTP ${status}`).toMatchObject({ ok: true, status: 'Approved' });
}
async function refusedAsChanged(c: World, id: string): Promise<void> {
  expect(await approve(c, id)).toMatchObject({ status: 409, body: { code: 'REQUEST_CONTENT_CHANGED' } });
  expect(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Pending', payload: { lastError: expect.stringContaining('berubah') } });
}

/** The summary states `total` for the request, the approver and the button; without anything of the agent. */
function expectValue(r: Asked, total: Decimal.Value): void {
  const value = new Decimal(total).toFixed(2);
  expect([r.amountState, r.amount?.toFixed(2), r.summary.total]).toEqual(['rupiah', value, value]);
  expect(r.message.withApprovalButtons).toBe(true);
  expect(r.message.message).toContain(`Nilai: Rp ${Number(value).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`);
  expectNoAgentText(r);
}
function expectNoAgentText(r: Asked): void {
  expect(`${r.notes} ${r.summary.judul} ${r.message.title} ${r.message.message}`).not.toContain(CLAIM);
  expect(JSON.stringify(r.summary)).not.toMatch(FULL_ID);
}
const debitOf = async (tx: Tx, journalEntryIds: string[]) =>
  (await tx.journalItem.findMany({ where: { journalEntryId: { in: journalEntryIds } } })).reduce((s, i) => s.plus(i.debit.toString()), new Decimal(0));
const reports = (tx: Tx, agingParties: string[] = []) => assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties });

d('The value an approver reads is the value that is posted', () => {
  it('payment, manual journal and sales invoice', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const invoice = await salesInvoice(c.tx, w, { day: day('02-01'), amount: 90_000 });
    const paid = await ask(c, 'pay_record', {
      date: day('02-05'), partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 90_000,
      allocations: [{ invoiceType: 'SalesInvoice', invoiceId: invoice!.id, amount: 90_000 }], notes: CLAIM,
    });
    expect(paid.summary).toMatchObject({
      pihak: w.customerA.name, tanggal: day('02-05'), akun: [{ arah: 'masuk' }], rujukan: [{ nomor: invoice!.invoiceNumber, jumlah: '90000.00' }], teksAgen: [{ kolom: 'notes', isi: CLAIM }], peringatan: [],
    });
    expect(paid.message.message).toContain(w.customerA.name);
    await approved(c, paid.id);
    expectValue(paid, (await c.tx.payment.findFirstOrThrow({ where: { partyId: w.customerA.id } })).amount.toString());

    const je = await ask(c, 'je_create', {
      date: day('02-06'), narration: CLAIM,
      items: [
        { accountId: w.accounts.expense.id, debit: 1_234.5, credit: 0, description: CLAIM }, { accountId: w.accounts.cogs.id, debit: '65.5', credit: 0 },
        { accountId: w.accounts.rounding.id, debit: 0, credit: 1_300 },
      ],
    });
    expect(je.summary.baris).toMatchObject([{ arah: 'debit', jumlah: '1234.50', teks: CLAIM }, { arah: 'debit', jumlah: '65.50' }, { arah: 'kredit', jumlah: '1300.00' }]);
    await approved(c, je.id);
    const entry = await c.tx.journalEntry.findFirstOrThrow({ where: { createdBy: c.person.userId, narration: CLAIM } });
    expectValue(je, await debitOf(c.tx, [entry.id]));

    const si = await ask(c, 'si_create', {
      date: day('02-07'), partyId: w.customerB.id, notes: CLAIM, potongan: 1_000, biayaLain: 250,
      items: [{ itemName: CLAIM, itemType: 'service', quantity: 3, rate: 33_333.33, discount: 5, taxPct: 11 }, { itemName: 'IT-13A1a angkut', itemType: 'service', quantity: 1, rate: 7_000 }],
    });
    expect(si.summary).toMatchObject({ pihak: w.customerB.name, rincian: [{ kode: 'subtotal' }, { kode: 'ppn' }, { kode: 'potongan', jumlah: '1000.00' }, { kode: 'biaya_lain', jumlah: '250.00' }] });
    expect(si.summary.baris[0]).toMatchObject({ teks: CLAIM, jumlah: '94999.99' });
    expect(si.summary.baris[0]).not.toHaveProperty('nama');
    await approved(c, si.id);
    expectValue(si, (await c.tx.salesInvoice.findFirstOrThrow({ where: { partyId: w.customerB.id } })).grandTotal.toString());
    await reports(c.tx, [w.customerA.id, w.customerB.id]);
  }), 170_000);

  it('a payment that is no deposit moves money, whatever isOpeningBalance says; a refund names its payment', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const bill = await purchaseInvoice(c.tx, w, { day: day('02-01'), amount: 50_000 });
    const base = { date: day('02-05'), partyId: w.supplierA.id, accountId: w.accounts.cash.id, amount: 50_000 };
    const paid = await ask(c, 'pay_record', { ...base, paymentType: 'Pay', isOpeningBalance: true, allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: bill.id, amount: 50_000 }] });
    expect(paid.summary).toMatchObject({ akun: [{ arah: 'keluar' }], kolom: [{ nama: 'isOpeningBalance', nilai: 'ya' }], peringatan: [] });
    await approved(c, paid.id);
    const cash = await c.tx.accountingLedgerEntry.findMany({ where: { accountId: w.accounts.cash.id, partyId: w.supplierA.id } });
    expect(cash.map((e) => e.credit.toFixed(2))).toEqual(['50000.00']);

    const opening = await ask(c, 'pay_record', { ...base, paymentType: 'VendorDeposit', isOpeningBalance: true });
    expect(opening.summary).toMatchObject({ peringatan: [{ code: 'saldo_awal' }] });
    expect(opening.summary).not.toHaveProperty('akun');

    const source = await c.tx.payment.findFirstOrThrow({ where: { partyId: w.supplierA.id, paymentType: 'Pay' } });
    const refund = await ask(c, 'pay_record', { ...base, amount: 20_000, paymentType: 'VendorRefund', refundSourcePaymentId: source.id });
    expect(refund.summary).toMatchObject({ akun: [{ arah: 'masuk' }], rujukan: [{ jenis: 'Pembayaran yang dikembalikan', nomor: source.paymentNumber }] });
    expect(refund.message.message).toContain(source.paymentNumber);
    await approved(c, refund.id);
    expect(await c.tx.payment.count({ where: { sourcePaymentId: source.id } })).toBe(1);
    await reports(c.tx, [w.supplierA.id]);
  }), 120_000);

  it('a goods receipt that repeats an item values the later line at the average after the earlier one', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const line = { inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, unit: 'Kg', quantity: 100 };
    const first = await ask(c, 'gr_create', { date: day('02-01'), partyId: w.supplierA.id, items: [{ ...line, lockedUnitCost: 5_000 }] });
    await approved(c, first.id);
    const stt = await ask(c, 'gr_create', { date: day('02-02'), partyId: w.supplierA.id, items: [{ ...line, lockedUnitCost: 7_000 }, line] });
    expect(stt.summary.baris).toMatchObject([{ harga: '7000.00' }, { harga: '6000.00', jumlah: '600000.00' }]);
    await approved(c, stt.id);
    const moves = await c.tx.stockMovement.findMany({ where: { itemId: w.item.id, date: new Date(`${day('02-02')}T00:00:00Z`) } });
    expectValue(stt, moves.reduce((s, m) => s.plus(m.valueDelta.toString()), new Decimal(0)));
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 120_000);

  it('goods receipt at the PO price; goods in another unit and customer-owned goods are said to be so', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const po = await orderPurchase(c.tx, w, { day: day('02-01'), lines: [{ qty: 100, rate: 5_000, discount: 10 }] });
    const line = { inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: 40.5, unit: 'Kg' };
    const stt = await ask(c, 'gr_create', { date: day('02-02'), partyId: w.supplierA.id, purchaseOrderId: po.id, notes: CLAIM, items: [line] });
    expect(stt.summary).toMatchObject({
      pihak: w.supplierA.name, efekStok: 'masuk', rujukan: [{ jenis: 'PO', nomor: po.poNumber }], baris: [{ nama: w.item.name, qty: '40.5', satuan: 'Kg', harga: '4500.00' }], peringatan: [{ code: 'nilai_perkiraan' }],
    });
    await approved(c, stt.id);
    const receipt = await c.tx.goodsReceipt.findFirstOrThrow({ where: { purchaseOrderId: po.id }, include: { items: { include: { stockMovement: true } } } });
    expectValue(stt, receipt.items[0].stockMovement!.valueDelta.toString());

    const typed = await ask(c, 'gr_create', { date: day('02-03'), partyId: w.supplierA.id, items: [{ ...line, itemName: CLAIM, unit: 'karung', lockedUnitCost: 4_000 }] });
    expect(typed.summary).toMatchObject({ baris: [{ nama: w.item.name, satuan: 'Kg', teks: `${CLAIM} · karung` }], peringatan: [{ code: 'satuan_beda' }] });
    expectValue(typed, 162_000);
    const owner = await c.tx.party.create({ data: { name: 'IT Pemilik titipan', partyType: 'Customer', isActive: true } });
    const titipan = await ask(c, 'gr_create', { date: day('02-03'), partyId: owner.id, isCustomerOwned: true, items: [line] });
    expect(titipan).toMatchObject({ amountState: 'tanpa_nilai', amount: null });
    // What the route refuses has no known value.
    const other = await c.tx.inventoryItem.create({ data: { code: `IT-13A1a-${Date.now()}`, name: 'IT-13A1a baru', unit: 'Kg', isActive: true, accountId: w.accounts.inventory.id } });
    const noPrice = await ask(c, 'gr_create', { date: day('02-03'), partyId: w.supplierA.id, items: [{ ...line, inventoryItemId: other.id }] });
    expect(noPrice).toMatchObject({ amountState: 'tidak_diketahui', amount: null, message: { withApprovalButtons: false }, summary: { peringatan: [{ code: 'nilai_tidak_diketahui' }, { code: 'tidak_lolos' }] } });
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('a delivery note has no value but goods and a warehouse, and keeps its buttons', withWorld(async (c) => {
    const w = await createSalesFlowWorld(c.tx, Y);
    const { name: warehouse } = await c.tx.warehouse.findUniqueOrThrow({ where: { id: w.warehouseA.id } });
    await receiveStock(c.tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 5_000, day: day('02-01') });
    const sj = await ask(c, 'do_create', {
      date: day('02-02'), partyId: w.customer.id, driverName: CLAIM, items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 40, unit: 'kg' }],
    });
    expect(sj).toMatchObject({ amountState: 'tanpa_nilai', amount: null, message: { withApprovalButtons: true } });
    expect(sj.summary).toMatchObject({ efekStok: 'keluar', baris: [{ nama: w.item.name, qty: '40', satuan: 'kg', gudang: warehouse }] });
    expect(sj.message.message).toContain(`${w.item.name}, 40 kg, gudang ${warehouse}`);
    expectNoAgentText(sj);
    await approved(c, sj.id);
    expect((await bookOf(c.tx, w.item.id)).stock).toBe('60.000');
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.customer.id]);
  }), 120_000);
});

d('A date or an account that is not what the request looks like', () => {
  it('a date that new Date() reads as another day: the day of the document is told, without a value or buttons', withWorld(async (c) => {
    const p = await createPaymentFlowWorld(c.tx, Y);
    const code = `IT13A1A-${Date.now()}`;
    const warehouse = await c.tx.warehouse.create({ data: { code, name: code } });
    const item = await c.tx.inventoryItem.create({ data: { code, name: code, unit: 'Kg', isActive: true, accountId: p.accounts.vendorDeposit.id } });
    const goods = { inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, unit: 'Kg', quantity: 10 };
    const calls: [string, Args][] = [
      ['pay_record', { partyId: p.supplierA.id, paymentType: 'VendorDeposit', accountId: p.accounts.cash.id, amount: 50_000 }],
      ['gr_create', { partyId: p.supplierA.id, items: [{ ...goods, lockedUnitCost: 5_000 }] }],
      ['si_create', { partyId: p.customerA.id, items: [{ itemName: 'IT-13A1a', itemType: 'service', quantity: 1, rate: 7_000 }] }],
      ['do_create', { partyId: p.customerA.id, items: [goods] }],
    ];
    for (const [tool, args] of calls) {
      const odd = await ask(c, tool, { ...args, date: `${day('12-01')} Jan` });
      expect(odd, tool).toMatchObject({ amountState: 'tidak_diketahui', amount: null, message: { withApprovalButtons: false }, summary: { tanggal: day('01-12') } });
      expect(odd.summary.peringatan.map((x: { code: string }) => x.code), tool).toContain('tanggal_tidak_baku');
      expect(odd.summary.teksAgen, tool).toContainEqual({ kolom: 'date', isi: `${day('12-01')} Jan` });
      expect(`${odd.notes} ${odd.message.message}`, tool).not.toContain(day('12-01'));
      // The same instant written as a timestamp is an ordinary date.
      expect((await ask(c, tool, { ...args, date: `${day('12-01')}T09:30:00+07:00` })).summary, tool).toMatchObject({ tanggal: day('12-01') });
      if (tool === 'pay_record') {
        await approved(c, odd.id);
        expect(businessDay((await c.tx.payment.findFirstOrThrow({ where: { partyId: p.supplierA.id } })).date)).toBe(day('01-12'));
      }
    }
    const noSuchDay = await ask(c, 'pay_record', { ...calls[0][1], date: day('02-31') });
    expect(noSuchDay).toMatchObject({ amountState: 'tidak_diketahui', summary: { tanggal: day('03-03') } });
    expect(noSuchDay.notes).not.toContain(day('02-31'));
  }), 170_000);

  it('a sales invoice line on a revenue account the agent chose names that account, with a warning', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const revenue = (label: string) => c.tx.account.create({ data: { name: `IT-13A1a ${label}`, accountNumber: `IT-13A1a-${label}`, accountType: 'REVENUE', rootType: 'REVENUE' } });
    const [own, other] = [await revenue('jasa'), await revenue('lain')];
    const service = await c.tx.serviceItem.create({ data: { code: `IT13A1A-${Date.now()}`, name: 'IT-13A1a giling', accountId: own.id } });
    const line = { itemName: service.name, itemType: 'service', serviceItemId: service.id, quantity: 1, rate: 200_000 };
    const invoice = (items: Args[]) => ask(c, 'si_create', { date: day('02-07'), partyId: w.customerA.id, items });

    const usual = await invoice([{ ...line, accountId: own.id }, line, { ...line, serviceItemId: undefined, accountId: await systemAccounts.getAccountId('SERVICE_REVENUE') }]);
    expect(usual.summary.peringatan).toEqual([]);
    for (const i of [0, 1]) expect(usual.summary.baris[i]).toMatchObject({ akun: `${own.accountNumber} ${own.name}` });

    const moved = await invoice([{ ...line, accountId: other.id }]);
    expect(moved.summary).toMatchObject({ baris: [{ nama: service.name, akun: `${other.accountNumber} ${other.name}` }], peringatan: [{ code: 'akun_pendapatan_lain' }] });
    expect(moved.message.message).toContain(`Rp 200.000, akun ${other.accountNumber} ${other.name}`);
    expect(moved.message.message).toContain('akun pendapatan yang dipilih agen');
    await approved(c, moved.id);
    expectValue(moved, 200_000);
    const credited = await c.tx.accountingLedgerEntry.findMany({ where: { accountId: { in: [own.id, other.id] } } });
    expect(credited.map((e) => [e.accountId, e.credit.toFixed(2)])).toEqual([[other.id, '200000.00']]);
    await reports(c.tx, [w.customerA.id]);
  }), 120_000);
});

d('VAT an Invoice request leaves out', () => {
  it('is in the total the approver reads and in what posts; a request whose rate changed since is not posted', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    await setCompanyVat(c.tx, Y, { taxStatus: 'PKP' });
    const service = await c.tx.serviceItem.create({ data: { code: `IT13A1A-V${Date.now()}`, name: 'IT-13A1a giling', accountId: await systemAccounts.getAccountId('SERVICE_REVENUE'), vatStatus: 'TAXABLE' } });
    const invoice = () => ask(c, 'si_create', { date: day('02-07'), partyId: w.customerA.id, items: [{ itemName: service.name, itemType: 'service', serviceItemId: service.id, quantity: 1, rate: 1_000_000 }] });

    const asked = await invoice();
    expect(asked.summary.rincian).toEqual([{ kode: 'subtotal', jumlah: '1000000.00' }, { kode: 'ppn', jumlah: '110000.00' }]);
    await approved(c, asked.id);
    expectValue(asked, 1_110_000);
    expect((await c.tx.salesInvoice.findFirstOrThrow({ where: { partyId: w.customerA.id } })).grandTotal.toFixed(2)).toBe('1110000.00');

    const waiting = await invoice();
    await c.tx.serviceItem.update({ where: { id: service.id }, data: { vatStatus: 'EXEMPT' } });
    await refusedAsChanged(c, waiting.id);
  }), 120_000);
});

d('What the server cannot value, and master data', () => {
  it('an unknown value: no Telegram buttons, no amount taken from an argument; master data keeps them', withWorld(async (c) => {
    // A remainder is closed on a day up to today, so today is in the fixture year.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day('06-30')}T05:00:00Z`) });
    const w = await createPaymentFlowWorld(c.tx, Y);
    const invoice = await salesInvoice(c.tx, w, { day: day('02-01'), amount: 50_000 });
    await receive(c.tx, w, { day: day('02-02'), amount: 49_000 });
    const unknown = await ask(await asAdmin(c, 'standard'), 'si_close_remainder', { id: invoice!.id, reason: 'IT-13A1a dibulatkan', amount: 1_000 });
    expect(unknown).toMatchObject({ amountState: 'tidak_diketahui', amount: null, contentHash: null, message: { withApprovalButtons: false } });
    expect(unknown.message.message).toContain('Nilai permintaan ini tidak diketahui');
    await approved(c, unknown.id);

    const master = await ask(c, 'party_update', { id: w.customerA.id, name: CLAIM, phone: '0812', isWapu: false });
    expect(master).toMatchObject({ amountState: 'tanpa_nilai', amount: null, message: { withApprovalButtons: true } });
    expect(master.summary).toMatchObject({ kolom: [{ nama: 'phone', nilai: '0812' }, { nama: 'isWapu', nilai: 'tidak' }], teksAgen: [{ kolom: 'name', isi: CLAIM }] });
    expect(master.message.message).toContain(w.customerA.name);
    expectNoAgentText(master);
    await reports(c.tx, [w.customerA.id]);
  }), 120_000);
});

/** A draft of two rows on the world's cash account: 40.000 out and 15.000 in. */
async function cashDraft(c: World, w: PaymentFlowWorld) {
  const row = (amount: number, direction: 'masuk' | 'keluar') => ({
    description: `${CLAIM} ${amount}`, amount, direction, txnType: direction === 'masuk' ? 'pemasukan' : 'pengeluaran', accountId: w.accounts.expense.id,
  });
  const { draft } = await createCashBookDraft(c.tx, { source: 'manual', entryDate: day('03-01'), cashAccountId: w.accounts.cash.id, rows: [row(40_000, 'keluar'), row(15_000, 'masuk')] }, { userId: c.person.userId, via: 'ui' });
  const rows = await c.tx.cashBookDraftRow.findMany({ where: { draftId: draft.id }, orderBy: { idx: 'asc' } });
  const journals = async () => (await c.tx.cashBookDraftRow.findMany({ where: { draftId: draft.id, journalEntryId: { not: null } } })).map((r) => r.journalEntryId!);
  const edit = async (as: World, amount: number) => {
    const { body, text } = await mcp.call(as.token, 'kas_draft_ubah_baris', { id: draft.id, rows: [{ id: rows[0].id, amount }] });
    expect(body, text).toMatchObject({ ok: true, status: 200 });
  };
  return { id: draft.id, number: draft.draftNumber, journals, edit };
}

d('Content that changes after the request was made', () => {
  it('a goods receipt without a price: not at another PO price or average than the approver read', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const po = await orderPurchase(c.tx, w, { day: day('02-01'), lines: [{ qty: 1_000, rate: 5_000 }] });
    const line = { inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, unit: 'Kg', quantity: 1_000 };
    const receive = (over: Args = {}, item: Args = {}) => ask(c, 'gr_create', { date: day('02-02'), partyId: w.supplierA.id, items: [{ ...line, ...item }], ...over });
    const posted = () => c.tx.goodsReceipt.count({ where: { items: { some: { inventoryItemId: w.item.id } } } });
    const first = await receive({ purchaseOrderId: po.id });
    expectValue(first, 5_000_000);
    const { body, text } = await mcp.call(c.token, 'po_update', { id: po.id, partyId: w.supplierA.id, date: day('02-01'), items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 1_000, unit: 'Kg', estimatedRate: 50_000 }] });
    expect(body, text).toMatchObject({ ok: true, status: 200 });
    await refusedAsChanged(c, first.id);
    expect(await posted()).toBe(0);
    const again = await receive({ purchaseOrderId: po.id });
    await approved(c, again.id);
    expectValue(again, 50_000_000);

    // At the average: another receipt moved it. A price in the request itself stays what it is.
    const [atAverage, priced, other] = [await receive(), await receive({}, { lockedUnitCost: 40_000 }), await receive({}, { lockedUnitCost: 60_000 })];
    expectValue(atAverage, 50_000_000);
    expect([atAverage, priced].map((r) => !!r.contentHash)).toEqual([true, false]);
    await approved(c, other.id);
    await refusedAsChanged(c, atAverage.id);
    await approved(c, priced.id);
    expect(await posted()).toBe(3);

    // An average that moves by less than a cent still moves the value of a large receipt.
    const large = await receive({}, { quantity: 100_000 });
    const tiny = await receive({}, { quantity: 1, lockedUnitCost: 50_010 });
    await approved(c, tiny.id);
    await refusedAsChanged(c, large.id);
    expect(await posted()).toBe(4);
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('a goods receipt that had no price when it was asked does not post at a price that came later', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const line = { inventoryItemId: w.item.id, itemName: w.item.name, quantity: 1_000, unit: 'Kg' };
    const twice = [{ qty: 1_000, rate: 0 }, { qty: 1_000, rate: 0 }];
    // One PO line without a price, and two that both fit, so the line of the request belongs to neither.
    for (const lines of [twice.slice(0, 1), twice]) {
      const po = await orderPurchase(c.tx, w, { day: day('02-01'), lines });
      const asked = await ask(c, 'gr_create', { date: day('02-02'), partyId: w.supplierA.id, purchaseOrderId: po.id, items: [{ ...line, warehouseId: w.warehouse.id }] });
      expect(asked).toMatchObject({ amountState: 'tidak_diketahui', contentHash: expect.any(String), message: { withApprovalButtons: false } });
      const { body, text } = await mcp.call(c.token, 'po_update', { id: po.id, partyId: w.supplierA.id, date: day('02-01'), items: [{ ...line, estimatedRate: 500_000 }] });
      expect(body, text).toMatchObject({ ok: true, status: 200 });
      await refusedAsChanged(c, asked.id);
    }
    expect(await c.tx.goodsReceipt.count({ where: { partyId: w.supplierA.id } })).toBe(0);
  }), 120_000);

  it('a goods receipt at the average still posts after deliveries that only rounded that average', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const customer = await c.tx.party.create({ data: { name: 'IT-13A1a Customer', partyType: 'Customer', isActive: true } });
    const line = { inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, unit: 'Kg' };
    const receive = (item: Args) => ask(c, 'gr_create', { date: day('02-02'), partyId: w.supplierA.id, items: [{ ...line, ...item }] });
    const deliver = async (quantity: number) => approved(c, (await ask(c, 'do_create', { date: day('02-03'), partyId: customer.id, items: [{ ...line, quantity }] })).id);
    const average = async () => new Decimal((await c.tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } })).averageCost.toString());
    const posted = async () => new Decimal((await c.tx.stockMovement.findFirstOrThrow({ where: { itemId: w.item.id, quantity: 10_000 }, orderBy: { createdAt: 'desc' } })).valueDelta.toString());
    await approved(c, (await receive({ quantity: 900, lockedUnitCost: 5_000.111111 })).id);

    // The second one leaves 1 kg: half a cent of its value is half a cent on every kg of the receipt.
    for (const [quantity, atLeast] of [[100, 0], [10_799, 1]]) {
      const asked = await receive({ quantity: 10_000 });
      const before = await average();
      await deliver(quantity);
      expect((await average()).eq(before)).toBe(false);
      await approved(c, asked.id);
      const off = (await posted()).minus(asked.amount!.toString()).abs().toNumber();
      expect(off).toBeGreaterThan(atLeast);
      expect(off).toBeLessThanOrEqual(500);
    }
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('a cash book draft: nothing is posted, and asking again posts what was read', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const draft = await cashDraft(c, w);
    const first = await ask(c, 'kas_draft_posting', { id: draft.id });
    expect(first.summary).toMatchObject({ rincian: [{ kode: 'kas_masuk', jumlah: '15000.00' }, { kode: 'kas_keluar', jumlah: '40000.00' }], baris: [{ arah: 'keluar', jumlah: '40000.00' }, { arah: 'masuk' }] });
    expect(first.message.message).toContain(draft.number);
    expectValue(first, 55_000);
    await draft.edit(c, 41_000.25);
    await refusedAsChanged(c, first.id);
    expect(await draft.journals()).toEqual([]);

    const second = await ask(c, 'kas_draft_posting', { id: draft.id });
    await approved(c, second.id);
    expectValue(second, await debitOf(c.tx, await draft.journals()));
    await refusedAsChanged(c, first.id);
    expect(await draft.journals()).toHaveLength(2);
    await reports(c.tx);
  }), 120_000);

  it('a request from before the fingerprint, and one refused for another reason, can still be approved', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const old = await cashDraft(c, w);
    const request = await ask(c, 'kas_draft_posting', { id: old.id });
    const { summary: _summary, ...payload } = request.payload as Record<string, unknown>;
    await c.tx.approvalRequest.update({ where: { id: request.id }, data: { amountState: null, contentHash: null, payload: payload as never } });
    await old.edit(c, 42_000);
    await approved(c, request.id);
    expect((await debitOf(c.tx, await old.journals())).toNumber()).toBe(57_000);

    // Refused as a possible duplicate of a payment, which posting writes on the row. That, and confirming it, is no new content.
    const draft = await cashDraft(c, w);
    const again = await ask(c, 'kas_draft_posting', { id: draft.id });
    await salesInvoice(c.tx, w, { day: day('02-01'), amount: 15_000 });
    await receive(c.tx, w, { day: day('03-01'), amount: 15_000 });
    for (let i = 0; i < 2; i += 1) expect(await approve(c, again.id)).toMatchObject({ status: 400, body: { code: 'CASH_BOOK_LEDGER_DUPLICATE' } });
    await c.tx.cashBookDraftRow.updateMany({ where: { draftId: draft.id, duplicateRef: { not: null } }, data: { duplicateAckBy: w.userId, duplicateAckAt: new Date() } });
    await approved(c, again.id);
    await reports(c.tx, [w.customerA.id]);
  }), 120_000);

  it('a run whose answer got lost is answered from that run, although it changed the draft', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const draft = await cashDraft(c, w);
    const { id } = await ask(c, 'kas_draft_posting', { id: draft.id });
    mcp.fault = { kind: 'lost', path: '/cash-book-drafts' };
    expect((await approve(c, id)).body).toMatchObject({ code: 'AIRA_NEEDS_CHECK' });
    expect((await mcp.api(c.approver, 'POST', `/approvals/requests/${id}/resolve-check`, { outcome: 'belum_tercatat' })).status).toBe(200);
    await approved(c, id);
    expect(await draft.journals()).toHaveLength(2);
    await reports(c.tx);
  }), 120_000);

  it('an Admin on level Langsung changes a draft and posts it at once: no request, no check', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const direct = await asAdmin(c, 'direct');
    const draft = await cashDraft(c, w);
    await draft.edit(direct, 43_000);
    const { body } = await mcp.call(direct.token, 'kas_draft_posting', { id: draft.id });
    expect(body).toMatchObject({ ok: true, status: 200, data: { status: 'Posted', totalAmount: 58_000 } });
    expect(await c.tx.approvalRequest.count({ where: { requestedBy: direct.person.userId } })).toBe(0);
    expect(telegram.personal).toEqual([]);
    await reports(c.tx);
  }), 120_000);

  it('a production draft of an Admin on level Standar', withWorld(async (c) => {
    const w = await createProductionWorld(c.tx, Y);
    await seedWorldStock(c.tx, w, 'gkp', 2_000, 5_000);
    const admin = await asAdmin(c, 'standard');
    const body = (output: number) => ({
      date: worldDate(w), warehouseId: w.warehouseA.id, inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: output }], costs: [w.standards.konversi],
    });
    const { id } = (await mcp.call(admin.token, 'prod_draft_create', body(650))).body.data.draft;
    const first = await ask(admin, 'prod_draft_post', { id });
    expect(first).toMatchObject({ amountState: 'rupiah', contentHash: expect.any(String), message: { withApprovalButtons: true } });
    expect((await mcp.call(admin.token, 'prod_draft_update', { id, ...body(700) })).body).toMatchObject({ ok: true, status: 200 });
    await refusedAsChanged(admin, first.id);
    expect(await c.tx.productionRunDraft.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Draft', postedRunId: null });
    await approved(admin, (await ask(admin, 'prod_draft_post', { id })).id);
    expect((await bookOf(c.tx, w.items.beras.id)).stock).toBe('700.000');
    await assertLedgerInvariant(c.tx, [w.items.gkp.id, w.items.beras.id]);
  }), 120_000);

  it('paying a payment request: its value and account, and not after its accounts changed', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const type = await c.tx.paymentRequestType.create({ data: { code: `IT13A1A-${Date.now()}`, name: 'IT-13A1a lain', kind: 'OTHER' } });
    const requester = await createCapUser(c.tx, []);
    const pr = await createPaymentRequestInTx(c.tx, { id: requester.userId, role: requester.role, isSuperAdmin: false, isFinance: false }, {
      typeId: type.id, payeeKind: 'VENDOR', partyId: w.supplierA.id, payeeName: CLAIM, purpose: CLAIM, bankName: CLAIM, bankAccountNo: '123 456 7890',
      lines: [{ description: CLAIM, amount: 70_000.5, expenseAccountId: w.accounts.expense.id }, { description: 'IT-13A1a', amount: 4_999.5, expenseAccountId: w.accounts.expense.id }],
    });
    await c.tx.paymentRequest.update({ where: { id: pr.id }, data: { status: 'APPROVED' } });
    const pay = { id: pr.id, cashAccountId: w.accounts.cash.id, paymentDate: day('03-05') };
    const first = await ask(c, 'payreq_pay', pay);
    expect(first.summary).toMatchObject({ pihak: w.supplierA.name, rekeningTujuan: '123 456 7890', rujukan: [{ nomor: pr.number }], akun: [{ arah: 'keluar' }], penerima: expect.stringContaining(CLAIM) });
    const toGroup = (telegram.group as Sent[]).map((m) => m.message).join('\n');
    expect(toGroup).toContain(pr.number);
    for (const secret of [w.supplierA.name, '123 456 7890', '75.000', 'Nilai', CLAIM]) expect(toGroup).not.toContain(secret);
    const lines = await c.tx.paymentRequestLine.findMany({ where: { paymentRequestId: pr.id } });
    const moved = await mcp.api(c.person, 'PUT', `/payment-requests/${pr.id}/accounts`, { lineAccounts: lines.map((l) => ({ id: l.id, expenseAccountId: w.accounts.rounding.id })) });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await refusedAsChanged(c, first.id);
    expect((await c.tx.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).journalEntryId).toBeNull();

    const second = await ask(c, 'payreq_pay', pay);
    await approved(c, second.id);
    expectValue(second, await debitOf(c.tx, [(await c.tx.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } })).journalEntryId!]));
    await reports(c.tx, [w.supplierA.id]);
  }), 120_000);

  it('paying a payment request says that the payee is typed there, and when it is not the Supplier', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    await c.tx.party.update({ where: { id: w.supplierA.id }, data: { name: 'PT IT-13A1a Sumber Padi' } });
    const type = await c.tx.paymentRequestType.create({ data: { code: `IT13A1A-${Date.now()}`, name: 'IT-13A1a penerima', kind: 'OTHER' } });
    const requester = await createCapUser(c.tx, []);
    const pay = async (payee: { payeeName: string; bankAccountNo: string; bankAccountHolder: string }) => {
      const pr = await createPaymentRequestInTx(c.tx, { id: requester.userId, role: requester.role, isSuperAdmin: false, isFinance: false }, {
        typeId: type.id, payeeKind: 'VENDOR', partyId: w.supplierA.id, purpose: 'IT-13A1a', ...payee, lines: [{ description: 'IT-13A1a', amount: 50_000, expenseAccountId: w.accounts.expense.id }],
      });
      await c.tx.paymentRequest.update({ where: { id: pr.id }, data: { status: 'APPROVED' } });
      const asked = await ask(c, 'payreq_pay', { id: pr.id, cashAccountId: w.accounts.cash.id, paymentDate: day('03-05') });
      expect(asked.message.message).toContain('Nama penerima dan rekening ditulis di pengajuan');
      return { asked, codes: asked.summary.peringatan.map((p: { code: string }) => p.code) };
    };
    const usual = await pay({ payeeName: 'P.T. IT-13A1a Sumber Padi', bankAccountNo: '1234567890', bankAccountHolder: 'IT 13A1A SUMBER PADI PT' });
    expect(usual.codes).toEqual([]);
    const other = await pay({ payeeName: 'PT IT-13A1a Sumber Padi', bankAccountNo: '1234567890 BCA', bankAccountHolder: 'JOKO S' });
    expect(other.codes).toEqual(['rekening_tidak_tampil', 'penerima_beda']);
    expect(other.asked.summary).not.toHaveProperty('rekeningTujuan');
    expect(other.asked.summary.penerima).toContain('1234567890 BCA · JOKO S');
    expect(other.asked.summary.rekeningKetikan).toBe('1234567890 BCA');
    expect(other.asked.message.message).toContain('berbeda dari nama Supplier');
    for (const typed of ['JOKO', 'BCA', '1234567890']) expect(other.asked.message.message).not.toContain(typed);
    expect((await pay({ payeeName: 'JOKO S', bankAccountNo: '1234567890', bankAccountHolder: '' })).codes).toEqual(['penerima_beda']);
    // A long payee name does not push the account out of what the approver reads (13.A2).
    const padded = await pay({ payeeName: `PT IT-13A1a Sumber Padi ${'.'.repeat(170)}`, bankAccountNo: '8820-1234567 a/n Budi', bankAccountHolder: 'PT IT-13A1a Sumber Padi' });
    expect(padded.codes).toEqual(['rekening_tidak_tampil']);
    expect(padded.asked.summary.rekeningKetikan).toBe('8820-1234567 a/n Budi');
    expect(padded.asked.summary.penerima).toMatch(/… · 8820-1234567 a\/n Budi · PT IT-13A1a Sumber Padi · IT-13A1a$/);
    expect(padded.asked.message.message).not.toContain('8820');
  }), 120_000);

  it('paying what may be a bill that is already an open purchase invoice says so and names it', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const type = await c.tx.paymentRequestType.create({ data: { code: `IT13A1A-${Date.now()}`, name: 'IT-13A1a tagihan', kind: 'VENDOR_PAYMENT' } });
    const requester = await createCapUser(c.tx, []);
    const bill = await purchaseInvoice(c.tx, w, { day: day('03-01'), amount: 75_000 });
    const pr = await createPaymentRequestInTx(c.tx, { id: requester.userId, role: requester.role, isSuperAdmin: false, isFinance: false }, {
      typeId: type.id, payeeKind: 'VENDOR', partyId: w.supplierA.id, payeeName: w.supplierA.name, purpose: 'IT-13A1a', vendorInvoiceNo: 'IT-13A1a',
      lines: [{ description: 'IT-13A1a', amount: 75_000, expenseAccountId: w.accounts.expense.id, expenseDate: day('03-02') }],
    });
    await c.tx.paymentRequest.update({ where: { id: pr.id }, data: { status: 'APPROVED' } });
    const args = { id: pr.id, cashAccountId: w.accounts.cash.id, paymentDate: day('03-05') };
    const bare = await ask(c, 'payreq_pay', args);
    expect(bare.summary.peringatan.map((p: { code: string }) => p.code)).toEqual(['kemungkinan_tagihan_ganda', 'tidak_lolos']);
    expect(await approve(c, bare.id)).toMatchObject({ status: 400, body: { code: 'VENDOR_BILL_DUPLICATE' } });

    const waved = await ask(c, 'payreq_pay', { ...args, duplicateReason: CLAIM, duplicateInvoices: [bill.invoiceNumber, 'PI-BELUM-ADA'] });
    expect(waved.summary).toMatchObject({
      rujukan: [{ nomor: pr.number }, { jenis: 'Invoice yang mungkin sama', nomor: bill.invoiceNumber, jumlah: '75000.00' }],
      peringatan: [{ code: 'kemungkinan_tagihan_ganda' }],
      teksAgen: [{ kolom: 'duplicateReason', isi: CLAIM }, { kolom: 'duplicateInvoices', isi: expect.stringContaining('PI-BELUM-ADA') }],
    });
    expect(waved.message.message).toContain(bill.invoiceNumber);
    expect(waved.message.message).toContain('Kemungkinan tagihan ganda');
    await approved(c, waved.id);
    expectValue(waved, 75_000);
    await reports(c.tx, [w.supplierA.id]);
  }), 120_000);
});
