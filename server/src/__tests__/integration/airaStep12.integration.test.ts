/**
 * AIRA and the rules of step 12 (lane L14, fixture year 2705), over HTTP to /mcp and through the real /api
 * chain. What waits tells the value that is posted; on level Langsung a user with the rights posts a sales
 * note, a count, a run, a purchase and a payment at once; an HPP below the calculated one waits for the approver.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Decimal from 'decimal.js';
import type { ApprovalRequest, PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { CAPABILITY_KEYS, MODULE_KEYS } from '../../constants/modules';
import { prisma } from '../../lib/prisma';
import { prepareDeliveryRestApproval } from '../../services/deliveryRestRequest';
import { mappedAccount } from '../../services/systemAccounts';
import { recalcPartyOutstanding } from '../../utils/accountBalance';
import { mapOwn, setToday } from '../helpers/accrualWorld';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, salesInvoice } from '../helpers/paymentFlowFixture';
import { createProductionWorld, HPP_REASON, seedWorldStock, worldDate, type ProductionWorld } from '../helpers/productionFixture';
import { setCompanyVat } from '../helpers/purchaseVatFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { overpaidPayment } from '../helpers/repairFixture';
import { bookOf, createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2705;
const day = (md: string) => `${Y}-${md}`;
const TIMEOUT = 170_000;
const REASON = 'Dari pengguna: selisih timbangan';
const mcp = new McpHarness();
beforeAll(async () => { if (process.env.DATABASE_URL) await mcp.start(); });
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { if (process.env.DATABASE_URL) await mcp.stop(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; token: McpToken; approver: Person }

/** The agent of a super admin on `level`, and another super admin who decides. */
const withAdmin = (level: 'standard' | 'direct', fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  setToday(day('12-05'));
  await setCompanyVat(tx, Y, { taxStatus: 'PKP' });
  await fn({ tx, token: await mcpToken(await airaAdmin(tx, level)), approver: await airaAdmin(tx, 'read') });
});

type Asked = ApprovalRequest & { summary: any };
async function ask(c: World, tool: string, args: Args): Promise<Asked> {
  const { body, text } = await mcp.call(c.token, tool, args);
  expect(body, `${tool} ${text}`).toMatchObject({ ok: true, status: 'pending_approval' });
  const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: body.approvalId } });
  return { ...request, summary: (request.payload as any).summary };
}

/** Approves it: its value is the debit total of the journals this makes, or of the ones it cancels. */
async function posts(c: World, r: Asked, what: 'made' | 'cancelled' = 'made'): Promise<void> {
  const journals = async () => (await c.tx.journalEntry.findMany({ where: { status: what === 'made' ? 'Submitted' : 'Cancelled' }, select: { id: true } })).map((j) => j.id);
  const before = new Set(await journals());
  const { status, body } = await mcp.api(c.approver, 'POST', `/approvals/requests/${r.id}/approve`, {});
  expect(body, `${r.documentType} HTTP ${status}`).toMatchObject({ ok: true, status: 'Approved' });
  const moved = (await journals()).filter((id) => !before.has(id));
  expect(moved.length, r.documentType).toBeGreaterThan(0);
  const lines = await c.tx.journalItem.findMany({ where: { journalEntryId: { in: moved } } });
  const value = lines.reduce((s, l) => s.plus(l.debit.toString()), new Decimal(0)).toFixed(2);
  expect([r.amountState, r.amount?.toFixed(2), r.summary.total], r.documentType).toEqual(['rupiah', value, value]);
}

/** 1.000 kg at 6.000 in warehouse A, goods subject to PPN. */
async function salesWorld(tx: Tx): Promise<SalesFlowWorld> {
  const w = await createSalesFlowWorld(tx, Y, { nextYear: true });
  await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
  await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 1_000, avg: 6_000, day: day('11-02') });
  return w;
}
const noteOf = (w: SalesFlowWorld, quantity: number, over: Args = {}, line: Args = {}): Args => ({
  date: day('11-05'), partyId: w.customer.id, ...over, items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity, unit: 'kg', ...line }],
});
function ran({ body, text }: McpAnswer): any {
  expect(body, text).toMatchObject({ ok: true });
  expect(body.status, text).toBeLessThan(202);
  return body.data;
}

d('what an approver reads about the documents of step 12', () => {
  it('goods given away: what their delivery books as an expense; a sale tells its price and no value', withAdmin('standard', async (c) => {
    const w = await salesWorld(c.tx);
    // PKP and a taxable item: the journal also books the output VAT on the cost, 11% of 60.000.
    const sample = await ask(c, 'do_create', noteOf(w, 10, { noteType: 'SAMPLE' }));
    expect(sample.summary).toMatchObject({
      total: '66600.00', rincian: [{ kode: 'subtotal', jumlah: '60000.00' }, { kode: 'ppn', jumlah: '6600.00' }], efekStok: 'keluar', peringatan: [{ code: 'nilai_perkiraan' }],
    });
    await posts(c, sample);
    await setCompanyVat(c.tx, Y, { taxStatus: 'NON_PKP' });
    const donation = await ask(c, 'do_create', noteOf(w, 5, { noteType: 'DONATION' }));
    expect(donation.summary.total).toBe('30000.00');
    expect(donation.summary.rincian).toBeUndefined();
    await posts(c, donation);
    const sale = await ask(c, 'do_create', noteOf(w, 10, {}, { price: 9_000, priceDiscount: 5 }));
    expect(sale).toMatchObject({ amountState: 'tanpa_nilai', amount: null, summary: { baris: [{ harga: '9000.00' }] } });
    expect(sale.summary.baris[0].teks).toContain('diskon 5%');
    await assertLedgerInvariant(c.tx, [w.item.id]);
  }), TIMEOUT);

  it('a note cancelled, and goods back before billing, are worth what the delivery booked', withAdmin('standard', async (c) => {
    const w = await salesWorld(c.tx);
    const person = await mcpToken(await airaAdmin(c.tx, 'direct'));
    const [kept, dropped] = [ran(await mcp.call(person, 'do_create', noteOf(w, 100))), ran(await mcp.call(person, 'do_create', noteOf(w, 50)))];
    const back = await ask(c, 'sret_create', {
      date: day('11-06'), deliveryOrderId: kept.id, reason: REASON, items: [{ deliveryOrderItemId: kept.items[0].id, quantity: 20, restock: true }],
    });
    expect(back.summary).toMatchObject({ efekStok: 'masuk', rujukan: [{ jenis: 'Surat Jalan', nomor: kept.doNumber }] });
    await posts(c, back);
    // Damaged and not taken back: nothing comes off the cost, so nothing is posted and the request has no value.
    const kept2 = ran(await mcp.call(person, 'do_create', noteOf(w, 100)));
    const left = await ask(c, 'sret_create', {
      date: day('11-06'), deliveryOrderId: kept2.id, reason: REASON, items: [{ deliveryOrderItemId: kept2.items[0].id, quantity: 20, restock: false }],
    });
    expect(left).toMatchObject({ amountState: 'tanpa_nilai', amount: null });
    expect(left.summary.total).toBeUndefined();
    expect(left.summary.baris[0].jumlah).toBe('0.00');
    const journals = await c.tx.journalEntry.count();
    const { body } = await mcp.api(c.approver, 'POST', `/approvals/requests/${left.id}/approve`, {});
    expect(body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await c.tx.journalEntry.count()).toBe(journals);
    await posts(c, await ask(c, 'do_cancel', { id: dropped.id, reason: REASON }), 'cancelled');
    expect((await bookOf(c.tx, w.item.id)).stock).toBe('820.000');
    await assertLedgerInvariant(c.tx, [w.item.id]);
  }), TIMEOUT);

  it('D2: a rest to close tells its value plus VAT, as the Approvals screen does; only the VAT is posted; reopening takes that back', withAdmin('standard', async (c) => {
    const w = await salesWorld(c.tx);
    const note = ran(await mcp.call(await mcpToken(await airaAdmin(c.tx, 'direct')), 'do_create', noteOf(w, 100, {}, { price: 10_000 })));
    const close = await ask(c, 'do_close_remainder', { id: note.id, kind: 'NOT_CHARGED', reason: REASON, date: day('11-20') });
    expect(close.summary).toMatchObject({
      tanggal: day('11-20'), total: '1110000.00', rincian: [{ kode: 'subtotal', jumlah: '1000000.00' }, { kode: 'ppn', jumlah: '110000.00' }],
      rujukan: [{ jenis: 'Surat Jalan', nomor: note.doNumber, jumlah: '1110000.00' }], baris: [{ qty: '100', satuan: 'kg' }],
    });
    expect([close.amountState, close.amount?.toFixed(2)]).toEqual(['rupiah', '1110000.00']);
    const screen = await prepareDeliveryRestApproval(prisma, note.id, { action: 'close', kind: 'NOT_CHARGED', reason: REASON, date: day('11-20') });
    expect(screen.amount).toBe(1_110_000);
    expect(close.notes).not.toContain(REASON);
    expect(close.summary.teksAgen).toContainEqual({ kolom: 'reason', isi: REASON });
    const journals = await c.tx.journalEntry.findMany({ select: { id: true } });
    const { body: approved } = await mcp.api(c.approver, 'POST', `/approvals/requests/${close.id}/approve`, {});
    expect(approved).toMatchObject({ ok: true, status: 'Approved' });
    const posted = await c.tx.journalItem.findMany({ where: { journalEntry: { status: 'Submitted' }, journalEntryId: { notIn: journals.map((j) => j.id) } } });
    expect(posted.reduce((s, l) => s.plus(l.debit.toString()), new Decimal(0)).toFixed(2)).toBe('110000.00');
    const { closures } = ran(await mcp.call(c.token, 'do_get', { id: note.id })).rest;
    const reopen = await ask(c, 'do_reopen_remainder', { id: note.id, closureId: closures[0].id, reason: REASON });
    expect(reopen).toMatchObject({ amountState: 'rupiah', summary: { total: '110000.00', rujukan: [{ nomor: note.doNumber }] } });
    expect(reopen.amount?.toFixed(2)).toBe('110000.00');
    // Short: less was received, so no VAT is due and nothing is posted; what is given up is still the value plus VAT.
    const other = ran(await mcp.call(await mcpToken(await airaAdmin(c.tx, 'direct')), 'do_create', noteOf(w, 50, {}, { price: 10_000 })));
    const short = await ask(c, 'do_close_remainder', { id: other.id, kind: 'SHORT', reason: REASON, date: day('11-20') });
    expect(short).toMatchObject({ amountState: 'rupiah', summary: { total: '555000.00', rincian: [{ kode: 'subtotal', jumlah: '500000.00' }, { kode: 'ppn', jumlah: '55000.00' }] } });
  }), TIMEOUT);

  it('an overpayment: refunded, moved to an Invoice that is partly paid, and the decision taken back', withAdmin('standard', async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const paidBill = (await salesInvoice(c.tx, w, { day: day('11-01'), amount: 800_000 }))!;
    const nextBill = (await salesInvoice(c.tx, w, { day: day('11-02'), amount: 500_000 }))!;
    const { paymentId } = await overpaidPayment(c.tx, { fyId: w.fyId, userId: w.userId }, {
      type: 'Receive', partyId: w.customerA.id, accountId: w.accounts.cash.id, controlAccountId: (await mappedAccount(c.tx, 'AR')).id, day: day('11-03'), amount: 1_000_000, allocated: { invoiceId: paidBill.id, amount: 800_000 },
    });
    await c.tx.salesInvoice.update({ where: { id: paidBill.id }, data: { outstanding: 0, status: 'Paid' } });
    await c.tx.salesInvoice.update({ where: { id: nextBill.id }, data: { status: 'PartiallyPaid' } });
    await recalcPartyOutstanding(c.tx, w.customerA.id);
    const { paymentNumber } = await c.tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    const bank = { bankMutationDate: day('12-01'), bankReference: 'MUTASI-1' };

    const move = await ask(c, 'pay_rest_decide', { id: paymentId, decision: 'move', amount: 50_000, targetInvoiceId: nextBill.id, ...bank });
    expect(move.summary).toMatchObject({
      total: '50000.00', pihak: w.customerA.name, rujukan: [{ jenis: 'Pembayaran', nomor: paymentNumber, jumlah: '1000000.00' }, { jenis: 'Invoice tujuan', nomor: nextBill.invoiceNumber, jumlah: '500000.00' }],
    });
    const refund = await ask(c, 'pay_rest_decide', { id: paymentId, decision: 'refund', amount: 150_000, accountId: w.accounts.cash.id, ...bank });
    expect(refund.summary).toMatchObject({ akun: [{ arah: 'keluar' }], rujukan: [{ nomor: paymentNumber }] });
    await posts(c, refund);
    const decision = await c.tx.paymentRestDecision.findFirstOrThrow({ where: { paymentId } });
    await posts(c, await ask(c, 'pay_rest_decision_cancel', { id: decision.id, reason: REASON }), 'cancelled');
  }), TIMEOUT);
});

const production = (w: ProductionWorld, over: Args = {}): Args => ({
  date: worldDate(w), warehouseId: w.warehouseA.id, inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 1_000 }],
  costs: [w.standards.konversi], ...over,
});
async function run(token: McpToken, w: ProductionWorld, over: Args = {}): Promise<McpAnswer> {
  const { draft } = ran(await mcp.call(token, 'prod_draft_create', production(w, over)));
  return mcp.call(token, 'prod_draft_post', { id: draft.id });
}

d('level Langsung posts at once for a user with the rights', () => {
  it('a sales note, a count, a purchase and a payment, without any request', withAdmin('direct', async (c) => {
    const w = await salesWorld(c.tx);
    for (const [role, type] of [['AR', 'ASSET'], ['TAX_INPUT', 'ASSET']] as const) await mapOwn(c.tx, role, type);
    const requests = await c.tx.approvalRequest.count();
    const note = ran(await mcp.call(c.token, 'do_create', noteOf(w, 100, {}, { price: 10_000 })));
    expect(note).toMatchObject({ noteType: 'SALES', status: 'Submitted' });

    const count = { date: day('11-10'), warehouseId: w.warehouseA.id };
    const line = { itemId: w.item.id, actualStock: 880, expectedSystemStock: 900 };
    // The reason is asked of the user: AIRA gets the refusal, not a filled in one.
    expect((await mcp.call(c.token, 'opn_create', { ...count, items: [line] })).isError).toBe(true);
    ran(await mcp.call(c.token, 'opn_create', { ...count, items: [{ ...line, reason: REASON }] }));
    expect((await bookOf(c.tx, w.item.id)).stock).toBe('880.000');

    const receipt = ran(await mcp.call(c.token, 'gr_create', {
      date: day('11-11'), partyId: w.supplier.id, items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 100, unit: 'kg', lockedUnitCost: 6_000 }],
    }));
    const [{ id: goodsReceiptItemId }] = await c.tx.goodsReceiptItem.findMany({ where: { goodsReceiptId: receipt.id } });
    const bill = (vatTreatment?: string) => mcp.call(c.token, 'pi_create', {
      date: day('11-12'), partyId: w.supplier.id, items: [{ itemName: w.item.name, goodsReceiptItemId, quantity: 100, rate: 6_000, taxPct: 11, timbanganDiterima: 100, billingMode: 'final', ...(vatTreatment ? { vatTreatment } : {}) }],
    });
    const unasked = await bill();
    expect([unasked.isError, unasked.text]).toEqual([true, expect.stringContaining('Pilih perlakuan PPN')]);
    const invoice = ran(await bill('CREDITABLE'));
    expect(new Decimal(invoice.grandTotal).toFixed(2)).toBe('666000.00');

    const cash = await c.tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'CASH' } });
    ran(await mcp.call(c.token, 'pay_record', {
      date: day('11-13'), partyId: w.supplier.id, paymentType: 'Pay', accountId: cash.accountId, amount: 666_000, allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: invoice.id, amount: 666_000 }],
    }));
    expect(await c.tx.approvalRequest.count()).toBe(requests);
    await assertLedgerInvariant(c.tx, [w.item.id]);
  }), TIMEOUT);

  it('a run posts at once; its HPP typed below the calculated one waits, unless the user is the approver', () => inRollback(state, async (tx) => {
    const w = await createProductionWorld(tx, Y);
    await seedWorldStock(tx, w, 'gkp', 10_000, 900);
    const holder = await createCapUser(tx, CAPABILITY_KEYS, { perms: Object.fromEntries(MODULE_KEYS.map((m) => [m, 'edit' as const])) });
    await tx.user.update({ where: { id: holder.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
    const [token, approver] = [await mcpToken(holder), await mcpToken(await airaAdmin(tx, 'direct'))];
    const lowered = { hppOverride: 1_100, hppOverrideReason: HPP_REASON };

    ran(await run(token, w));
    const waits = await run(token, w, lowered);
    expect(waits.body, waits.text).toMatchObject({ ok: true, status: 202, diteruskan_ke_persetujuan: true });
    expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id: waits.body.approvalId } })).toMatchObject({ documentType: 'ProductionRun', status: 'Pending', payload: { _hpp: { variance: '100000.00' } } });
    expect(await tx.productionRun.count({ where: { date: new Date(worldDate(w)) } })).toBe(1);
    ran(await run(approver, w, lowered));
    await assertLedgerInvariant(tx, Object.values(w.items).map((i) => i.id), { warehouses: true });
  }), TIMEOUT);

  it('for a user without approval.bypass goods given away and a closed rest wait in the queue of the document', () => inRollback(state, async (tx) => {
    setToday(day('12-05'));
    const w = await salesWorld(tx);
    const token = await mcpToken(await airaAccountant(tx, 'direct'));
    const sale = ran(await mcp.call(token, 'do_create', noteOf(w, 10, {}, { price: 10_000 })));
    for (const [tool, args, documentType] of [
      ['do_create', noteOf(w, 5, { noteType: 'DONATION' }), 'DeliveryOrder'],
      ['do_close_remainder', { id: sale.id, kind: 'SHORT', reason: REASON }, 'DeliveryOrderCloseRemainder'],
    ] as const) {
      const { body, text } = await mcp.call(token, tool, args);
      expect(body, text).toMatchObject({ ok: true, status: 202, approvalId: expect.any(String) });
      expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id: body.approvalId } })).toMatchObject({ documentType, status: 'Pending' });
    }
    expect((await bookOf(tx, w.item.id)).stock).toBe('990.000');
  }), TIMEOUT);
});
