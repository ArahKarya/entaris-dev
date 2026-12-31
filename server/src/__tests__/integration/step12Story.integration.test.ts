/**
 * End of step 12 (PLAN section 4), checked by an outside reviewer on the real seeded chart of accounts and the
 * real fiscal years 2026 and 2027.
 *
 * Whole story, once for a PKP company, once Non PKP and once with the status empty (an upgraded book):
 * purchases with the three input VAT treatments, production, notes of every type and a warehouse transfer,
 * partial billing, the month-end accrual over November and December, returns before and after billing,
 * closing a rest, a stock count, an asset, the month lock, closing 2026, reopening, a correction, closing again.
 * After every step: debit = credit, inventory GL = value book, AR and AP = their documents, 1.2.6 = the open
 * accrual pairs, tax report = ledger, and the checks of the year-close checklist that say the same.
 * Each step runs in a savepoint; a step that throws is recorded and the story goes on, so one run shows every
 * break. Rollback transaction: nothing is kept.
 *
 * Parallel: an Invoice, a return, the close of a rest, the accrual job and the month lock on one note at once,
 * on committed rows of fiscal years 2694 and 2695 that the test deletes again.
 */
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, inSavepoint, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import '../../services/closeCheckPlugins';
import { prisma as appPrisma } from '../../lib/prisma';
import fiscalYearsRouter from '../../routes/fiscalYears';
import fixedAssetsRouter from '../../routes/fixedAssets';
import periodLockRouter from '../../routes/periodLock';
import stockOpnameRouter from '../../routes/stockOpname';
import { dueDepreciationIds, postDepreciationEntriesInTx } from '../../services/assets/fixedAssetPosting';
import { closeDeliveryRestInTx } from '../../services/deliveryClose';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { runCloseChecklist } from '../../services/fiscalYearClose';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { assertLedgerInvariant as findLedgerDrifts } from '../../services/inventory/inventoryLedger';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { postJournal } from '../../services/ledger/postJournal';
import { setPeriodLockInTx } from '../../services/periodLock';
import { accrueForLock } from '../../services/periodLockAccrual';
import { submitProductionRunInTx } from '../../services/productionRunSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { runRevenueAccrualJob } from '../../services/revenueAccrualJob';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { submitStockTransferInTx } from '../../services/stockTransfer';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { vatLedgerDifferences, vatReport } from '../../services/vat/vatReport';
import { isDeadlock } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import { ensureAdminRole } from '../helpers/adminRole';
import { inRollback } from '../helpers/mcpHarness';
import { createFiscalYear, ensureOpenYear } from '../helpers/periodFixture';
import { createCostStandard } from '../helpers/productionFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { seedStock } from '../helpers/inventoryFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const TIMEOUT = 600_000;
const Y = 2026;
const NEXT = 2027;

type Regime = 'PKP' | 'NON_PKP' | null;
const tag = () => randomUUID().slice(0, 8).toUpperCase();
const n = (v: Decimal.Value | null | undefined) => new Decimal(v?.toString() ?? 0);

/** Moves only Date, to 10:00 WIB of `day`. */
const clock = (day: string) => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T10:00:00.000+07:00`) });
};

interface World {
  tx: Tx; regime: Regime; userId: string; role: string; fy: { id: string }; nextFy: { id: string };
  whA: string; whB: string; customer: string; supplier: string;
  gkp: { id: string; name: string }; beras: { id: string; name: string }; bekatul: { id: string; name: string };
  cash: string; expense: string; konversi: Awaited<ReturnType<typeof createCostStandard>>;
}

async function buildWorld(tx: Tx, regime: Regime): Promise<World> {
  await ensureAdminRole(tx);
  const fy = await ensureOpenYear(tx, Y);
  const nextFy = await ensureOpenYear(tx, NEXT);
  await tx.periodLock.updateMany({ data: { lockDate: null } });
  await tx.companySettings.updateMany({
    data: {
      taxStatus: regime, pkpSince: regime === 'PKP' ? new Date('2020-01-01') : null, pkpUntil: null,
      defaultVatPct: regime === null ? null : 11, sharedVatCreditPct: regime === 'PKP' ? 60 : null,
      deliveryAccrualFrom: new Date(`${Y}-01-01`),
    },
  });
  const admin = await createCapUser(tx, [], { superAdmin: true });
  const t = tag();
  const [whA, whB] = [await tx.warehouse.create({ data: { code: `ST-A-${t}`, name: `Story A ${t}` } }), await tx.warehouse.create({ data: { code: `ST-B-${t}`, name: `Story B ${t}` } })];
  const customer = await tx.party.create({ data: { name: `Story Customer ${t}`, partyType: 'Customer', isActive: true } });
  const supplier = await tx.party.create({ data: { name: `Story Supplier ${t}`, partyType: 'Supplier', isActive: true } });
  const raw = (await tx.account.findFirstOrThrow({ where: { accountNumber: '1.4.1' } })).id;
  const finished = (await tx.account.findFirstOrThrow({ where: { accountNumber: '1.4.2' } })).id;
  const status = regime === null ? null : 'TAXABLE';
  const item = (code: string, accountId: string) => tx.inventoryItem.create({
    data: { code: `ST-${code}-${t}`, name: `${code} ${t}`, unit: 'kg', isActive: true, accountId, vatStatus: status },
    select: { id: true, name: true },
  });
  const cash = (await tx.account.findFirstOrThrow({ where: { accountNumber: '1.1.5' } })).id;
  const expense = (await tx.account.findFirstOrThrow({ where: { accountNumber: '6.11' } })).id;
  systemAccounts.invalidateCache();
  return {
    tx, regime, userId: admin.userId, role: admin.role, fy, nextFy, whA: whA.id, whB: whB.id, customer: customer.id, supplier: supplier.id,
    gkp: await item('GKP', raw), beras: await item('BERAS', finished), bekatul: await item('BEKATUL', finished), cash, expense,
    konversi: await createCostStandard(tx, { name: `Konversi ${t}`, basis: 'InputQty', rate: 300 }),
  };
}

// ---------------------------------------------------------------------------------------------- the books

async function balanceOf(tx: Tx, accountIds: readonly string[], upTo?: string): Promise<Decimal> {
  const rows = await tx.accountingLedgerEntry.findMany({ where: { accountId: { in: [...accountIds] }, isCancelled: false }, select: { date: true, debit: true, credit: true } });
  return rows.filter((r) => !upTo || businessDay(r.date) <= upTo).reduce((s, r) => s.plus(n(r.debit)).minus(n(r.credit)), new Decimal(0));
}

const monthEndOf = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/** Every invariant of PLAN 4 that is broken now, as text. */
async function brokenBooks(w: World, today: string): Promise<string[]> {
  const { tx } = w;
  const out: string[] = [];
  // 1. debit = credit, in the ledger and per journal.
  const all = await tx.accountingLedgerEntry.aggregate({ where: { isCancelled: false }, _sum: { debit: true, credit: true } });
  if (!n(all._sum.debit).eq(n(all._sum.credit))) out.push(`ledger debit ${all._sum.debit} != credit ${all._sum.credit}`);
  const journals = await tx.journalItem.groupBy({ by: ['journalEntryId'], where: { journalEntry: { status: 'Submitted' } }, _sum: { debit: true, credit: true } });
  for (const j of journals) if (!n(j._sum.debit).eq(n(j._sum.credit))) out.push(`journal ${j.journalEntryId} unbalanced`);
  // 2. inventory GL = value book, per inventory account.
  const items = await tx.inventoryItem.groupBy({ by: ['accountId'], _sum: { stockValue: true } });
  for (const g of items) {
    if (!g.accountId) continue;
    const gl = await balanceOf(tx, [g.accountId]);
    if (!gl.eq(n(g._sum.stockValue))) out.push(`inventory account ${g.accountId}: GL ${gl.toFixed(2)} != book ${n(g._sum.stockValue).toFixed(2)}`);
  }
  const drifts = await findLedgerDrifts(tx, [w.gkp.id, w.beras.id, w.bekatul.id]);
  for (const drift of drifts.filter((x) => !x.reportOnly)) out.push(`value ledger ${drift.code} ${drift.kind}: ${drift.actual} vs ${drift.expected}`);
  // 3. AR and AP = documents (no payments in the story, so the open documents are the whole subledger).
  const ar = (await systemAccounts.getAccounts('AR')).map((a) => a.id);
  const ap = (await systemAccounts.getAccounts('AP')).map((a) => a.id);
  const si = await tx.salesInvoice.aggregate({ where: { status: { notIn: ['Draft', 'Cancelled'] } }, _sum: { outstanding: true } });
  const pi = await tx.purchaseInvoice.aggregate({ where: { status: { notIn: ['Draft', 'Cancelled'] } }, _sum: { outstanding: true } });
  const [arGl, apGl] = [await balanceOf(tx, ar), (await balanceOf(tx, ap)).negated()];
  if (!arGl.eq(n(si._sum.outstanding))) out.push(`AR GL ${arGl.toFixed(2)} != open Invoices ${n(si._sum.outstanding).toFixed(2)}`);
  if (!apGl.eq(n(pi._sum.outstanding))) out.push(`AP GL ${apGl.toFixed(2)} != open Purchase Invoices ${n(pi._sum.outstanding).toFixed(2)}`);
  // 4. 1.2.6 = open accrual pairs at every month end, and nothing left once reversed.
  const unbilled = (await systemAccounts.getAccounts('UNBILLED_RECEIVABLE')).map((a) => a.id);
  const pairs = await tx.deliveryAccrual.findMany({ where: { status: 'Active' }, select: { month: true, net: true, vat: true } });
  for (const month of [`${Y}-10`, `${Y}-11`, `${Y}-12`, `${NEXT}-01`]) {
    const end = monthEndOf(month);
    if (end > today) continue;
    const open = pairs.filter((p) => p.month.toISOString().slice(0, 7) === month).reduce((s, p) => s.plus(n(p.net)).plus(n(p.vat)), new Decimal(0));
    const gl = await balanceOf(tx, unbilled, end);
    if (!gl.eq(open)) out.push(`1.2.6 at ${end}: GL ${gl.toFixed(2)} != open pairs ${open.toFixed(2)}`);
  }
  const allPairsReversed = await balanceOf(tx, unbilled);
  const lastPair = pairs.map((p) => p.month.toISOString().slice(0, 7)).sort().pop();
  if (lastPair && monthEndOf(lastPair) < today && !allPairsReversed.isZero()) out.push(`1.2.6 after the reversals: ${allPairsReversed.toFixed(2)}, expected 0`);
  // 5. tax report = ledger, every month of both years.
  const range = { gte: new Date(`${Y}-01-01T00:00:00+07:00`), lt: new Date(`${NEXT + 1}-01-01T00:00:00+07:00`) };
  for (const diff of await vatLedgerDifferences(tx, { startDay: `${Y}-01-01`, range })) out.push(`tax report ${diff.month} ${diff.side}: report - ledger = ${diff.difference.toFixed(2)}`);
  // The same checks as the year-close checklist of 2026 sees them.
  const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
  const list = await runCloseChecklist(tx, { ...fy, isClosed: false });
  for (const c of list.checks) {
    if (c.status === 'fail' && BOOK_CHECKS.has(c.id)) out.push(`check ${c.id}: ${c.count} (${c.items.slice(0, 3).map((i) => `${i.label ?? i.key} ${i.amount ?? ''}`).join('; ')})`);
  }
  return out;
}

/** Checks of the year close that state one of the five invariants. */
const BOOK_CHECKS = new Set([
  'ledger-balanced', 'ale-vs-journal', 'non-journal-ale-duplicate', 'inventory-vs-gl', 'party-ar', 'party-ap', 'aging-vs-gl', 'party-drift',
  'stored-balance-drift', 'vat-report-vs-ledger', 'purchase-vat-vs-ledger', 'negative-stock', 'asset-gl',
]);

// ---------------------------------------------------------------------------------------------- the story

interface Log { failures: string[]; notes: string[]; checklist: Map<string, string[]> }

async function step(w: World, log: Log, label: string, day: string, fn: () => Promise<unknown>): Promise<void> {
  clock(day);
  try {
    await inSavepoint(w.tx, async () => { await fn(); });
  } catch (e) {
    const err = e as { code?: string; message: string };
    log.failures.push(`[${w.regime ?? 'EMPTY'}] ${label}: threw ${err.code ?? ''} ${err.message.slice(0, 300)}`);
  }
  for (const broken of await brokenBooks(w, day)) log.failures.push(`[${w.regime ?? 'EMPTY'}] after ${label}: ${broken}`);
  const fy = await w.tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
  const list = await runCloseChecklist(w.tx, { ...fy, isClosed: false });
  log.checklist.set(label, list.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}(${c.severity}:${c.count})`));
}

const ok = (r: { status: number; body: unknown }, what: string) => {
  if (r.status >= 300) throw Object.assign(new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`), { code: (r.body as { code?: string })?.code });
  return r.body as Record<string, any>;
};

type Note = NonNullable<Awaited<ReturnType<typeof submitDeliveryOrderInTx>>>;

async function story(w: World, log: Log): Promise<void> {
  const { tx } = w;
  const pkp = w.regime === 'PKP';
  // Not set (an upgraded book): the rate as sent, as v4.2.5 did.
  const tax = w.regime === 'NON_PKP' ? undefined : 11;
  const ctx: { n1?: Note; n2?: Note; n3?: Note; inv1?: { id: string; items: { id: string }[] } } = {};

  const equity = (await tx.account.findFirstOrThrow({ where: { accountNumber: '3.1' } })).id;
  await step(w, log, 'capital', `${Y}-10-01`, () => postJournal(tx, {
    date: new Date(`${Y}-10-01T10:00:00+07:00`), narration: 'Setoran modal', sourceType: 'MANUAL', createdBy: w.userId,
    lines: [{ accountId: w.cash, debit: '5000000000.00', credit: '0' }, { accountId: equity, debit: '0', credit: '5000000000.00' }],
    accountRule: manualJournalRule(true), partyRule: 'off',
  } as Parameters<typeof postJournal>[1]));

  // Three receipts of 1.000 kg paddy at 5.000, each billed with 11% under its own treatment.
  const treatments = ['CREDITABLE', 'NON_CREDITABLE', 'SHARED'] as const;
  for (const treatment of treatments) {
    await step(w, log, `purchase ${treatment}`, `${Y}-10-05`, async () => {
      const stt = await submitGoodsReceiptInTx(tx, {
        date: `${Y}-10-05`, partyId: w.supplier,
        items: [{ inventoryItemId: w.gkp.id, warehouseId: w.whA, itemName: w.gkp.name, quantity: 1_000, unit: 'kg', lockedUnitCost: 5_000 }],
      }, w.userId);
      const line = await tx.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: stt.id } });
      const send = (vatTreatment: (typeof treatments)[number] | undefined) => submitPurchaseInvoiceInTx(tx, {
        date: `${Y}-10-06`, partyId: w.supplier,
        items: [{ itemName: w.gkp.name, quantity: 1_000, unit: 'kg', rate: 5_000, goodsReceiptItemId: line.id, taxPct: 11, ...(vatTreatment ? { vatTreatment } : {}) }],
      } as Parameters<typeof submitPurchaseInvoiceInTx>[1], w.userId);
      if (pkp) return send(treatment);
      // Not PKP or not set: a credit is refused, the tax goes into the cost.
      try {
        await inSavepoint(tx, () => send(treatment));
        if (treatment !== 'NON_CREDITABLE') log.notes.push(`[${w.regime ?? 'EMPTY'}] purchase ${treatment} accepted`);
      } catch (e) {
        log.notes.push(`[${w.regime ?? 'EMPTY'}] purchase ${treatment} refused: ${(e as { code?: string }).code}`);
        await send(undefined);
      }
    });
  }

  await step(w, log, 'production', `${Y}-10-10`, () => submitProductionRunInTx(tx, {
    date: `${Y}-10-10`, warehouseId: w.whA,
    inputs: [{ itemId: w.gkp.id, quantity: 2_000 }],
    outputs: [{ itemId: w.beras.id, quantity: 1_300 }, { itemId: w.bekatul.id, quantity: 200, isByProduct: true, unitPrice: 2_000 }],
    costs: [w.konversi],
  }, w.userId));

  const note = (noteType: string, day: string, qty: number, price?: number) => submitDeliveryOrderInTx(tx, {
    noteType: noteType as never, date: day, partyId: w.customer,
    items: [{ inventoryItemId: w.beras.id, warehouseId: w.whA, itemName: w.beras.name, quantity: qty, unit: 'kg', ...(price ? { price, ...(w.regime === null ? { priceTaxPct: 11 } : {}) } : {}) }],
  }, w.userId);
  await step(w, log, 'sales note 1 (300 kg)', `${Y}-11-20`, async () => { ctx.n1 = (await note('SALES', `${Y}-11-20`, 300, 15_000))!; });
  await step(w, log, 'sales note 2 (200 kg)', `${Y}-11-25`, async () => { ctx.n2 = (await note('SALES', `${Y}-11-25`, 200, 15_000))!; });
  await step(w, log, 'sales note 3 (100 kg)', `${Y}-11-26`, async () => { ctx.n3 = (await note('SALES', `${Y}-11-26`, 100, 15_000))!; });
  for (const type of ['SAMPLE', 'DONATION', 'REPLACEMENT']) await step(w, log, `${type} note`, `${Y}-11-27`, () => note(type, `${Y}-11-27`, 5));
  await step(w, log, 'warehouse transfer', `${Y}-11-27`, () => submitStockTransferInTx(tx, {
    date: `${Y}-11-27`, fromWarehouseId: w.whA, toWarehouseId: w.whB, items: [{ itemId: w.beras.id, quantity: 100 }],
  }, w.userId));
  await step(w, log, 'return before billing (note 2, 50 kg)', `${Y}-11-28`, () => submitSalesReturnInTx(tx, {
    deliveryOrderId: ctx.n2!.id, date: `${Y}-11-28`, reason: 'Karung sobek', buyerNoteNumber: `NR-${tag()}`,
    items: [{ deliveryOrderItemId: ctx.n2!.items[0].id, quantity: 50, restock: true, warehouseId: w.whA }],
  }, w.userId));

  await step(w, log, 'asset (machine 100 jt)', `${Y}-11-15`, async () => {
    const accounts = async (no: string) => (await tx.account.findFirstOrThrow({ where: { accountNumber: no } })).id;
    ok(await callRoute(fixedAssetsRouter, 'post', '/', {
      userId: w.userId, role: w.role,
      body: {
        name: 'Mesin giling', category: 'Mesin', acquisitionDate: `${Y}-11-15`, usefulLifeMonths: 96,
        assetAccountId: await accounts('1.6.4'), depreciationAccountId: await accounts('6.23'), accumulatedDepAccountId: await accounts('1.7.3'),
        acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.cash, purchasePrice: 100_000_000,
        ...(pkp ? { vatPct: 11, vatTreatment: 'SHARED' } : {}),
      },
    }), 'asset');
  });

  // The accrual job on 1 December: November's notes are accrued at 30 November and reversed on 1 December.
  await step(w, log, 'accrual job November', `${Y}-12-01`, async () => {
    const r = await runRevenueAccrualJob(appPrisma);
    log.notes.push(`[${w.regime ?? 'EMPTY'}] job 1 Dec: ${JSON.stringify(r)}`);
  });
  await step(w, log, 'depreciation November', `${Y}-12-01`, async () => {
    const r = await postDepreciationEntriesInTx(tx, { entryIds: await dueDepreciationIds(tx, `${Y}-11`), actorId: w.userId, now: new Date() });
    if (r.posted.length !== 1) throw new Error(`November depreciation posted ${r.posted.length}, skipped ${JSON.stringify(r.skipped)}`);
  });
  await step(w, log, 'lock November', `${Y}-12-03`, async () => {
    ok(await callRoute(periodLockRouter, 'put', '/', { userId: w.userId, role: w.role, body: { lockDate: `${Y}-11-30`, reason: 'Tutup bulan November' } }), 'lock');
  });

  // Partial billing of note 1 (100 of 300) and a return on that Invoice.
  await step(w, log, 'partial Invoice note 1 (100 kg)', `${Y}-12-10`, async () => {
    const inv = await submitSalesInvoiceInTx(tx, {
      date: `${Y}-12-10`, partyId: w.customer,
      items: [{ itemName: w.beras.name, itemType: 'product', inventoryItemId: w.beras.id, deliveryOrderItemId: ctx.n1!.items[0].id, quantity: 100, unit: 'kg', rate: 15_000, taxPct: tax }],
    }, w.userId);
    ctx.inv1 = { id: inv.id, items: await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: inv.id }, select: { id: true } }) };
  });
  await step(w, log, 'return after billing (Invoice 1, 20 kg)', `${Y}-12-12`, () => submitSalesReturnInTx(tx, {
    salesInvoiceId: ctx.inv1!.id, date: `${Y}-12-12`, reason: 'Kualitas', buyerNoteNumber: `NR-${tag()}`,
    items: [{ salesInvoiceItemId: ctx.inv1!.items[0].id, quantity: 20, restock: true, warehouseId: w.whA }],
  }, w.userId));
  await step(w, log, 'stock count (beras A, shortage 10 kg)', `${Y}-12-15`, async () => {
    const stock = await tx.inventoryStock.findFirstOrThrow({ where: { itemId: w.beras.id, warehouseId: w.whA } });
    const system = Number(stock.currentStock);
    ok(await callRoute(stockOpnameRouter, 'post', '/', {
      userId: w.userId, role: w.role,
      body: { date: `${Y}-12-15`, warehouseId: w.whA, items: [{ itemId: w.beras.id, actualStock: system - 10, expectedSystemStock: system, reason: 'Tikus dan karung bocor' }] },
    }), 'count');
  });
  // Note 3: 60 billed, the rest of 40 closed as given up (SHORT), so its VAT is cancelled.
  await step(w, log, 'Invoice note 3 (60 kg)', `${Y}-12-16`, () => submitSalesInvoiceInTx(tx, {
    date: `${Y}-12-16`, partyId: w.customer,
    items: [{ itemName: w.beras.name, itemType: 'product', inventoryItemId: w.beras.id, deliveryOrderItemId: ctx.n3!.items[0].id, quantity: 60, unit: 'kg', rate: 15_000, taxPct: tax }],
  }, w.userId));
  await step(w, log, 'close rest note 3 (40 kg SHORT)', `${Y}-12-17`, () => closeDeliveryRestInTx(tx, {
    deliveryOrderId: ctx.n3!.id, kind: 'SHORT', reason: 'Pelanggan hanya menerima 60 kg', day: `${Y}-12-17`,
  }, w.userId));

  await step(w, log, 'accrual job December', `${NEXT}-01-02`, async () => {
    const r = await runRevenueAccrualJob(appPrisma);
    log.notes.push(`[${w.regime ?? 'EMPTY'}] job 2 Jan: ${JSON.stringify(r)}`);
  });
  await step(w, log, 'depreciation December', `${NEXT}-01-02`, async () => {
    const r = await postDepreciationEntriesInTx(tx, { entryIds: await dueDepreciationIds(tx, `${Y}-12`), actorId: w.userId, now: new Date() });
    if (r.posted.length !== 1) throw new Error(`December depreciation posted ${r.posted.length}, skipped ${JSON.stringify(r.skipped)}`);
  });
  // The rest of note 1 (200) and note 2 (150) billed in January: accrued in 2026, revenue in 2027 only by the reversal.
  await step(w, log, 'Invoice rests in January', `${NEXT}-01-08`, () => submitSalesInvoiceInTx(tx, {
    date: `${NEXT}-01-08`, partyId: w.customer,
    items: [
      { itemName: w.beras.name, itemType: 'product', inventoryItemId: w.beras.id, deliveryOrderItemId: ctx.n1!.items[0].id, quantity: 200, unit: 'kg', rate: 15_000, taxPct: tax },
      { itemName: w.beras.name, itemType: 'product', inventoryItemId: w.beras.id, deliveryOrderItemId: ctx.n2!.items[0].id, quantity: 150, unit: 'kg', rate: 15_000, taxPct: tax },
    ],
  }, w.userId));
  await step(w, log, 'lock December', `${NEXT}-01-10`, async () => {
    ok(await callRoute(periodLockRouter, 'put', '/', { userId: w.userId, role: w.role, body: { lockDate: `${Y}-12-31`, reason: 'Tutup bulan Desember' } }), 'lock');
  });

  const profitOf = async () => (await balanceOf(tx, [(await mappedAccount(tx, 'RETAINED_EARNINGS')).id])).negated();
  const close = async (label: string) => {
    const r = await callRoute(fiscalYearsRouter, 'post', '/:id/close', { params: { id: w.fy.id }, userId: w.userId, role: w.role });
    if (r.status >= 300) {
      const failing = (r.body?.checklist?.checks ?? []).filter((c: { status: string }) => c.status === 'fail')
        .map((c: { id: string; severity: string; items: { label?: string; key: string }[] }) => `${c.id}/${c.severity}: ${c.items.slice(0, 3).map((i) => i.label ?? i.key).join(', ')}`);
      throw new Error(`${label}: HTTP ${r.status} ${r.body?.code ?? r.body?.error} ${failing.join(' | ')}`);
    }
  };
  let firstProfit = new Decimal(0);
  await step(w, log, 'close 2026', `${NEXT}-01-20`, async () => {
    await close('close 2026');
    firstProfit = await profitOf();
    const ar = await balanceOf(tx, (await systemAccounts.getAccounts('UNBILLED_RECEIVABLE')).map((a) => a.id), `${Y}-12-31`);
    log.notes.push(`[${w.regime ?? 'EMPTY'}] closed 2026: retained ${firstProfit.toFixed(2)}, 1.2.6 at 31 Dec ${ar.toFixed(2)}`);
  });
  await step(w, log, 'reopen 2026 from December', `${NEXT}-02-10`, async () => {
    ok(await callRoute(fiscalYearsRouter, 'post', '/:id/reopen', {
      params: { id: w.fy.id }, userId: w.userId, role: w.role, body: { reason: 'Tagihan listrik Desember terlambat', fromDay: `${Y}-12-01` },
    }), 'reopen');
  });
  await step(w, log, 'correction: late bill of 31 December', `${NEXT}-02-11`, () => submitPurchaseInvoiceInTx(tx, {
    date: `${Y}-12-31`, partyId: w.supplier,
    items: [{ itemName: 'Listrik Desember', itemType: 'service', quantity: 1, unit: 'bln', rate: 2_000_000, accountId: w.expense, taxPct: 11, ...(pkp ? { vatTreatment: 'CREDITABLE' } : {}) }],
  } as Parameters<typeof submitPurchaseInvoiceInTx>[1], w.userId));
  await step(w, log, 'close 2026 again', `${NEXT}-02-12`, async () => {
    await close('close again');
    const after = await profitOf();
    const expected = firstProfit.minus(pkp ? 2_000_000 : 2_220_000);
    if (!after.eq(expected)) throw new Error(`retained earnings after the correction ${after.toFixed(2)}, expected ${expected.toFixed(2)}`);
    const closes = await tx.journalEntry.findMany({ where: { fiscalYearId: w.fy.id, sourceType: 'FY_CLOSE' }, orderBy: { createdAt: 'asc' }, select: { entryNumber: true, status: true } });
    if (closes.filter((c) => c.status === 'Submitted').length !== 1) throw new Error(`close journals ${JSON.stringify(closes)}`);
  });

  // What the story must have posted, beside the invariants.
  const notes = await tx.deliveryOrder.findMany({ where: { partyId: w.customer }, select: { doNumber: true, noteType: true, costPostedBy: true, billingStatus: true, cogsJournalId: true } });
  log.notes.push(`[${w.regime ?? 'EMPTY'}] notes: ${notes.map((x) => `${x.noteType}/${x.costPostedBy}/${x.billingStatus}`).join(', ')}`);
  for (const x of notes) if (!x.cogsJournalId) log.failures.push(`[${w.regime ?? 'EMPTY'}] note ${x.doNumber} (${x.noteType}) has no cost journal`);
  const costJournals = await tx.journalEntry.groupBy({ by: ['sourceKey'], where: { sourceKey: { startsWith: 'DELIVERY_COST:' }, status: 'Submitted' }, _count: { _all: true } });
  for (const c of costJournals) if (c._count._all !== 1) log.failures.push(`[${w.regime ?? 'EMPTY'}] ${c.sourceKey}: ${c._count._all} active cost journals`);
  const report = await vatReport(tx, {
    startDay: `${Y}-01-01`, endDay: `${NEXT}-12-31`, range: { gte: new Date(`${Y}-01-01T00:00:00+07:00`), lt: new Date(`${NEXT + 1}-01-01T00:00:00+07:00`) },
  });
  log.notes.push(`[${w.regime ?? 'EMPTY'}] tax report: ${JSON.stringify(report.months.map((m) => [m.month, m.ppnKeluaran, m.ppnMasukan, m.ppnDiBiaya]))}`);
}

d('the whole story of step 12', () => {
  for (const regime of ['PKP', 'NON_PKP', null] as const) {
    it(`${regime ?? 'status empty'}: every step keeps the books in agreement`, async () => {
      const log: Log = { failures: [], notes: [], checklist: new Map() };
      try {
        await inRollback(state, async (tx) => {
          const w = await buildWorld(tx, regime);
          await story(w, log);
        }, TIMEOUT - 10_000);
      } finally {
        vi.useRealTimers();
        systemAccounts.invalidateCache();
      }
      process.stdout.write(`STORY ${regime ?? 'EMPTY'}\n${log.notes.join('\n')}\nchecklist fails per step:\n${[...log.checklist].map(([k, v]) => `  ${k}: ${v.join(' ')}`).join('\n')}\n`);
      expect(log.failures).toEqual([]);
    }, TIMEOUT);
  }
});

// ---------------------------------------------------------------------------------------------- parallel

const PY = 2694;
let prisma: PrismaClient;
let pool: Pool;

d('one note, everything at once', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('an Invoice, a return, the close of a rest, the accrual job and the month lock, five months in a row: no deadlock, nothing posted twice', async () => {
    const db = prisma as unknown as Tx;
    const t = tag();
    const settings = await prisma.companySettings.findFirstOrThrow({ where: { slug: 'default' } });
    const lockBefore = (await prisma.periodLock.findUnique({ where: { id: 1 } }))?.lockDate ?? null;
    const balances = await prisma.account.findMany({ select: { id: true, balance: true } });
    await prisma.companySettings.update({ where: { id: settings.id }, data: { taxStatus: 'PKP', pkpSince: new Date('2020-01-01'), pkpUntil: null, defaultVatPct: 11, deliveryAccrualFrom: new Date(`${PY}-07-01`) } });
    await prisma.periodLock.updateMany({ data: { lockDate: null } });
    const years = [await createFiscalYear(db, { year: PY }), await createFiscalYear(db, { year: PY + 1 })];
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const finished = await prisma.account.findFirstOrThrow({ where: { accountNumber: '1.4.2' } });
    const unbilled = await prisma.account.findFirstOrThrow({ where: { accountNumber: '1.2.6' } });
    const warehouse = await prisma.warehouse.create({ data: { code: `PAR-${t}`, name: `Paralel ${t}` } });
    const customer = await prisma.party.create({ data: { name: `Paralel ${t}`, partyType: 'Customer', isActive: true } });
    const item = await prisma.inventoryItem.create({ data: { code: `PAR-${t}`, name: `beras paralel ${t}`, unit: 'kg', isActive: true, accountId: finished.id, vatStatus: 'TAXABLE' } });
    const report: string[] = [];
    try {
      clock(`${PY}-07-01`);
      await seedStock(db, { itemId: item.id, warehouseId: warehouse.id, qty: 1_000, avg: 1_000, fiscalYearId: years[0].id, userId: user.id, date: `${PY}-07-01` });
      const run = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 60_000, maxWait: 30_000 });
      for (const month of ['07', '08', '09', '10', '11']) {
        const end = monthEndOf(`${PY}-${month}`);
        clock(end);
        const note = (await run((tx) => submitDeliveryOrderInTx(tx, {
          date: `${PY}-${month}-20`, partyId: customer.id, items: [{ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity: 100, unit: 'kg', price: 2_000 }],
        }, user.id)))!;
        const lineId = note.items[0].id;
        // The month is over: the job and the lock may accrue it.
        clock(`${PY}-${String(Number(month) + 1).padStart(2, '0')}-05`);
        const work: Record<string, () => Promise<unknown>> = {
          invoice: () => run((tx) => submitSalesInvoiceInTx(tx, {
            date: end, partyId: customer.id, items: [{ itemName: item.name, itemType: 'product', inventoryItemId: item.id, deliveryOrderItemId: lineId, quantity: 40, unit: 'kg', rate: 2_000, taxPct: 11 }],
          }, user.id)),
          return: () => run((tx) => submitSalesReturnInTx(tx, { deliveryOrderId: note.id, date: end, items: [{ deliveryOrderItemId: lineId, quantity: 10, restock: true, warehouseId: warehouse.id }] }, user.id)),
          closeRest: () => run((tx) => closeDeliveryRestInTx(tx, { deliveryOrderId: note.id, kind: 'SHORT', reason: 'Ditolak pelanggan di lokasi', day: end, lines: [{ deliveryOrderItemId: lineId, quantity: 20 }] }, user.id)),
          job: () => runRevenueAccrualJob(prisma),
          lock: async () => {
            await accrueForLock(prisma, { lockDate: end, userId: user.id });
            return run((tx) => setPeriodLockInTx(tx, { lockDate: end, reason: `Tutup bulan ${month}`, userId: user.id }));
          },
        };
        const results = await Promise.allSettled(Object.values(work).map((f) => f()));
        const outcome = Object.keys(work).map((k, i) => {
          const r = results[i];
          return `${k}=${r.status === 'fulfilled' ? 'ok' : `${(r.reason as { code?: string }).code ?? (isDeadlock(r.reason) ? 'DEADLOCK' : (r.reason as Error).message.slice(0, 80))}`}`;
        });
        expect(results.filter((r) => r.status === 'rejected' && isDeadlock(r.reason)), outcome.join(' ')).toEqual([]);
        // Whatever was refused, run the lock once more so the month is accrued and locked for the next round.
        if (results[4].status === 'rejected') {
          await accrueForLock(prisma, { lockDate: end, userId: user.id });
          await run((tx) => setPeriodLockInTx(tx, { lockDate: end, reason: `Tutup bulan ${month}`, userId: user.id }));
        }
        expect(await prisma.journalEntry.count({ where: { sourceKey: `DELIVERY_COST:${note.id}`, status: 'Submitted' } })).toBe(1);
        const line = await prisma.deliveryOrderItem.findUniqueOrThrow({ where: { id: lineId } });
        const done = n(line.qtyInvoiced).plus(n(line.qtyReturnedUnbilled)).plus(n(line.qtyClosed));
        const pairs = await prisma.deliveryAccrual.findMany({ where: { deliveryOrderId: note.id, status: 'Active' } });
        const rows = await prisma.accountingLedgerEntry.findMany({ where: { accountId: unbilled.id, isCancelled: false, fiscalYearId: { in: years.map((y) => y.id) } } });
        const at = (day: string) => rows.filter((r) => businessDay(r.date) <= day).reduce((sum, r) => sum.plus(n(r.debit)).minus(n(r.credit)), new Decimal(0));
        const open = pairs.reduce((sum, p) => sum.plus(n(p.net)).plus(n(p.vat)), new Decimal(0));
        const left = new Decimal(100).minus(done);
        const entries = await prisma.accountingLedgerEntry.findMany({ where: { accountId: unbilled.id, isCancelled: false, fiscalYearId: { in: years.map((y) => y.id) } }, orderBy: { date: 'asc' } });
        report.push(`${month}: ${outcome.join(' ')} | done ${done} pairs ${pairs.length} open ${open} 1.2.6@${end} ${at(end)}\n   ${entries.map((e) => `${businessDay(e.date)} ${e.referenceType} ${e.description ?? ''} ${n(e.debit).minus(n(e.credit))}`).join('\n   ')}`);
        expect(pairs.length).toBeLessThanOrEqual(1);
        // Notes of earlier rounds are still open, so they are accrued again: 1.2.6 holds every pair of the month.
        const monthPairs = await prisma.deliveryAccrual.findMany({ where: { partyId: customer.id, status: 'Active', month: new Date(`${PY}-${month}-01`) } });
        expect(at(end).toFixed(2), report.at(-1)).toBe(monthPairs.reduce((sum, p) => sum.plus(n(p.net)).plus(n(p.vat)), new Decimal(0)).toFixed(2));
        expect(open.toFixed(2), report.at(-1)).toBe(left.times(2_000).times(1.11).toFixed(2));
        expect(at(`${PY}-12-31`).toFixed(2), report.at(-1)).toBe('0.00');
      }
      const sums = await prisma.accountingLedgerEntry.aggregate({ where: { isCancelled: false, fiscalYearId: { in: years.map((y) => y.id) } }, _sum: { debit: true, credit: true } });
      expect(n(sums._sum.debit).toFixed(2)).toBe(n(sums._sum.credit).toFixed(2));
      const stock = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
      const gl = await prisma.accountingLedgerEntry.aggregate({ where: { isCancelled: false, accountId: finished.id, fiscalYearId: { in: years.map((y) => y.id) } }, _sum: { debit: true, credit: true } });
      // seedStock puts 1.000 kg at 1.000 in the book without a journal.
      expect(n(gl._sum.debit).minus(n(gl._sum.credit)).plus(1_000_000).toFixed(2)).toBe(n(stock.stockValue).toFixed(2));
    } finally {
      process.stdout.write(`PARALLEL\n${report.join('\n')}\n`);
      vi.useRealTimers();
      const where = { fiscalYearId: { in: years.map((y) => y.id) } };
      const noteIds = (await prisma.deliveryOrder.findMany({ where: { partyId: customer.id }, select: { id: true } })).map((x) => x.id);
      await prisma.deliveryAccrual.deleteMany({ where: { deliveryOrderId: { in: noteIds } } });
      await prisma.deliveryRestClosureLine.deleteMany({ where: { closure: { deliveryOrderId: { in: noteIds } } } });
      await prisma.deliveryRestClosure.deleteMany({ where: { deliveryOrderId: { in: noteIds } } });
      await prisma.salesReturnItem.deleteMany({ where: { salesReturn: where } });
      await prisma.salesReturn.deleteMany({ where });
      await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: where } });
      await prisma.deliveryOrder.updateMany({ where, data: { invoiceId: null } });
      await prisma.salesInvoice.deleteMany({ where });
      await prisma.deliveryOrderItem.deleteMany({ where: { deliveryOrder: where } });
      await prisma.deliveryOrder.deleteMany({ where });
      await prisma.accountingLedgerEntry.deleteMany({ where });
      await prisma.stockMovement.deleteMany({ where });
      await prisma.journalItem.deleteMany({ where: { journalEntry: where } });
      await prisma.journalEntry.deleteMany({ where });
      await prisma.inventoryStock.deleteMany({ where: { itemId: item.id } });
      await prisma.inventoryItem.delete({ where: { id: item.id } });
      await prisma.warehouse.delete({ where: { id: warehouse.id } });
      await prisma.party.delete({ where: { id: customer.id } });
      await prisma.fiscalYear.deleteMany({ where: { id: { in: years.map((y) => y.id) } } });
      await prisma.periodLockLog.deleteMany({ where: { newDate: { gte: new Date(`${PY}-01-01`) } } });
      await prisma.periodLock.updateMany({ data: { lockDate: lockBefore } });
      const { taxStatus, pkpSince, pkpUntil, defaultVatPct, deliveryAccrualFrom } = settings;
      await prisma.companySettings.update({ where: { id: settings.id }, data: { taxStatus, pkpSince, pkpUntil, defaultVatPct, deliveryAccrualFrom } });
      for (const { id, balance } of balances) await prisma.account.updateMany({ where: { id, balance: { not: balance } }, data: { balance } });
    }
  }, 300_000);
});
