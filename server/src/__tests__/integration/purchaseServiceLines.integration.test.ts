/**
 * Integration test: purchase invoice lines without goods (E5-R10, PR-7.7a2), through the real STT /
 * PI / revision services and the purchase and approval routes, on a fixture made inside a rollback
 * transaction (helpers/purchaseFlowFixture.ts):
 * - a machine service of 5 jt without STT is booked to its expense account: nothing on Persediaan,
 *   the inventory GL check unchanged;
 * - gabah 100 jt + a service of 5 jt that is not landed cost: the gabah costs 100 jt;
 * - gabah 50 jt + karung (DPP 10 jt, PPN 11%) + hauling 3 jt as landed cost: karung gets 500 rb by
 *   DPP, landed_share is stored, a biayaLain without account joins the spread;
 * - line accounts refused (400): inventory group, inventory control, fixed asset, tax, group, inactive;
 *   a line without account; landed cost and a biayaLain without account on an invoice without STT;
 * - a role without approval.bypass queuing a service line without account is refused before it is
 *   queued, and so is the resubmit;
 * - a revision of an old service line stored on Persediaan goes to 5.11, of a line on an expense
 *   account to that account; a landed-cost line cannot be revised, nor queued for revision.
 * Every scenario ends with assertLedgerInvariant (warehouses included). Fiscal year 2135.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { bookOf } from '../helpers/salesFlowFixture';
import {
  assertApClean, createPurchaseFlowWorld, createPurchaseLineAccount, invoicePayload, journalLinesByRole,
  piServiceLine, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { PI_REVISE_LANDED_LINE, revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import {
  PI_LANDED_COST_NO_RECEIPT, PI_LINE_ACCOUNT_REQUIRED,
} from '../../services/purchaseInvoiceLineAccounts';
import {
  ACCOUNT_CONTROL, ACCOUNT_GROUP, ACCOUNT_INACTIVE, ACCOUNT_ROOT_TYPE, PURCHASE_LINE_INVENTORY,
} from '../../services/ledger/accountGuard';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import { invalidatePermissionCache } from '../../services/permissionService';
import purchaseRouter from '../../routes/purchase';
import approvalsRouter from '../../routes/approvals';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2135;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends PurchaseFlowWorld {
  /** An expense leaf for service lines (PURCHASE_LINE_RULE). */
  expense: { id: string };
  /** A second item, Karung in pcs, on the same inventory account. */
  karung: { id: string; name: string };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = day('03-31');
      invalidatePermissionCache();
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        const expense = await createPurchaseLineAccount(tx);
        const karung = await tx.inventoryItem.create({
          data: { code: `PF-KRG-${Date.now()}`, name: 'Karung PF', unit: 'pcs', isActive: true, accountId: base.accounts.inventory.id },
        });
        const w: World = { ...base, expense, karung: { id: karung.id, name: karung.name } };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id, w.karung.id], { warehouses: true });
      } finally {
        state.tx = null;
        state.today = null;
        vi.useRealTimers();
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);

/** Runs fn in a savepoint, so a refused posting leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT pi_service_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pi_service_refusal');
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
}

/** Σ difference of the inventory GL check over every inventory account (book vs GL). */
async function inventoryGlDifference(tx: Tx): Promise<string> {
  return money((await findInventoryGlDiffs(tx)).total.difference);
}

/** The journal lines of `entryNumber` by account. */
async function journalByAccount(tx: Tx, entryNumber: string) {
  const items = await tx.journalItem.findMany({ where: { journalEntry: { entryNumber } } });
  const out = new Map<string, { debit: string; credit: string }>();
  for (const it of items) {
    const prev = out.get(it.accountId) ?? { debit: '0', credit: '0' };
    out.set(it.accountId, {
      debit: money(new Decimal(prev.debit).plus(it.debit.toString())),
      credit: money(new Decimal(prev.credit).plus(it.credit.toString())),
    });
  }
  return out;
}

const serviceInvoice = (w: World, accountId: string | null, extra: Record<string, unknown> = {}) => ({
  date: day('03-05'), partyId: w.supplierA.id,
  items: [{ ...piServiceLine(accountId ?? '', { itemName: 'Servis mesin giling', rate: 5_000_000 }), accountId }],
  ...extra,
});

d('purchase invoice service lines (E5-R10)', () => {
  it('a machine service of 5 jt without STT is booked to the expense account, nothing to Persediaan', async () => {
    await inWorld(async (tx, w) => {
      const glBefore = await inventoryGlDifference(tx);
      const inventory = await systemAccounts.getAccount('INVENTORY');
      const pi = await submitPurchaseInvoiceInTx(tx, serviceInvoice(w, w.expense.id), w.userId);

      const lines = await journalByAccount(tx, `JV-${pi.invoiceNumber}`);
      expect(lines.get(w.expense.id)).toEqual({ debit: '5000000.00', credit: '0.00' });
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'AP')).credit)).toBe('5000000.00');
      expect(lines.has(inventory.id)).toBe(false);
      expect(lines.has(w.accounts.inventory.id)).toBe(false);
      const [stored] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(stored).toMatchObject({ accountId: w.expense.id, isLandedCost: false, landedShare: null });
      expect(await inventoryGlDifference(tx)).toBe(glBefore);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('gabah 100 jt + a service of 5 jt that is not landed cost: the gabah costs 100 jt', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 10_000, lockedUnitCost: 10_000 }] });
      const payload = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 10_000, rate: 10_000 }] });
      const pi = await submitPurchaseInvoiceInTx(tx, {
        ...payload,
        items: [...payload.items, piServiceLine(w.expense.id, { itemName: 'Servis timbangan', rate: 5_000_000 })],
      }, w.userId);

      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '10000.000', value: '100000000.00' });
      expect(await tx.stockMovement.count({ where: { referenceId: pi.id, movementType: 'Revaluation' } })).toBe(0);
      const lines = await journalByAccount(tx, `JV-${pi.invoiceNumber}`);
      expect(lines.get(w.expense.id)).toEqual({ debit: '5000000.00', credit: '0.00' });
      expect(lines.has(w.accounts.inventory.id)).toBe(false);
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('100000000.00');
      const stored = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(stored.find((l) => l.goodsReceiptItemId)!.landedShare?.toString()).toBe('0');
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('gabah 50 jt + karung DPP 10 jt + hauling 3 jt as landed cost: karung gets 500 rb by DPP', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, {
        day: day('03-02'),
        lines: [
          { qty: 10_000, lockedUnitCost: 5_000 },
          { qty: 1_000, lockedUnitCost: 11_100, itemId: w.karung.id, itemName: w.karung.name, unit: 'pcs' },
        ],
      });
      const gabahLine = stt.lines.find((l) => l.inventoryItemId === w.item.id)!;
      const karungLine = stt.lines.find((l) => l.inventoryItemId === w.karung.id)!;
      const pi = await submitPurchaseInvoiceInTx(tx, {
        date: day('03-05'), partyId: w.supplierA.id,
        items: [
          { itemName: w.item.name, quantity: 10_000, rate: 5_000, goodsReceiptItemId: gabahLine.id },
          // PPN 11% makes the line 11,1 jt, but only its DPP of 10 jt weighs the landed cost.
          { itemName: w.karung.name, quantity: 1_000, rate: 10_000, taxPct: 11, goodsReceiptItemId: karungLine.id },
          piServiceLine(w.expense.id, { itemName: 'Ongkos angkut', rate: 3_000_000, isLandedCost: true }),
        ],
      }, w.userId);

      const stored = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      const share = (gri: string) => stored.find((l) => l.goodsReceiptItemId === gri)!.landedShare?.toString();
      expect(share(gabahLine.id)).toBe('2500000');
      expect(share(karungLine.id)).toBe('500000');
      const hauling = stored.find((l) => !l.goodsReceiptItemId)!;
      expect(hauling).toMatchObject({ isLandedCost: true, landedShare: null });
      // Karung: 11,1 jt + 500 rb − accrual 11,1 jt; gabah: 50 jt + 2,5 jt − 50 jt.
      expect(await bookOf(tx, w.karung.id)).toMatchObject({ value: '11600000.00' });
      expect(await bookOf(tx, w.item.id)).toMatchObject({ value: '52500000.00' });
      const lines = await journalByAccount(tx, `JV-${pi.invoiceNumber}`);
      expect(lines.get(w.accounts.inventory.id)).toEqual({ debit: '3000000.00', credit: '0.00' });
      expect(lines.has(w.expense.id)).toBe(false);
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'AP')).credit)).toBe('64100000.00');
      expect(await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] }).then((r) => money(r.total.difference))).toBe('0.00');
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('a biayaLain without account is spread over the STT lines; with an account it is booked there', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }, { qty: 1_000, lockedUnitCost: 5_000 }] });
      const pooled = await submitPurchaseInvoiceInTx(tx, {
        ...invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }] }),
        biayaLain: 200_000,
      }, w.userId);
      expect((await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pooled.id } })).landedShare?.toString()).toBe('200000');
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pooled.id } })).biayaLainAccountId).toBeNull();

      const booked = await submitPurchaseInvoiceInTx(tx, {
        ...invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[1].id, qty: 1_000, rate: 5_000 }] }),
        biayaLain: -50_000, biayaLainAccountId: w.expense.id,
      }, w.userId);
      expect((await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: booked.id } })).landedShare?.toString()).toBe('0');
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: booked.id } })).biayaLainAccountId).toBe(w.expense.id);
      expect((await journalByAccount(tx, `JV-${booked.invoiceNumber}`)).get(w.expense.id)).toEqual({ debit: '0.00', credit: '50000.00' });
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '2000.000', value: '10200000.00' });
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('refuses line accounts outside PURCHASE_LINE_RULE, a line without account, and landed cost without STT (400)', async () => {
    await inWorld(async (tx, w) => {
      const admin = await createCapUser(tx, ['approval.bypass'], { perms: { purchase_invoice: 'edit' } });
      const leaf = (label: string, rootType: 'ASSET' | 'EXPENSE' | 'LIABILITY', data: Record<string, unknown> = {}) =>
        tx.account.create({ data: { name: `IT-SL ${label}`, accountNumber: `IT-SL-${label}-${Date.now()}`, accountType: rootType, rootType, ...data } });
      // The inventory group: a group holding the INVENTORY role account, with an expense leaf inside.
      const invGroup = await leaf('INVG', 'ASSET', { isGroup: true });
      const invRole = await leaf('INV', 'ASSET', { parentId: invGroup.id });
      await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY' } });
      await tx.systemAccountMapping.create({ data: { role: 'INVENTORY', accountId: invRole.id } });
      const inGroup = await leaf('INVX', 'EXPENSE', { parentId: invGroup.id });
      const fixedAsset = await leaf('FA', 'EXPENSE');
      await tx.systemAccountMapping.create({ data: { role: 'FIXED_ASSET', accountId: fixedAsset.id } });
      const tax = await leaf('PPN', 'EXPENSE');
      await tx.systemAccountMapping.create({ data: { role: 'TAX_INPUT', accountId: tax.id } });
      const group = await leaf('GRP', 'EXPENSE', { isGroup: true });
      const inactive = await leaf('OFF', 'EXPENSE', { isActive: false });
      systemAccounts.invalidateCache();

      const post = (body: unknown) => callRoute(purchaseRouter, 'post', '/', { body, ...admin });
      const cases: Array<[string | null, string]> = [
        [inGroup.id, PURCHASE_LINE_INVENTORY],
        // The Persediaan account itself (an ASSET, refused before its control role is looked at).
        [invRole.id, ACCOUNT_ROOT_TYPE],
        [fixedAsset.id, ACCOUNT_CONTROL],
        [tax.id, ACCOUNT_CONTROL],
        [group.id, ACCOUNT_GROUP],
        [inactive.id, ACCOUNT_INACTIVE],
        [null, PI_LINE_ACCOUNT_REQUIRED],
      ];
      for (const [accountId, code] of cases) {
        const res = await post(serviceInvoice(w, accountId));
        expect({ accountId, status: res.status, code: res.body.code }).toEqual({ accountId, status: 400, code });
      }
      const landedAlone = await post({
        date: day('03-05'), partyId: w.supplierA.id,
        items: [piServiceLine(w.expense.id, { itemName: 'Ongkos angkut', rate: 1_000_000, isLandedCost: true })],
      });
      expect([landedAlone.status, landedAlone.body.code]).toEqual([400, PI_LANDED_COST_NO_RECEIPT]);
      const biayaLainAlone = await post(serviceInvoice(w, w.expense.id, { biayaLain: 25_000 }));
      expect([biayaLainAlone.status, biayaLainAlone.body.code]).toEqual([400, PI_LANDED_COST_NO_RECEIPT]);
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(0);

      // A prepaid expense account (1.5.x, ASSET mapped to PREPAID_EXPENSE) passes.
      const prepaid = await createPurchaseLineAccount(tx, { prepaid: true });
      const ok = await post(serviceInvoice(w, prepaid.id));
      expect(ok.status).toBe(201);
    });
  });

  it('a role without approval.bypass cannot queue or resubmit a service line without account', async () => {
    await inWorld(async (tx, w) => {
      const requester = await createCapUser(tx, []);
      const approver = await createCapUser(tx, ['approval.decide', 'approval.view_all']);

      const missing = await callRoute(purchaseRouter, 'post', '/', { body: serviceInvoice(w, null), ...requester });
      expect([missing.status, missing.body.code]).toEqual([400, PI_LINE_ACCOUNT_REQUIRED]);
      expect(await tx.approvalRequest.count({ where: { requestedBy: requester.userId } })).toBe(0);

      const queued = await callRoute(purchaseRouter, 'post', '/', { body: serviceInvoice(w, w.expense.id), ...requester });
      expect(queued.status).toBe(202);
      const requestId: string = queued.body.request.id;
      const revise = await callRoute(approvalsRouter, 'post', '/requests/:id/request-revision', {
        params: { id: requestId }, body: { notes: 'Cek akun beban' }, ...approver,
      });
      expect(revise.status).toBe(200);
      const resubmit = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: requestId }, body: { payload: serviceInvoice(w, null) }, ...requester,
      });
      expect([resubmit.status, resubmit.body.code]).toEqual([400, PI_LINE_ACCOUNT_REQUIRED]);
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('NeedsRevision');
    });
  });

  it('revisions: an old service line on Persediaan goes to 5.11, one on an expense account there; a landed line is refused', async () => {
    await inWorld(async (tx, w) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${YEAR}-04-10T03:00:00Z`));
      const inventory = await systemAccounts.getAccount('INVENTORY');
      const glBefore = await inventoryGlDifference(tx);
      // An invoice from before 7.7a2: its service line was stored on the INVENTORY account (the row
      // alone, without its journal, so Supplier B's AP is not checked).
      const old = await tx.purchaseInvoice.create({
        data: {
          invoiceNumber: `IT-SL-OLD-${Date.now()}`, date: new Date(day('02-10')), partyId: w.supplierB.id, status: 'Submitted',
          grandTotal: 10_000_000, outstanding: 10_000_000, fiscalYearId: w.fyId, createdBy: w.userId,
          items: { create: [{ itemType: 'service', itemName: 'Jasa lama', quantity: 1, unit: 'ls', rate: 10_000_000, amount: 10_000_000, accountId: inventory.id }] },
        },
        include: { items: true },
      });
      const revised = await revisePurchaseInvoiceInTx(tx, { invoiceId: old.id, lines: [{ itemId: old.items[0].id, newRate: 10_400_000 }], reason: 'Koreksi harga jasa lama' }, w.userId);
      expect(money(revised!.grandTotal.toString())).toBe('10400000.00');
      const oldJe = await tx.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Revisi harga ${old.invoiceNumber} (` } }, include: { items: true } });
      expect(oldJe.items.map((i) => [i.accountId, money(i.debit.toString()), money(i.credit.toString())]).sort()).toEqual([
        [w.accounts.ppv.id, '400000.00', '0.00'],
        [(await systemAccounts.getAccount('AP')).id, '0.00', '400000.00'],
      ].sort());
      expect(oldJe.items.some((i) => i.accountId === inventory.id)).toBe(false);
      expect(await inventoryGlDifference(tx)).toBe(glBefore);

      // A service line posted since 7.7a2 on an expense account: the revision goes there.
      const pi = await submitPurchaseInvoiceInTx(tx, serviceInvoice(w, w.expense.id), w.userId);
      const [line] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      await revisePurchaseInvoiceInTx(tx, { invoiceId: pi.id, lines: [{ itemId: line.id, newRate: 4_800_000 }], reason: 'Diskon servis susulan' }, w.userId);
      const je = await tx.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Revisi harga ${pi.invoiceNumber} (` } }, include: { items: true } });
      const expenseLine = je.items.find((i) => i.accountId === w.expense.id)!;
      expect([money(expenseLine.debit.toString()), money(expenseLine.credit.toString())]).toEqual(['0.00', '200000.00']);
      expect(je.items.some((i) => i.accountId === w.accounts.ppv.id)).toBe(false);

      // A landed-cost line cannot be revised until the allocation table (7.11a).
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
      const landedPi = await submitPurchaseInvoiceInTx(tx, {
        date: day('03-05'), partyId: w.supplierA.id,
        items: [
          { itemName: w.item.name, quantity: 1_000, rate: 5_000, goodsReceiptItemId: stt.lines[0].id },
          piServiceLine(w.expense.id, { itemName: 'Ongkos angkut', rate: 100_000, isLandedCost: true }),
        ],
      }, w.userId);
      const landedLine = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: landedPi.id, isLandedCost: true } });
      const refused = await refusal(tx, () => revisePurchaseInvoiceInTx(tx, {
        invoiceId: landedPi.id, lines: [{ itemId: landedLine.id, newRate: 150_000 }], reason: 'Ongkos angkut naik',
      }, w.userId));
      expect(refused.code).toBe(PI_REVISE_LANDED_LINE);
      // A role without approval.bypass is refused the same way before anything is queued, so an
      // approver never receives a revision bound to fail.
      const requester = await createCapUser(tx, []);
      const queued = await callRoute(purchaseRouter, 'post', '/:id/revise-price', {
        params: { id: landedPi.id }, body: { lines: [{ itemId: landedLine.id, newRate: 150_000 }], reason: 'Ongkos angkut naik' }, ...requester,
      });
      expect([queued.status, queued.body.code]).toEqual([400, PI_REVISE_LANDED_LINE]);
      expect(await tx.approvalRequest.count({ where: { requestedBy: requester.userId } })).toBe(0);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });
});
