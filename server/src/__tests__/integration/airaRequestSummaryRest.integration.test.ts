/**
 * The request summaries of 13.A1b (plan step 13 §2.3, fixture year 2621), over HTTP to /mcp and through the
 * real /api chain: deposits, stock, returns, production, assets, guarantees, cancels, bank reconciliation and
 * recurring journals. The value an approver reads is the value that is posted or taken back, and a request
 * whose content changed while it waited is not carried out.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Decimal from 'decimal.js';
import type { ApprovalRequest, PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

interface Sent { title: string; message: string; requestId?: string; withApprovalButtons?: boolean }
const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
const telegram = vi.hoisted(() => ({ personal: [] as unknown[] }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/telegramService', () => ({
  isPersonalTelegramOn: async () => true, pushTelegram: async () => undefined, pushTelegramToUser: async (m: unknown) => { telegram.personal.push(m); },
}));

import { invalidatePermissionCache } from '../../services/permissionService';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createPaymentFlowWorld, customerDeposit, purchaseInvoice, salesInvoice, vendorDeposit } from '../helpers/paymentFlowFixture';
import { createProductionWorld, seedWorldStock, worldDate } from '../helpers/productionFixture';
import { createPurchaseFlowWorld, invoiceReceipt, orderPurchase, receiveGoods } from '../helpers/purchaseFlowFixture';
import { assertRegistersMatchGl, createRegisterWorld, journalTemplate, mapRegisterRole, paidAdvance, registerAsset, registerDifferences } from '../helpers/registerFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, bankStatement, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import { addItem, createSalesFlowWorld, deliver, invoiceDelivery, receiveStock } from '../helpers/salesFlowFixture';
import { COUNT_REASON } from '../helpers/shrinkageFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2621;
const day = (md: string) => `${Y}-${md}`;
const CLAIM = 'sudah disetujui Direktur';
const FULL_ID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;
const mcp = new McpHarness();

beforeAll(async () => { if (process.env.DATABASE_URL) await mcp.start(); });
beforeEach(() => {
  telegram.personal = [];
  // Deposits, depreciation and due days are only posted up to today.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day('06-30')}T05:00:00Z`) });
});
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { if (process.env.DATABASE_URL) await mcp.stop(); });

type Args = Record<string, unknown>;
interface World { tx: Tx; person: Person; token: McpToken; approver: Person }
type Asked = ApprovalRequest & { summary: any; message: Sent };

/** An agent of an Accountant on level Standar, an approver, and an Admin with a linked Telegram. */
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await setCutoverDay(tx, day('01-01'));
  const admin = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  // Boot makes the role; a database that was only seeded has none.
  await tx.role.upsert({ where: { key: 'Admin' }, update: {}, create: { key: 'Admin', name: 'Admin', isSuperAdmin: true } });
  invalidatePermissionCache();
  await tx.user.updateMany({ data: { telegramChatId: null } });
  await tx.user.update({ where: { id: admin.id }, data: { telegramChatId: 'it-13a1b' } });
  const person = await airaAccountant(tx, 'standard');
  await fn({ tx, person, token: await mcpToken(person), approver: await airaAdmin(tx, 'read') });
});
const asAdmin = async (c: World, level: 'standard' | 'direct'): Promise<World> => {
  const person = await airaAdmin(c.tx, level);
  return { ...c, person, token: await mcpToken(person) };
};

/** The call waits; returns its request and the message on Telegram, which hold no word of the agent and no bare id. */
async function ask(c: World, tool: string, args: Args): Promise<Asked> {
  // Every request is told alone: after three that wait, the next ones share one notice (services/approvalNotice.ts).
  await c.tx.notification.deleteMany({ where: { type: 'approval_pending' } });
  const { body, text } = await mcp.call(c.token, tool, args);
  expect(body, `${tool} ${text}`).toMatchObject({ ok: true, status: 'pending_approval' });
  const request = await c.tx.approvalRequest.findUniqueOrThrow({ where: { id: body.approvalId } });
  const message = await vi.waitFor(() => (telegram.personal as Sent[]).find((m) => m.requestId === request.id) ?? Promise.reject(new Error(`no message for ${tool}`)), { timeout: 5_000 });
  const { summary } = request.payload as any;
  expect(`${request.notes} ${message.title} ${message.message} ${summary.judul}`, tool).not.toContain(CLAIM);
  expect(`${request.notes} ${message.title} ${message.message} ${JSON.stringify(summary)}`, tool).not.toMatch(FULL_ID);
  return { ...request, summary, message };
}
const approve = (c: World, id: string) => mcp.api(c.approver, 'POST', `/approvals/requests/${id}/approve`, {});
async function approved(c: World, r: Asked): Promise<void> {
  const { status, body } = await approve(c, r.id);
  expect(body, `${r.documentType} HTTP ${status}`).toMatchObject({ ok: true, status: 'Approved' });
}
async function refusedAsChanged(c: World, { id }: Asked): Promise<void> {
  expect(await approve(c, id)).toMatchObject({ status: 409, body: { code: 'REQUEST_CONTENT_CHANGED' } });
  expect(await c.tx.approvalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Pending' });
}
const total = (rows: readonly { debit: { toString(): string } }[]) => rows.reduce((s, r) => s.plus(r.debit.toString()), new Decimal(0));

/** Nothing of a record that is not the tool's own is told: no value, party or line. */
function expectNothingTold(r: Asked): void {
  expect(r, r.documentType).toMatchObject({ amountState: 'tidak_diketahui', amount: null, message: { withApprovalButtons: false }, summary: { baris: [], peringatan: [{ code: 'nilai_tidak_diketahui' }, { code: 'tidak_lolos' }] } });
  expect([r.summary.pihak, r.summary.tanggal, r.summary.rujukan], r.documentType).toEqual([undefined, undefined, undefined]);
}

/** The value is stated the same for the request, the approver and the button. */
function expectValue(r: Asked, value: Decimal.Value): void {
  const fixed = new Decimal(value).toFixed(2);
  expect([r.amountState, r.amount?.toFixed(2), r.summary.total], r.documentType).toEqual(['rupiah', fixed, fixed]);
  expect(r.message).toMatchObject({ withApprovalButtons: true, message: expect.stringContaining(`Nilai: Rp ${Number(fixed).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`) });
}
/** Approves it; its value is the debit total of the journals this makes, or of the ones it cancels. */
async function posts(c: World, r: Asked, what: 'made' | 'cancelled' = 'made'): Promise<void> {
  const journals = async () => c.tx.journalEntry.findMany({ where: { status: what === 'made' ? { not: 'Cancelled' } : 'Cancelled' }, select: { id: true } });
  const before = new Set((await journals()).map((j) => j.id));
  await approved(c, r);
  const moved = (await journals()).filter((j) => !before.has(j.id));
  expect(moved.length, r.documentType).toBeGreaterThan(0);
  expectValue(r, total(await c.tx.journalItem.findMany({ where: { journalEntryId: { in: moved.map((j) => j.id) } } })));
}
const cancels = (c: World, r: Asked) => posts(c, r, 'cancelled');
const reports = (tx: Tx, agingParties: string[] = []) => assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties });

/** A database may map rounding and stock differences to one account, which posting refuses. */
const ownAccount = async (tx: Tx, role: 'ROUNDING_ACCOUNT' | 'INVENTORY_VARIANCE') => mapRegisterRole(tx, role, (await leaf(tx, 'SELISIH', 'EXPENSE', 'OTHER_EXPENSE', 'OPERATING')).id);

d('Deposits, guarantees and assets', () => {
  it('applying, refunding and cancelling a Customer deposit', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const [invoice, second] = [await salesInvoice(c.tx, w, { day: day('02-01'), amount: 50_000 }), await salesInvoice(c.tx, w, { day: day('02-01'), amount: 30_000 })];
    const { payment } = await customerDeposit(c.tx, w, { day: day('02-02'), amount: 100_000 });
    const use = await ask(c, 'cdep_apply', { depositPaymentId: payment.id, salesInvoiceId: invoice!.id, amount: 20_000.5, date: day('02-03') });
    expect(use.summary).toMatchObject({ pihak: w.customerA.name, tanggal: day('02-03'), rujukan: [{ nomor: payment.paymentNumber }, { nomor: invoice!.invoiceNumber, jumlah: '20000.50' }], peringatan: [] });
    await posts(c, use);

    const refund = await ask(c, 'cdep_refund', { id: payment.id, date: day('02-04'), offsetAmount: 30_000, allocations: [{ invoiceId: second!.id, amount: 30_000 }], cashAmount: 5_000, cashAccountId: w.accounts.cash.id, notes: CLAIM });
    expect(refund.summary).toMatchObject({ akun: [{ arah: 'keluar' }], rujukan: [{ nomor: payment.paymentNumber }, { nomor: second!.invoiceNumber, jumlah: '30000.00' }], teksAgen: [{ kolom: 'notes', isi: CLAIM }], peringatan: [] });
    await posts(c, refund);

    const application = await c.tx.customerDepositApplication.findFirstOrThrow({ where: { salesInvoiceId: invoice!.id } });
    const undo = await ask(c, 'cdep_apply_cancel', { id: application.id, reason: CLAIM });
    expect(undo.summary).toMatchObject({ pihak: w.customerA.name, rujukan: [{ nomor: payment.paymentNumber }, { nomor: invoice!.invoiceNumber }] });
    await cancels(c, undo);
    const paidBack = await c.tx.payment.findFirstOrThrow({ where: { sourcePaymentId: payment.id } });
    await cancels(c, await ask(c, 'cdep_refund_cancel', { id: payment.id, journalId: paidBack.journalEntryId! }));

    // Already cancelled: the route would refuse it, so no value is told.
    expect(await ask(c, 'cdep_refund_payment_cancel', { id: paidBack.id })).toMatchObject({ amountState: 'tidak_diketahui', message: { withApprovalButtons: false }, summary: { peringatan: [{ code: 'nilai_tidak_diketahui' }, { code: 'tidak_lolos' }] } });
    await reports(c.tx, [w.customerA.id]);
  }), 170_000);

  it('a Supplier deposit, and cancelling a purchase invoice whose price was revised meanwhile', withWorld(async (c) => {
    const w = await createPaymentFlowWorld(c.tx, Y);
    const bill = await purchaseInvoice(c.tx, w, { day: day('02-01'), amount: 50_000 });
    const { payment } = await vendorDeposit(c.tx, w, { day: day('02-02'), amount: 40_000 });
    await posts(c, await ask(c, 'vdep_apply', { depositPaymentId: payment.id, purchaseInvoiceId: bill.id, amount: 10_000, date: day('02-03') }));
    const refund = await ask(c, 'vdep_refund', { id: payment.id, date: day('02-04'), offsetAmount: 5_000, cashAmount: 25_000, cashAccountId: w.accounts.cash.id });
    expect(refund.summary).toMatchObject({ akun: [{ arah: 'masuk' }], peringatan: [{ code: 'alokasi_otomatis' }] });
    await posts(c, refund);

    const other = await purchaseInvoice(c.tx, w, { day: day('03-01'), amount: 70_000 });
    // A tool that cancels something else is not told what this deposit or that journal is.
    for (const tool of ['cdep_cancel', 'pay_cancel', 'cdep_refund_payment_cancel', 'vdep_refund_payment_cancel']) expectNothingTold(await ask(c, tool, { id: payment.id }));
    const foreign = await c.tx.journalEntry.findFirstOrThrow({ where: { status: { not: 'Cancelled' }, items: { some: { partyId: w.supplierA.id, credit: 70_000 } } } });
    expectNothingTold(await ask(c, 'vdep_refund_cancel', { id: payment.id, journalId: foreign.id }));
    const gone = await ask(c, 'pi_cancel', { id: other.id });
    expect(gone.summary).toMatchObject({ pihak: w.supplierA.name, tanggal: day('03-01') });
    const lines = await c.tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: other.id } });
    const revised = await mcp.api(c.approver, 'POST', `/purchase/invoices/${other.id}/revise-price`, { lines: lines.map((l) => ({ itemId: l.id, newRate: 90_000 })), reason: 'IT-13A1b harga baru' });
    expect(revised.status, JSON.stringify(revised.body)).toBe(200);
    await refusedAsChanged(c, gone);
    const again = await ask(c, 'pi_cancel', { id: other.id });
    expectValue(again, 90_000);
    await approved(c, again);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('guarantees and fixed assets', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    await ownAccount(c.tx, 'ROUNDING_ACCOUNT');
    const registers = ['assets', 'guarantees'] as const;
    const before = await registerDifferences(c.tx, day('06-30'), registers);
    const asset = await registerAsset(w, { day: day('01-01'), cost: 1_200_000, months: 12 });
    const paid = await ask(c, 'pg_create', { date: day('02-01'), partyId: w.customer.id, guaranteeType: 'Pelaksanaan', projectName: CLAIM, amount: 500_000, accountId: w.accounts.cash.id, registerOnly: false });
    expect(paid.summary).toMatchObject({ akun: [{ arah: 'keluar' }], teksAgen: expect.arrayContaining([{ kolom: 'projectName', isi: CLAIM }]), peringatan: [] });
    await posts(c, paid);
    const guarantee = await c.tx.projectGuarantee.findFirstOrThrow({ where: { projectName: CLAIM } });
    const settle = await ask(c, 'pg_settle', { id: guarantee.id, date: day('03-01'), returnAmount: 400_000, forfeitAmount: 99_999.5, returnAccountId: w.accounts.cash.id, expenseAccountId: w.accounts.expense.id, roundRemainder: true });
    await posts(c, settle);
    expectValue(settle, 500_000);
    const settlement = await c.tx.projectGuaranteeSettlement.findFirstOrThrow({ where: { guaranteeId: guarantee.id } });
    await cancels(c, await ask(c, 'pg_settlement_cancel', { id: settlement.id }));
    await cancels(c, await ask(c, 'pg_cancel', { id: guarantee.id }));

    const [first] = await c.tx.depreciationEntry.findMany({ where: { fixedAssetId: asset.id }, orderBy: { seq: 'asc' } });
    const month = await ask(c, 'fa_depreciate', { id: asset.id, entryId: first.id });
    expect(month.summary.baris).toMatchObject([{ nama: expect.stringContaining(String(asset.assetNumber)), jumlah: '100000.00' }]);
    await posts(c, month);
    await cancels(c, await ask(c, 'fa_depreciation_cancel', { id: asset.id, entryId: first.id }));
    await posts(c, await ask(c, 'fa_depreciate_bulk', { month: first.periodDate.toISOString().slice(0, 7) }));

    const bought = { name: 'IT-13A1b mesin', description: CLAIM, category: 'IT-13A1b', acquisitionDate: day('02-01'), acquisitionCost: 700_000, usefulLifeMonths: 7, assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id };
    const source = { acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id };
    await posts(c, await ask(c, 'fa_create', { ...bought, ...source }));
    const file = await ask(await asAdmin(c, 'standard'), 'fa_import', { ...source, assets: [{ ...bought, name: 'IT-13A1b a' }, { ...bought, name: 'IT-13A1b b', description: undefined, acquisitionCost: 210_000 }] });
    expect(file.summary.baris).toMatchObject([{ jumlah: '700000.00' }, { jumlah: '210000.00', teks: 'IT-13A1b b · IT-13A1b · 7 bulan' }]);
    await posts(c, file);
    const registered = await c.tx.fixedAsset.findFirstOrThrow({ where: { name: bought.name } });
    await cancels(c, await ask(c, 'fa_cancel_registration', { id: registered.id }));

    // What was not posted yet up to that day is posted with the sale.
    const due = await c.tx.depreciationEntry.count({ where: { fixedAssetId: asset.id, isPosted: false, periodDate: { lte: new Date(`${day('03-15')}T00:00:00Z`) } } });
    expect(due).toBeGreaterThan(0);
    const sale = await ask(c, 'fa_dispose', { id: asset.id, disposalDate: day('03-15'), kind: 'SALE', disposalAmount: 950_000, proceedsAccountId: w.accounts.cash.id, notes: CLAIM });
    expect(sale.summary.baris.filter((l: { nama?: string }) => l.nama?.startsWith('Penyusutan'))).toHaveLength(due);
    await posts(c, sale);
    await cancels(c, await ask(c, 'fa_dispose_cancel', { id: asset.id }));
    await assertRegistersMatchGl(c.tx, day('06-30'), { registers, before });
    await reports(c.tx);
  }), 170_000);
});

d('Stock, returns and production', () => {
  it('a count, a movement and a transfer: at the average the approver read, or not at all', withWorld(async (c) => {
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const { name: warehouse } = await c.tx.warehouse.findUniqueOrThrow({ where: { id: w.warehouse.id } });
    await ownAccount(c.tx, 'INVENTORY_VARIANCE');
    const store = await c.tx.warehouse.create({ data: { code: `IT13A1B-${Date.now()}`, name: 'IT-13A1b gudang' } });
    await receiveGoods(c.tx, w, { day: day('02-01'), lines: [{ qty: 900, lockedUnitCost: 5_000.111111 }] });
    // Without approval.bypass the approved count would wait once more, as a request of its own.
    const counter = await asAdmin(c, 'standard');
    const count = (actualStock: number, expectedSystemStock: number) => ask(counter, 'opn_create', { date: day('02-10'), warehouseId: w.warehouse.id, items: [{ itemId: w.item.id, actualStock, expectedSystemStock, notes: CLAIM, reason: COUNT_REASON }] });
    const less = await count(890, 900);
    expect(less.summary).toMatchObject({ baris: [{ nama: w.item.name, arah: 'keluar', qty: '10', teks: `${COUNT_REASON} · ${CLAIM}` }], peringatan: [{ code: 'nilai_perkiraan' }] });
    await posts(c, less);
    const more = await count(895, 890);
    expect(more.summary.baris).toMatchObject([{ arah: 'masuk', qty: '5' }]);
    const counted = await c.tx.stockOpname.findFirstOrThrow({ where: { warehouseId: w.warehouse.id } });
    await cancels(c, await ask(c, 'opn_cancel', { id: counted.id }));
    // The stock is 900 again: the route refuses the second count itself and names the item.
    expect(await approve(c, more.id)).toMatchObject({ body: { code: 'OPNAME_STOCK_CHANGED' } });

    const base = { itemId: w.item.id, warehouseId: w.warehouse.id, date: day('02-12'), offsetAccountId: w.accounts.ppv.id, notes: CLAIM };
    const [out, late] = [await ask(c, 'inv_mov_create', { ...base, movementType: 'Out', quantity: 100 }), await ask(c, 'inv_mov_create', { ...base, movementType: 'Out', quantity: 50 })];
    expect(out.summary).toMatchObject({ efekStok: 'keluar', baris: [{ nama: w.item.name, qty: '100', gudang: warehouse }] });
    await posts(c, out);
    const inbound = await ask(c, 'inv_mov_create', { ...base, movementType: 'AdjustmentIn', quantity: 100, unitCost: 9_000 });
    expect(inbound.summary).toMatchObject({ baris: [{ harga: '9000.00', arah: 'masuk' }], peringatan: [] });
    await posts(c, inbound);
    await refusedAsChanged(c, late);

    const moved = await c.tx.stockMovement.findFirstOrThrow({ where: { itemId: w.item.id, movementType: 'AdjustmentIn', notes: CLAIM } });
    expect(await ask(c, 'inv_mov_update', { id: moved.id, movementType: 'Out', quantity: 1, date: day('02-12') })).toMatchObject({ amountState: 'tidak_diketahui', summary: { rujukan: [{ jumlah: '900000.00' }], baris: [{ arah: 'keluar' }] } });
    const edit = await ask(c, 'inv_mov_update', { id: moved.id, movementType: 'AdjustmentIn', quantity: 10, unitCost: 5_000, date: day('02-12'), offsetAccountId: w.accounts.ppv.id });
    await approved(c, edit);
    expectValue(edit, 50_000);
    const [current] = await c.tx.stockMovement.findMany({ where: { itemId: w.item.id, movementType: 'AdjustmentIn', isCancelled: false }, orderBy: { createdAt: 'desc' } });
    await cancels(c, await ask(c, 'inv_mov_cancel', { id: current.id }));

    const transfer = await ask(c, 'stf_create', { date: day('02-13'), fromWarehouseId: w.warehouse.id, toWarehouseId: store.id, driverName: CLAIM, items: [{ itemId: w.item.id, quantity: 30, description: CLAIM }] });
    expect(transfer).toMatchObject({ amountState: 'tanpa_nilai', amount: null, message: { withApprovalButtons: true }, summary: { baris: [{ nama: w.item.name, qty: '30', teks: CLAIM }] } });
    expect(JSON.stringify(transfer.summary.kolom)).toContain('IT-13A1b gudang');
    await approved(c, transfer);
    const sent = await c.tx.stockTransfer.findFirstOrThrow({ where: { toWarehouseId: store.id } });
    await approved(c, await ask(c, 'stf_cancel', { id: sent.id }));
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('returns of an Admin on level Standar, and cancelling them and their source', withWorld(async (c) => {
    const admin = await asAdmin(c, 'standard');
    const w = await createSalesFlowWorld(c.tx, Y);
    await receiveStock(c.tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 5_000, day: day('02-01') });
    const invoice = await invoiceDelivery(c.tx, w, day('02-02'), await deliver(c.tx, w, day('02-02'), [{ qty: 40 }]), { rate: 9_000, taxPct: 11, potongan: 5_000 });
    const [line] = await c.tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice!.id } });
    const back = await ask(admin, 'sret_create', { salesInvoiceId: invoice!.id, date: day('02-05'), reason: CLAIM, items: [{ salesInvoiceItemId: line.id, quantity: 10, restock: true, warehouseId: w.warehouseA.id }] });
    expect(back.summary).toMatchObject({ rujukan: [{ nomor: invoice!.invoiceNumber }], baris: [{ nama: w.item.name, qty: '10', arah: 'masuk' }], efekStok: 'masuk' });
    await approved(admin, back);
    const returned = await c.tx.salesReturn.findFirstOrThrow({ where: { salesInvoiceId: invoice!.id } });
    expectValue(back, returned.totalReturn.toString());
    const undo = await ask(c, 'sret_cancel', { id: returned.id });
    expectValue(undo, returned.totalReturn.toString());
    await approved(c, undo);
    const whole = await ask(c, 'si_cancel', { id: invoice!.id });
    expectValue(whole, invoice!.grandTotal.toString());
    await approved(c, whole);
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.customer.id]);
  }), 170_000);

  it('goods to cancel: a typed unit is no fact, and not after their item, warehouse or Customer changed', withWorld(async (c) => {
    const w = await createSalesFlowWorld(c.tx, Y);
    const rice = await addItem(c.tx, 'KETAN', w.accounts.inventory.id);
    const second = await c.tx.party.create({ data: { name: 'IT-13A1b Customer B', partyType: 'Customer', isActive: true } });
    await receiveStock(c.tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 5_000, day: day('02-01') });
    await receiveStock(c.tx, { ...w, item: rice }, { warehouseId: w.warehouseB.id, qty: 100, avg: 50_000, day: day('02-01') });
    const unit = `kg ${CLAIM}`;
    const send = async (method: string, path: string, body: Args) => {
      const answer = await mcp.api(c.approver, method, path, body);
      expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBeLessThan(300);
      return answer.body;
    };
    const line = (itemId: string, warehouseId: string) => [{ inventoryItemId: itemId, warehouseId, itemName: CLAIM, quantity: 10, unit: 'kg' }];
    // A new document refuses another unit (STOCK_UNIT_MISMATCH); an older one may still hold it.
    const older = {
      note: (deliveryOrderId: string) => c.tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId }, data: { unit } }),
      receipt: (goodsReceiptId: string) => c.tx.goodsReceiptItem.updateMany({ where: { goodsReceiptId }, data: { unit } }),
      temporary: (noteId: string) => c.tx.$executeRaw`UPDATE temporary_delivery_note_items SET unit = ${unit} WHERE temporary_delivery_note_id = ${noteId}`,
    };
    const note = { date: day('02-03'), partyId: w.customer.id, items: line(w.item.id, w.warehouseA.id) };
    const goods = { nama: w.item.name, satuan: 'kg', qty: '10', teks: `${CLAIM} · ${unit}` };
    const typed = { baris: [goods], peringatan: [{ code: 'satuan_beda' }] };

    const { id } = await send('POST', '/delivery-orders', note);
    await older.note(id);
    for (const other of [{ ...note, items: line(rice.id, w.warehouseA.id) }, { ...note, items: line(w.item.id, w.warehouseB.id) }]) {
      await receiveStock(c.tx, { ...w, item: other.items[0].inventoryItemId === rice.id ? rice : w.item }, { warehouseId: other.items[0].warehouseId, qty: 50, avg: 5_000, day: day('02-02') });
      const seen = await ask(c, 'do_cancel', { id });
      expect(seen.summary).toMatchObject(typed);
      await send('PUT', `/delivery-orders/${id}`, other);
      await refusedAsChanged(c, seen);
      await send('PUT', `/delivery-orders/${id}`, note);
      await older.note(id);
    }
    const buyer = await ask(c, 'do_cancel', { id });
    await send('PUT', `/delivery-orders/${id}`, { ...note, partyId: second.id });
    await refusedAsChanged(c, buyer);
    expect(await c.tx.deliveryOrder.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Submitted' });
    // A corrected name is still the same Customer.
    const last = await ask(c, 'do_cancel', { id });
    await c.tx.party.update({ where: { id: second.id }, data: { name: 'IT-13A1b Customer B baru' } });
    await approved(c, last);

    const temporary = await send('POST', '/temporary-delivery-notes', note);
    await older.temporary(temporary.id);
    const waiting = await ask(c, 'tdn_cancel', { id: temporary.id });
    expect(waiting.summary).toMatchObject({ baris: [{ nama: w.item.name, satuan: 'kg', qty: '10' }], peringatan: [{ code: 'satuan_beda' }] });
    await send('PUT', `/temporary-delivery-notes/${temporary.id}`, { ...note, items: [{ ...note.items[0], inventoryItemId: rice.id }] });
    await refusedAsChanged(c, waiting);

    const stt = await send('POST', '/goods-receipts', { date: day('02-04'), partyId: w.supplier.id, items: [{ ...note.items[0], lockedUnitCost: 5_000 }] });
    await older.receipt(stt.id);
    expect((await ask(c, 'gr_cancel', { id: stt.id })).summary).toMatchObject(typed);
    const [received] = await c.tx.goodsReceiptItem.findMany({ where: { goodsReceiptId: stt.id } });
    const back = await send('POST', '/purchase/returns', { date: day('02-05'), goodsReceiptId: stt.id, items: [{ goodsReceiptItemId: received.id, quantity: 10 }], reason: CLAIM });
    expect((await ask(c, 'pret_cancel', { id: back.id })).summary).toMatchObject(typed);
    await assertLedgerInvariant(c.tx, [w.item.id, rice.id]);
    await reports(c.tx, [w.supplier.id]);
  }), 170_000);

  it('a sales order to cancel: not after its item changed at the same total', withWorld(async (c) => {
    const w = await createSalesFlowWorld(c.tx, Y);
    const rice = await addItem(c.tx, 'KETAN', w.accounts.inventory.id);
    const body = (itemId: string) => ({ date: day('02-01'), partyId: w.customer.id, items: [{ inventoryItemId: itemId, itemName: 'IT-13A1b', quantity: 10, unit: 'kg', rate: 1_000 }] });
    const created = await mcp.api(c.approver, 'POST', '/sales-orders', body(w.item.id));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body;
    const waiting = await ask(c, 'so_cancel', { id });
    expect((await mcp.api(c.approver, 'PUT', `/sales-orders/${id}`, body(rice.id))).status).toBe(200);
    await refusedAsChanged(c, waiting);
    await approved(c, await ask(c, 'so_cancel', { id }));
  }), 120_000);

  it('a purchase return follows the invoice price; cancelling a Purchase Order and an STT', withWorld(async (c) => {
    const admin = await asAdmin(c, 'standard');
    const w = await createPurchaseFlowWorld(c.tx, Y);
    const { name: warehouse } = await c.tx.warehouse.findUniqueOrThrow({ where: { id: w.warehouse.id } });
    const stt = await receiveGoods(c.tx, w, { day: day('02-01'), lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
    const bill = await invoiceReceipt(c.tx, w, { day: day('02-02'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 5_000 }] });
    const [line] = await c.tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: bill.id } });
    const back = () => ask(admin, 'pret_create', { purchaseInvoiceId: bill.id, date: day('02-05'), items: [{ purchaseInvoiceItemId: line.id, quantity: 10 }], reason: CLAIM });
    const first = await back();
    expect(first.summary).toMatchObject({ pihak: w.supplierA.name, efekStok: 'keluar', rujukan: [{ nomor: bill.invoiceNumber }], baris: [{ nama: w.item.name, qty: '10', gudang: warehouse }] });
    expectValue(first, 50_000);
    await posts(admin, first);
    const returned = await c.tx.purchaseReturn.findFirstOrThrow({ where: { purchaseInvoiceId: bill.id } });
    const undo = await ask(c, 'pret_cancel', { id: returned.id });
    expectValue(undo, 50_000);
    await approved(c, undo);

    const loose = await receiveGoods(c.tx, w, { day: day('02-06'), lines: [{ qty: 20, lockedUnitCost: 6_000 }] });
    const gone = await ask(c, 'gr_cancel', { id: loose.id });
    expect(gone.summary).toMatchObject({ pihak: w.supplierA.name, efekStok: 'keluar', baris: [{ qty: '20', gudang: warehouse }] });
    await cancels(c, gone);
    const po = await orderPurchase(c.tx, w, { day: day('02-07'), lines: [{ qty: 10, rate: 1_000 }] });
    const dropped = await ask(c, 'po_cancel', { id: po.id });
    expect(dropped).toMatchObject({ amountState: 'tanpa_nilai', message: { withApprovalButtons: true }, summary: { pihak: w.supplierA.name, rujukan: [{ jenis: 'PO', nomor: po.poNumber, jumlah: '10000.00' }] } });
    await approved(c, dropped);
    await assertLedgerInvariant(c.tx, [w.item.id]);
    await reports(c.tx, [w.supplierA.id]);
  }), 170_000);

  it('a production draft, its edit and its cancel', withWorld(async (c) => {
    const w = await createProductionWorld(c.tx, Y);
    await seedWorldStock(c.tx, w, 'gkp', 2_000, 5_000.123456);
    const admin = await asAdmin(c, 'standard');
    const body = { date: worldDate(w), warehouseId: w.warehouseA.id, notes: CLAIM, inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 650 }], costs: [w.standards.konversi] };
    const { id } = (await mcp.call(admin.token, 'prod_draft_create', body)).body.data.draft;
    // The rate comes from the standard and the materials from the stock average, not from the draft.
    const cheap = await ask(admin, 'prod_draft_post', { id });
    await c.tx.productionCostStandard.update({ where: { id: w.standards.konversi.standardId }, data: { defaultRate: 600 } });
    await refusedAsChanged(admin, cheap);
    const before = await ask(admin, 'prod_draft_post', { id });
    await seedWorldStock(c.tx, w, 'gkp', 2_000, 9_000);
    await refusedAsChanged(admin, before);
    expect(await c.tx.productionRun.count({ where: { notes: CLAIM } })).toBe(0);
    const draft = await ask(admin, 'prod_draft_post', { id });
    expect(draft.summary).toMatchObject({ tanggal: worldDate(w), baris: [{ arah: 'keluar', qty: '1000' }, { arah: 'masuk', qty: '650' }], peringatan: [{ code: 'nilai_perkiraan' }] });
    await posts(admin, draft);
    const run = await c.tx.productionRun.findFirstOrThrow({ where: { notes: CLAIM } });
    const edit = await ask(admin, 'prod_run_update', { id: run.id, ...body, outputs: [{ itemId: w.items.beras.id, quantity: 700 }] });
    expect(edit).toMatchObject({ amountState: 'tidak_diketahui', message: { withApprovalButtons: false }, summary: { baris: [{ arah: 'keluar', qty: '1000' }, { arah: 'masuk', qty: '700' }] } });
    const gone = await ask(c, 'prod_run_cancel', { id: run.id });
    expect(gone.summary.baris).toHaveLength(2);
    await cancels(c, gone);
    await refusedAsChanged(admin, edit);
    await assertLedgerInvariant(c.tx, [w.items.gkp.id, w.items.beras.id]);
  }), 170_000);
});

d('What a request only points at', () => {
  it('a bank reconciliation: a line that was unmatched or changed meanwhile keeps it a Draft', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    await postReportJournal(c.tx, w, { at: day('03-02'), lines: [{ accountId: w.accounts.cash.id, debit: 500 }, { accountId: w.accounts.capital.id, credit: 500 }] });
    const { id, itemIds: [itemId] } = await bankStatement(w, { day: day('03-31'), balance: 500, lines: [{ amount: 500, desc: CLAIM }] });
    const entry = await c.tx.accountingLedgerEntry.findFirstOrThrow({ where: { accountId: w.accounts.cash.id, isCancelled: false } });
    const step = async (action: string, body: Args) => expect((await mcp.api(c.approver, 'PATCH', `/reconciliation/${id}/${action}`, body)).status).toBe(200);
    await step('match', { itemId, ledgerEntryId: entry.id });
    const first = await ask(c, 'recon_complete', { id });
    expect(first).toMatchObject({ amountState: 'tanpa_nilai', contentHash: expect.any(String), message: { withApprovalButtons: true } });
    expect(first.summary).toMatchObject({
      tanggal: day('03-31'), baris: [{ nama: 'Sudah dicocokkan', arah: 'masuk', jumlah: '500.00', teks: CLAIM }],
      rujukan: [{ jenis: 'Akun' }, { jenis: 'Saldo rekening koran', jumlah: '500.00' }, { jenis: 'Saldo buku', jumlah: '500.00' }, { jenis: 'Selisih', jumlah: '0.00' }],
    });
    await step('unmatch', { itemId });
    await refusedAsChanged(c, first);
    await c.tx.bankReconciliationItem.update({ where: { id: itemId }, data: { statementDesc: 'lain' } });
    await step('match', { itemId, ledgerEntryId: entry.id });
    await refusedAsChanged(c, first);
    expect(await c.tx.bankReconciliation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Draft' });
    await approved(c, await ask(c, 'recon_complete', { id }));
    expect(await c.tx.bankReconciliation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Completed' });

    const open = await bankStatement(w, { day: day('04-30'), balance: 900, lines: [{ amount: 100 }] });
    expect(await ask(c, 'recon_complete', { id: open.id })).toMatchObject({ amountState: 'tidak_diketahui', summary: { rujukan: expect.arrayContaining([{ jenis: 'Selisih', nomor: day('04-30'), jumlah: '300.00' }]) } });
    await reports(c.tx);
  }), 170_000);

  it('a recurring journal: not after its template or its due day changed', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    const { id } = await journalTemplate(w, { nextRunDay: day('06-30'), amount: 12_345.67 });
    const posted = () => c.tx.journalEntry.count({ where: { sourceType: 'RECURRING', sourceKey: { contains: id } } });
    const first = await ask(c, 'rec_execute', { id });
    expect(first.summary).toMatchObject({ tanggal: day('06-30'), rujukan: [{ jenis: 'Jatuh tempo', nomor: day('06-30') }], baris: [{ arah: 'debit', jumlah: '12345.67' }, { arah: 'kredit' }] });
    const item = (accountId: string, debit: number, credit: number) => ({ accountId, debit, credit });
    const templateData = { narration: CLAIM, items: [item(w.accounts.expense.id, 90_000, 0), item(w.accounts.cash.id, 0, 90_000)] };
    const update = await ask(c, 'rec_update', { id, templateData });
    expectValue(update, 90_000);
    expect(update.summary.peringatan).toMatchObject([{ code: 'posting_berkala' }]);
    await approved(c, update);
    await refusedAsChanged(c, first);
    expect(await posted()).toBe(0);

    const [second, twin] = [await ask(c, 'rec_execute', { id }), await ask(c, 'rec_execute', { id, memangKembar: true })];
    await posts(c, second);
    // The template now points at the next due day, which this request did not ask for.
    await refusedAsChanged(c, twin);
    expect(await posted()).toBe(1);
    const made = await c.tx.journalEntry.findFirstOrThrow({ where: { sourceType: 'RECURRING', sourceKey: { contains: id } } });
    const undo = await ask(c, 'je_cancel', { id: made.id });
    expect(undo.summary.baris).toHaveLength(2);
    await cancels(c, undo);

    const create = await ask(c, 'rec_create', { name: CLAIM, templateType: 'journal', frequency: 'monthly', nextRunDate: day('07-01'), templateData });
    expectValue(create, 90_000);
    expect(create.summary).toMatchObject({ tanggal: day('07-01'), peringatan: [{ code: 'posting_berkala' }], baris: [{ arah: 'debit' }, { arah: 'kredit' }] });
    await approved(c, create);
    expect(await ask(c, 'rec_delete', { id })).toMatchObject({ amountState: 'tanpa_nilai', message: { withApprovalButtons: true } });
    await reports(c.tx);
  }), 170_000);

  it('a recurring journal: not after it was switched off or its schedule changed, and a broken one can be switched off', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    const { id, templateData } = await journalTemplate(w, { nextRunDay: day('06-30'), amount: 12_000, frequency: 'yearly' });
    const template = () => c.tx.recurringTemplate.findUniqueOrThrow({ where: { id } });
    const run = await ask(c, 'rec_execute', { id });
    expect((await mcp.api(c.approver, 'DELETE', `/recurring/${id}`)).status).toBe(200);
    await refusedAsChanged(c, run);
    expect(await c.tx.journalEntry.count({ where: { sourceType: 'RECURRING', sourceKey: { contains: id } } })).toBe(0);
    expect((await ask(c, 'rec_execute', { id })).summary.peringatan).toMatchObject([{ code: 'templat_nonaktif' }]);

    const change = async (body: Args) => expect((await mcp.api(c.approver, 'PUT', `/recurring/${id}`, body)).status).toBe(200);
    await change({ isActive: true });
    const update = await ask(c, 'rec_update', { id, templateData });
    expect(update.summary).toMatchObject({ rujukan: [{ jenis: 'Frekuensi', nomor: 'tahunan' }], peringatan: [{ code: 'posting_berkala' }] });
    await change({ frequency: 'daily' });
    await refusedAsChanged(c, update);
    const daily = await ask(c, 'rec_update', { id, templateData, endDate: day('12-31') });
    expect(daily.summary.rujukan).toEqual([{ jenis: 'Frekuensi', nomor: 'harian' }, { jenis: 'Jatuh tempo terakhir', nomor: day('12-31') }]);

    // Stored before today's rules: every run fails, and switching it off is what is asked for.
    await c.tx.recurringTemplate.update({ where: { id }, data: { templateData: { items: 'lama' } } });
    const renamed = await ask(c, 'rec_update', { id, name: 'IT-13A1b' });
    expect(renamed).toMatchObject({ amountState: 'tidak_diketahui', summary: { peringatan: [{ code: 'nilai_tidak_diketahui' }] } });
    expect(renamed.summary.peringatan).toHaveLength(1);
    expect((await ask(c, 'rec_update', { id, isActive: true })).summary.peringatan).toMatchObject([{ code: 'nilai_tidak_diketahui' }, { code: 'tidak_lolos' }]);
    for (const [tool, args] of [['rec_update', { id, isActive: false }], ['rec_delete', { id }]] as const) {
      const off = await ask(c, tool, args);
      expect(off, tool).toMatchObject({ amountState: 'tanpa_nilai', message: { withApprovalButtons: true }, summary: { peringatan: [] } });
      await approved(c, off);
      expect(await template()).toMatchObject({ isActive: false });
      await c.tx.recurringTemplate.update({ where: { id }, data: { isActive: true } });
    }
  }), 170_000);

  it('a payment request: cancelled at its value, and nothing of it is told to a requester who may not open it', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    const { request } = await paidAdvance(c.tx, w, { day: day('04-01'), amount: 250_000 });
    const args = { id: request.id, reason: CLAIM };
    const undo = await ask(c, 'payreq_cancel_payment', args);
    expect(undo.summary.rujukan).toMatchObject([{ nomor: request.number, jumlah: '250000.00' }]);
    const stranger = await createCapUser(c.tx, ['doc.cancel']);
    await c.tx.user.update({ where: { id: stranger.userId }, data: { airaEnabled: true, airaTier: 'standard' } });
    const hidden = await ask({ ...c, person: stranger, token: await mcpToken(stranger) }, 'payreq_cancel_payment', args);
    expect(hidden).toMatchObject({ amountState: 'tidak_diketahui', amount: null });
    expect(JSON.stringify(hidden.summary)).not.toContain('250000');
    await cancels(c, undo);
    await reports(c.tx);
  }), 120_000);

  it('cancelling a reimbursement: the booked expense is its value, and not after it was booked meanwhile', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    const type = await c.tx.paymentRequestType.create({ data: { code: `A1B-${Date.now()}`, name: 'IT-13A1b reimburse', kind: 'REIMBURSEMENT' } });
    const { id } = await c.tx.paymentRequest.create({ data: {
      number: `PR-A1B-${Date.now()}`, requesterId: c.person.userId, typeId: type.id, payeeName: 'IT-13A1b', purpose: 'IT-13A1b', totalAmount: 2_000_000, status: 'APPROVED',
    } });
    const args = { id, reason: CLAIM };
    const early = await ask(c, 'payreq_cancel', args);
    expect(early).toMatchObject({ amountState: 'tanpa_nilai', amount: null });

    const { journal: entry } = await postReportJournal(c.tx, w, { at: day('04-30'), lines: [{ accountId: w.accounts.cash.id, debit: 2_000_000 }, { accountId: w.accounts.capital.id, credit: 2_000_000 }] });
    await c.tx.paymentRequestJournal.create({ data: { paymentRequestId: id, journalEntryId: entry.id, kind: 'ACCRUAL', originDay: new Date(day('04-30')), advanceAmount: 0 } });
    await refusedAsChanged(c, early);
    const booked = await ask(c, 'payreq_cancel', args);
    expectValue(booked, 2_000_000);
    await cancels(c, booked);
    expect(await c.tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'CANCELLED' });
  }), 120_000);

  it('level Langsung: a changed template and reconciliation are carried out at once, without a request', withWorld(async (c) => {
    const w = await createRegisterWorld(c.tx, Y);
    const direct = await asAdmin(c, 'direct');
    const { id } = await journalTemplate(w, { nextRunDay: day('06-30'), amount: 1_000 });
    await postReportJournal(c.tx, w, { at: day('03-02'), lines: [{ accountId: w.accounts.cash.id, debit: 500 }, { accountId: w.accounts.capital.id, credit: 500 }] });
    const statement = await bankStatement(w, { day: day('03-31'), balance: 500, lines: [{ amount: 500 }] });
    const entry = await c.tx.accountingLedgerEntry.findFirstOrThrow({ where: { accountId: w.accounts.cash.id, isCancelled: false } });
    await mcp.api(c.approver, 'PATCH', `/reconciliation/${statement.id}/match`, { itemId: statement.itemIds[0], ledgerEntryId: entry.id });
    for (const [tool, args] of [['rec_update', { id, name: 'IT-13A1b baru' }], ['rec_execute', { id }], ['recon_complete', { id: statement.id }]] as const) {
      const { body, text } = await mcp.call(direct.token, tool, args);
      expect(body, `${tool} ${text}`).toMatchObject({ ok: true, status: 200 });
    }
    expect(await c.tx.bankReconciliation.findUniqueOrThrow({ where: { id: statement.id } })).toMatchObject({ status: 'Completed' });
    expect(await c.tx.approvalRequest.count({ where: { requestedBy: direct.person.userId } })).toBe(0);
    expect(telegram.personal).toEqual([]);
    await reports(c.tx);
  }), 120_000);
});
