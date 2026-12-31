/**
 * The final gate of the AIRA layer (plan step 13 PR-13.E2, fixture year 2617): one month of a small company,
 * worked only through /mcp with the official client, in the order of the procedures in
 * docs/ai-tools/_guides/prosedur. Weeks 1-3 at level Langsung: no request of AIRA, only the approvals the
 * documents of an accountant always had. Week 4 at level Standar: one button per step. Every guard option
 * and risky feature stays off. P1-P12 are in airaDirectParity, M1-M12 in airaFeatureOff.
 */
import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
const uploads = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/it-13e2-${process.pid}`;
  process.env.UPLOAD_DIR = path;
  delete process.env.PUBLIC_BASE_URL;
  return path;
});
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
// The daily summary goes to every super-admin of the database: no Telegram message leaves the test.
vi.mock('../../services/telegramService', async (original) => ({
  ...(await original<typeof import('../../services/telegramService')>()),
  isPersonalTelegramOn: async () => false,
  pushTelegram: async () => undefined,
  pushTelegramToUser: async () => undefined,
}));

import '../../services/closeCheckPlugins';
import { getTool } from '../../ai/registry';
import { decideApproval } from '../../services/approvalDecision';
import { apiMountsOfIndex } from '../helpers/apiMounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { closeAgents } from '../helpers/mcpClient';
import { McpHarness, inRollback } from '../helpers/mcpHarness';
import { createMonthCompany, MonthDesk, toldPostings, type MonthCompany, type ToldPosting, type Who } from '../helpers/monthFixture';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { assertRegistersMatchGl, registerDifferences, type RegisterName } from '../helpers/registerFixture';
import { assertReportsAgree } from '../helpers/reportFixture';
import { COUNT_REASON } from '../helpers/shrinkageFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2617;
const MONTH = `${Y}-03`;
const on = (day: number) => `${MONTH}-${String(day).padStart(2, '0')}`;
const TOKEN = 'IT-13E2';
const LIMIT_MS = 900_000;
const REGISTERS: readonly RegisterName[] = ['assets', 'guarantees', 'advances', 'reimbursements'];
let mcp: McpHarness;
let photo: Buffer;

beforeAll(async () => {
  if (hasDb) mcp = await new McpHarness(await apiMountsOfIndex()).start();
  photo = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#c08040' } }).jpeg().toBuffer();
});
afterAll(async () => {
  if (hasDb) await mcp.stop();
  rmSync(uploads, { recursive: true, force: true });
});
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(async () => { await closeAgents(); vi.useRealTimers(); });

interface Good { id: string; name: string; unit: string }
interface Month { tx: Tx; w: MonthCompany; desk: MonthDesk; supplier: string; customer: string; gabah: Good; beras: Good; bekatul: Good; rent: string }

const lineOf = (good: Good, quantity: number) => ({ inventoryItemId: good.id, itemName: good.name, unit: good.unit, quantity });

/** Procedure 1: PO, STT, Invoice, payment. */
async function buy({ desk, w, supplier, gabah }: Month, who: Who, firstDay: number, qty: number, rate: number) {
  await desk.on(on(firstDay));
  const ordered = await desk.work(who, 'po_create', { date: on(firstDay), partyId: supplier, warehouseId: w.warehouses.main, items: [{ ...lineOf(gabah, qty), estimatedRate: rate }] });
  const po = await desk.work(who, 'po_get', { id: ordered.id });
  expect(po.status).toBe('Submitted');
  const received = await desk.work(who, 'gr_create', {
    date: on(firstDay), partyId: supplier, purchaseOrderId: po.id, items: [{ ...lineOf(gabah, qty), warehouseId: w.warehouses.main, purchaseOrderItemId: po.items[0].id }],
  });
  const receipt = await desk.work(who, 'gr_get', { id: received.id });
  const lines = [{ ...lineOf(gabah, qty), goodsReceiptItemId: receipt.items[0].id, rate, billingMode: 'final' }];
  await desk.work(who, 'pi_match_preview', { items: lines });
  const billed = await desk.work(who, 'pi_create', { date: on(firstDay), partyId: supplier, items: lines });
  const open = (await desk.work(who, 'party_open_invoices', { id: supplier, side: 'purchase' })).data;
  expect(open.map((i: { id: string; outstanding: unknown }) => [i.id, Number(i.outstanding)])).toEqual([[billed.id, qty * rate]]);
  return {
    invoiceId: billed.id as string,
    pay: (amount: number, day = firstDay) => desk.work(who, 'pay_record', {
      date: on(day), partyId: supplier, paymentType: 'Pay', accountId: w.accounts.cash.id, amount, allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: billed.id, amount }],
    }),
  };
}

/** Procedure 2: order, Surat Jalan, Invoice, money received; with a down payment on a proforma when `down` is given. */
async function sell({ desk, w, customer, beras }: Month, who: Who, firstDay: number, sale: { qty: number; rate: number; taxPct?: number; down?: number }) {
  const date = on(firstDay);
  await desk.on(date);
  const account = { partyId: customer, accountId: w.accounts.cash.id };
  const draft = await desk.work(who, 'so_create', { date, partyId: customer, items: [{ ...lineOf(beras, sale.qty), rate: sale.rate }] });
  await desk.work(who, 'so_submit', { id: draft.id });
  let deposit: string | undefined;
  if (sale.down) {
    const proforma = await desk.work(who, 'proforma_create', { date, validUntil: on(28), partyId: customer, salesOrderId: draft.id, requestedAmount: sale.down, items: [{ ...lineOf(beras, sale.qty), itemType: 'product', rate: sale.rate }] });
    await desk.work(who, 'proforma_send', { id: proforma.id });
    deposit = (await desk.work(who, 'pay_record', { date, ...account, paymentType: 'CustomerDeposit', amount: sale.down, salesOrderId: draft.id, proformaInvoiceId: proforma.id })).id;
  }
  const order = await desk.work(who, 'so_get', { id: draft.id });
  const sent = await desk.work(who, 'so_generate_do', { id: order.id, date, items: [{ salesOrderItemId: order.items[0].id, quantity: sale.qty, warehouseId: w.warehouses.main }] });
  const note = await desk.work(who, 'do_get', { id: sent.id });
  const invoice = await desk.work(who, 'si_create', { date, partyId: customer, items: [{ ...lineOf(beras, sale.qty), deliveryOrderItemId: note.items[0].id, rate: sale.rate, taxPct: sale.taxPct ?? 0 }] });
  if (deposit) await desk.work(who, 'cdep_apply', { depositPaymentId: deposit, salesInvoiceId: invoice.id, amount: sale.down, date });
  const [open, ...others] = (await desk.work(who, 'party_open_invoices', { id: customer, side: 'sales' })).data;
  expect([open.id, others]).toEqual([invoice.id, []]);
  const rest = Number(open.outstanding);
  await desk.work(who, 'pay_record', { date, ...account, paymentType: 'Receive', amount: rest, allocations: [{ invoiceType: 'SalesInvoice', invoiceId: invoice.id, amount: rest }] });
  return { invoiceId: invoice.id as string, received: rest };
}

/** Day 2: capital, a machine depreciated from this month, the rent as a recurring journal, and the first parties and goods. */
async function start(tx: Tx, w: MonthCompany, desk: MonthDesk): Promise<Month> {
  await desk.on(on(2));
  const { cash, capital, expense } = w.accounts;
  await desk.work('Ani', 'je_create', { date: on(2), narration: 'Setoran modal', items: [{ accountId: cash.id, debit: 500_000_000, credit: 0 }, { accountId: capital.id, debit: 0, credit: 500_000_000 }] });
  await desk.work('Ani', 'fa_create', {
    name: 'Mesin giling', category: 'Mesin', acquisitionDate: on(2), acquisitionCost: 48_000_000, usefulLifeMonths: 60, acquisitionSource: 'NEW_JOURNAL', counterAccountId: cash.id,
    assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id,
  });
  const rent = await desk.work('Ani', 'rec_create', {
    name: 'Sewa gudang', templateType: 'journal', frequency: 'monthly', dayOfMonth: 25, nextRunDate: on(25),
    templateData: { narration: 'Sewa gudang', items: [{ accountId: expense.id, debit: 3_000_000, credit: 0 }, { accountId: cash.id, debit: 0, credit: 3_000_000 }] },
  });
  const party = async (name: string, partyType: string) => (await desk.work('Budi', 'party_create', { name: `IT-13E2 ${name}`, partyType })).id;
  const good = async (name: string): Promise<Good> => {
    const { id, unit } = await desk.work('Budi', 'inv_item_create', { code: `13E2-${name}-${Date.now()}`, name: `IT-13E2 ${name}`, unit: 'Kg' });
    return { id, name: `IT-13E2 ${name}`, unit };
  };
  return { tx, w, desk, supplier: await party('Tani Makmur', 'Supplier'), customer: await party('Toko Sejahtera', 'Customer'), gabah: await good('Gabah'), beras: await good('Beras'), bekatul: await good('Bekatul'), rent: rent.id };
}

/** Weeks 1-3 at level Langsung. */
async function direct(m: Month): Promise<void> {
  const { tx, w, desk, gabah, beras, bekatul } = m;
  const cashAccountId = w.accounts.cash.id;
  const purchase = await buy(m, 'Budi', 3, 10_000, 6_000);
  // A payment of the wrong amount is cancelled and recorded again; the same key once more changes nothing.
  await desk.on(on(4));
  const wrong = await purchase.pay(6_000_000, 4);
  await desk.work('Budi', 'pay_cancel', { id: wrong.id, reason: 'Salah jumlah' });
  const right = { date: on(5), partyId: m.supplier, paymentType: 'Pay', accountId: cashAccountId, amount: 60_000_000, idempotencyKey: 'bayar-gabah', allocations: [{ invoiceType: 'PurchaseInvoice', invoiceId: purchase.invoiceId, amount: 60_000_000 }] };
  await desk.on(on(5));
  const paid = await desk.work('Budi', 'pay_record', right);
  expect((await desk.ask('Budi', 'pay_record', right)).body).toMatchObject({ ok: true, replayed: true, data: { id: paid.id } });

  await desk.on(on(9)); // production
  const { draft } = await desk.work('Budi', 'prod_draft_create', {
    date: on(9), warehouseId: w.warehouses.main, inputs: [{ itemId: gabah.id, quantity: 8_000 }], costs: [w.conversion],
    outputs: [{ itemId: beras.id, quantity: 5_000 }, { itemId: bekatul.id, quantity: 800, isByProduct: true, unitPrice: 2_000 }],
  });
  await desk.work('Budi', 'prod_draft_post', { id: draft.id });

  const sale = await sell(m, 'Budi', 11, { qty: 3_000, rate: 12_000, down: 10_000_000 });

  await desk.on(on(13)); // cash book with a photo of the receipt
  await desk.work('Budi', 'kas_daftar_akun');
  const book = await desk.work('Budi', 'kas_buat_draft_dari_baris', {
    entryDate: on(13), cashAccountId, rows: [
      { description: 'Beli ATK', keluar: 250_000, txnType: 'pengeluaran', accountCode: w.accountNumbers.expense, confidence: 0.95 },
      { description: 'Jual karung bekas', masuk: 400_000, txnType: 'pemasukan', accountCode: w.accountNumbers.otherIncome, confidence: 0.95 },
    ],
  });
  await desk.attach('Budi', 'cash_book_draft_row', book.rows[0].id, photo);
  const posted = await desk.work('Budi', 'kas_draft_posting', { id: book.id });
  expect(await tx.transactionAttachment.count({ where: { referenceType: 'journal', referenceId: posted.journals.find((j: { rowIdx: number }) => j.rowIdx === book.rows[0].idx).journalEntryId } })).toBe(1);

  await desk.on(on(16)); // returns from the Customer and to the Supplier
  const back = (await desk.work('Budi', 'sret_eligible', { invoiceId: sale.invoiceId })).lines[0];
  const returned = { salesInvoiceId: sale.invoiceId, date: on(16), items: [{ salesInvoiceItemId: back.salesInvoiceItemId, quantity: 100 }] };
  expect(Number((await desk.work('Budi', 'sret_preview', returned)).totalReturn)).toBe(1_200_000);
  await desk.work('Budi', 'sret_create', returned);
  const out = (await desk.work('Budi', 'pret_eligible', { sourceId: purchase.invoiceId })).lines[0];
  await desk.work('Budi', 'pret_create', { purchaseInvoiceId: purchase.invoiceId, date: on(16), items: [{ purchaseInvoiceItemId: out.purchaseInvoiceItemId, quantity: 500 }] });

  await desk.on(on(17)); // an employee advance until it is accounted for
  const request = async (typeId: string, purpose: string, amount: number) =>
    (await desk.work('Dodi', 'payreq_create', { typeId, payeeKind: 'EMPLOYEE', payeeName: 'Dodi', purpose, lines: [{ description: purpose, amount, expenseDate: on(17), expenseAccountId: w.accounts.expense.id }] })).id as string;
  const decideAndPay = async (id: string) => {
    await desk.work('Dodi', 'payreq_submit', { id });
    await desk.work('Ani', 'payreq_approve', { id });
    await desk.work('Budi', 'payreq_approve', { id });
    await desk.work('Budi', 'payreq_pay', { id, cashAccountId, paymentDate: desk.day });
  };
  const advance = await request(w.types.advance, 'Belanja suku cadang', 2_000_000);
  await decideAndPay(advance);
  await desk.on(on(18));
  await desk.work('Dodi', 'payreq_settlement_save', { id: advance, lines: [{ description: 'Suku cadang', amount: 1_500_000, expenseDate: on(18) }] });
  await desk.attach('Dodi', 'payment_request_settlement', advance, photo);
  await desk.work('Dodi', 'payreq_settlement_submit', { id: advance });
  await desk.work('Ani', 'payreq_settlement_approve', { id: advance });
  expect(Number((await desk.work('Budi', 'payreq_settlement_preview', { id: advance, settlementDate: on(18), cashAccountId })).realized)).toBe(1_500_000);
  await desk.work('Budi', 'payreq_settlement_post', { id: advance, settlementDate: on(18), cashAccountId });

  await desk.on(on(19)); // a reimbursement
  const claim = await request(w.types.reimburse, 'Bensin dan parkir', 350_000);
  await desk.attach('Dodi', 'payment_request', claim, photo);
  await decideAndPay(claim);

  await desk.on(on(20)); // stock count and a transfer to the shop
  const counted = (await desk.work('Ani', 'opn_system_stock', { warehouseId: w.warehouses.main, date: on(20) })).items.find((i: { itemId: string }) => i.itemId === beras.id);
  expect(Number(counted.systemStock)).toBe(2_100);
  await desk.work('Ani', 'opn_create', { date: on(20), warehouseId: w.warehouses.main, items: [{ itemId: beras.id, expectedSystemStock: 2_100, actualStock: 2_090, reason: COUNT_REASON }] });
  await desk.work('Ani', 'stf_create', { date: on(20), fromWarehouseId: w.warehouses.main, toWarehouseId: w.warehouses.shop, items: [{ itemId: beras.id, quantity: 200 }] });
}

/** Week 4 at level Standar, until the books of the month are ready. */
async function withButtons(m: Month): Promise<void> {
  const { w, desk, bekatul } = m;
  const purchase = await buy(m, 'Citra', 23, 2_000, 6_200);
  await purchase.pay(12_400_000);
  await sell(m, 'Citra', 24, { qty: 1_000, rate: 12_500, taxPct: 11 });
  await desk.on(on(25));
  await desk.work('Citra', 'rec_execute', { id: m.rent });
  await desk.on(on(26));
  const { systemStock } = (await desk.work('Citra', 'opn_system_stock', { warehouseId: w.warehouses.main, date: on(26) })).items.find((i: { itemId: string }) => i.itemId === bekatul.id);
  const draft = await desk.work('Citra', 'opn_draft_create', { date: on(26), warehouseId: w.warehouses.main, items: [{ itemId: bekatul.id, expectedSystemStock: Number(systemStock), actualStock: 795, reason: COUNT_REASON }] });
  await desk.work('Citra', 'opn_draft_post', { id: draft.id, versi: draft.versi });
  // Until mcp/toolPolicy.ts lists the tool as one whose route asks for approval, the count waits once more after the button of AIRA.
  for (const { id } of await m.tx.approvalRequest.findMany({ where: { documentType: 'StockOpname', status: 'Pending', payload: { path: ['draftId'], equals: draft.id } } })) {
    expect(await decideApproval({ requestId: id, action: 'approve', actorUserId: desk.owner.userId })).toMatchObject({ ok: true });
  }
}

/** What the bank says it did this month, written down by hand. */
const STATEMENT = [
  500_000_000, -48_000_000, -60_000_000, 10_000_000, 26_000_000, -250_000, 400_000, -2_000_000, 500_000, -350_000, -12_400_000, 13_875_000, -3_000_000,
];

/** Procedures 9 and 10: every line of the bank finds its entry, then depreciation. */
async function closeMonth({ w, desk }: Month): Promise<void> {
  await desk.on(on(31));
  const session = await desk.work('Citra', 'recon_create', { accountId: w.accounts.cash.id, statementDate: on(31), statementBalance: STATEMENT.reduce((s, v) => s + v, 0) });
  await desk.work('Citra', 'recon_add_items', { id: session.id, items: STATEMENT.map((statementAmount) => ({ statementAmount, statementDate: on(31), statementDesc: 'Mutasi' })) });
  const { items } = await desk.work('Citra', 'recon_suggest', { id: session.id, limit: STATEMENT.length });
  expect(items.map((i: { candidateCount: number }) => i.candidateCount)).toEqual(STATEMENT.map(() => 1));
  for (const { itemId, candidates } of items) await desk.work('Citra', 'recon_match', { id: session.id, itemId, ledgerEntryId: candidates[0].ledgerEntryId });
  const ready = await desk.work('Citra', 'recon_get', { id: session.id });
  expect([Number(ready.difference), ready.unmatchedLedgerEntries]).toEqual([0, []]);
  await desk.work('Citra', 'recon_complete', { id: session.id });
  await desk.work('Citra', 'fa_depreciate_bulk', { month: MONTH });
}

type Check = { id: string; severity: string; status: string; count: number };
const failing = (answer: { checks: Check[] }) => answer.checks.filter((c) => c.status === 'fail').map(({ id, severity, count }) => ({ id, severity, count }));

/** Documents of the fixture month as the daily summaries should have told them: how many, their value, and how many have none to tell. */
async function recorded(tx: Tx, w: MonthCompany): Promise<{ made: ToldPosting[]; cancelled: ToldPosting[] }> {
  const date = { gte: new Date(on(1)), lte: new Date(on(31)) };
  const told = (label: string, values: unknown[]): ToldPosting => ({ label, count: values.length, amount: values.reduce<number>((s, v) => s + Number(v ?? 0), 0), unknown: values.filter((v) => v === null).length });
  const [returns, returnsOut] = [await tx.salesReturn.findMany({ where: { date } }), await tx.purchaseReturn.findMany({ where: { date } })];
  // The credit a return leaves is part of the return.
  const credits = returns.flatMap((r) => r.customerDepositId ?? []);
  const payments = await tx.payment.findMany({ where: { date, id: { notIn: credits }, purchaseReturnCredit: null } });
  expect([...new Set(payments.map((p) => p.paymentType))].sort()).toEqual(['CustomerDeposit', 'Pay', 'Receive']);
  const paid = (type: string) => payments.filter((p) => p.paymentType === type).map((p) => p.amount);
  const journals = async (sourceType: 'MANUAL' | 'RECURRING' | 'CASH_BOOK' | 'DEPRECIATION') => (await tx.journalEntry.findMany({ where: { date, sourceType }, include: { items: true } })).map((j) => j.items.reduce((s, i) => s + Number(i.debit), 0));
  const none = async (count: Promise<number>) => Array.from({ length: await count }, () => null);
  const requests = await tx.paymentRequest.findMany({ where: { typeId: { in: Object.values(w.types) } } });
  const assets = await tx.fixedAsset.findMany({ where: { acquisitionDate: { gte: new Date(`${Y}-01-01`), lte: date.lte } } });
  return {
    made: [
      told('Aset tetap', assets.map((a) => a.acquisitionCost)),
      told('Buku kas', [(await journals('CASH_BOOK')).reduce((s, v) => s + v, 0)]),
      told('Invoice pembelian', (await tx.purchaseInvoice.findMany({ where: { date } })).map((i) => i.grandTotal)),
      told('Invoice penjualan', (await tx.salesInvoice.findMany({ where: { date } })).map((i) => i.grandTotal)),
      told('Jurnal', await journals('MANUAL')),
      told('Jurnal berulang', await journals('RECURRING')),
      told('Pemakaian uang muka Customer', (await tx.customerDepositApplication.findMany({ where: { appliedAt: { gte: date.gte, lt: new Date(`${Y}-04-01`) } } })).map((a) => a.appliedAmount)),
      told('Pembayaran ke Supplier', paid('Pay')),
      told('Pembayaran Pengajuan Pembayaran', requests.filter((r) => r.paidAt).map((r) => r.totalAmount)),
      told('Penerimaan barang (STT)', await none(tx.goodsReceipt.count({ where: { date } }))),
      told('Penerimaan dari Customer', paid('Receive')),
      told('Pertanggungjawaban Pengajuan Pembayaran', requests.filter((r) => r.settlementRealized).map((r) => r.settlementRealized)),
      told('Penyusutan', [(await journals('DEPRECIATION')).reduce((s, v) => s + v, 0)]),
      told('Produksi', await none(tx.productionRun.count({ where: { date } }))),
      told('Retur pembelian', returnsOut.map((r) => Number(r.apReducedAmount) + Number(r.accrualReducedAmount) + Number(r.creditCreatedAmount))),
      told('Retur penjualan', returns.map((r) => r.totalReturn)),
      told('Stok opname', await none(tx.stockOpname.count({ where: { date } }))),
      told('Surat Jalan', await none(tx.deliveryOrder.count({ where: { date } }))),
      told('Transfer stok', await none(tx.stockTransfer.count({ where: { date } }))),
      told('Uang muka dari Customer', paid('CustomerDeposit')),
    ],
    cancelled: [told('Pembayaran ke Supplier', payments.filter((p) => p.status === 'Cancelled').map((p) => p.amount))],
  };
}

/** The lines of every summary of the month added up per kind. */
function addUp(desk: MonthDesk, title: string): ToldPosting[] {
  const sums = new Map<string, ToldPosting>();
  for (const { message } of desk.summaries) {
    for (const t of toldPostings(message, title)) {
      const s = sums.get(t.label) ?? { label: t.label, count: 0, amount: 0, unknown: 0 };
      sums.set(t.label, { label: t.label, count: s.count + t.count, amount: s.amount + t.amount, unknown: s.unknown + t.unknown });
    }
  }
  return [...sums.values()].sort((a, b) => a.label.localeCompare(b.label));
}
const byLabel = (rows: ToldPosting[]) => [...rows].sort((a, b) => a.label.localeCompare(b.label));

/** The audit trail names the agent behind every write, and nobody else as one. */
async function assertAudited(tx: Tx, desk: MonthDesk): Promise<void> {
  await vi.waitFor(async () => {
    for (const [who, tools] of desk.used) {
      const rows = await tx.auditLog.findMany({ where: { userId: desk.people[who].userId, via: 'mcp' } });
      const named = new Set(rows.map((r) => (r.viaMeta as { tool: string }).tool).filter((tool) => getTool(tool)?.risk !== 'read'));
      expect([...named].sort(), who).toEqual([...tools].sort());
      expect(rows.every((r) => (r.viaMeta as { token: string }).token === TOKEN), who).toBe(true);
    }
  }, { timeout: 5_000 });
  expect(await tx.auditLog.count({ where: { userId: desk.owner.userId, via: 'mcp' } })).toBe(0);
}

d('One month of a small company, only through /mcp', () => {
  it('weeks 1-3 Langsung without a button of AIRA, week 4 Standar with one per step; books, registers, stock and daily summaries agree', () => inRollback(state, async (tx) => {
    const w = await createMonthCompany(tx, Y);
    const desk = await MonthDesk.open(mcp, tx, on(1), TOKEN);
    const lastDay = `${Y}-12-31`;
    const before = await registerDifferences(tx, lastDay, REGISTERS);
    const old = failing(await desk.work('Budi', 'fy_month_check', { month: MONTH })); // what the database brings along
    const month = await start(tx, w, desk);

    await direct(month);
    expect(await desk.requests('Ani')).toEqual([]);
    expect(await desk.requests('Dodi')).toEqual([]);
    expect(await desk.requests('Budi')).toEqual(['PurchaseInvoice', 'ProductionRun', 'SalesReturn', 'PurchaseReturn']);
    await withButtons(month);
    await closeMonth(month);
    expect(await desk.requests('Citra')).toEqual([
      'ai_tool:gr_create', 'PurchaseInvoice', 'ai_tool:pay_record', 'ai_tool:so_generate_do', 'ai_tool:si_create', 'ai_tool:pay_record',
      'ai_tool:rec_execute', 'ai_tool:opn_draft_post', 'StockOpname', 'ai_tool:recon_complete', 'ai_tool:fa_depreciate_bulk',
    ]);
    expect(await desk.requests('Budi')).toHaveLength(4);

    await desk.on(`${Y}-04-01`);
    const checked = await desk.work('Citra', 'fy_month_check', { month: MONTH });
    expect({ ended: checked.ended, failing: failing(checked) }).toEqual({ ended: true, failing: old });
    const profit = await desk.work('Citra', 'rpt_profit_loss', { startDate: on(1), endDate: on(31) });
    // Sales 47,300,000 and sacks 400,000; rice at 9,760 a kg less 2,400,000 conversion taken up; expenses 5,900,000.
    expect(Number(profit.netProfit)).toBe(47_700_000 - (3_910 * 9_760 + 5 * 2_000 - 2_400_000) - 5_900_000);
    expect((await desk.work('Citra', 'doc_pdf_get', { docType: 'report_profit_loss', docId: `${on(1)}..${on(31)}` })).url).toContain('/api/files/');
    await desk.work('Ani', 'period_lock_set', { lockDate: on(31) });
    const late = await desk.ask('Budi', 'je_create', { date: on(31), narration: 'Terlambat', items: [{ accountId: w.accounts.expense.id, debit: 1_000, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: 1_000 }] });
    expect(late.body).toMatchObject({ ok: false, details: { code: 'PERIOD_LOCKED' } });

    await desk.on(`${Y}-04-03`);
    const { made, cancelled } = await recorded(tx, w);
    expect(addUp(desk, 'DIPOSTING')).toEqual(byLabel(made));
    expect(addUp(desk, 'DIBATALKAN')).toEqual(byLabel(cancelled));
    expect(desk.summaries.map((s) => s.day)).toEqual([...[2, 3, 4, 5, 9, 11, 13, 16, 17, 18, 19, 20, 23, 24, 25, 26, 31].map(on), `${Y}-04-01`]);
    for (const { day, message } of desk.summaries) expect(message, day).not.toMatch(/HASIL BELUM PASTI|MUNGKIN TERCATAT DOBEL|TIDAK DIKETAHUI APAKAH|MENUNGGU PERSETUJUAN DOKUMEN/);

    const goods = [month.gabah, month.beras, month.bekatul].map((g) => g.id);
    const stock = new Map((await tx.inventoryItem.findMany({ where: { id: { in: goods } } })).map((i) => [i.id, Number(i.currentStock)]));
    expect(goods.map((id) => stock.get(id))).toEqual([3_500, 1_090, 795]);
    await assertLedgerInvariant(tx, goods, { warehouses: true });
    await assertArApClean(tx, [month.supplier, month.customer]);
    await assertReportsAgree(tx, { day: lastDay, fyStart: `${Y}-01-01`, agingParties: [month.supplier, month.customer] });
    await assertRegistersMatchGl(tx, lastDay, { registers: REGISTERS, before });
    await assertAudited(tx, desk);
    expect(await tx.airaSwitch.count()).toBe(0);
  }, LIMIT_MS), LIMIT_MS + 30_000);
});
