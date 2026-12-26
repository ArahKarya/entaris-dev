/**
 * Integration test: hard match rules of a purchase invoice against its STT (E5-R11, PR-7.8a),
 * through the real STT / PI services and the purchase and approval routes, on a fixture made
 * inside a rollback transaction (helpers/purchaseFlowFixture.ts):
 * - STT 10.000 kg, PI 11.000 kg -> 400 PI_QTY_OVER_RECEIPT; the full 10.000 kg posts;
 * - a line from an STT line of gabah sent as beras, into another warehouse or in Ton -> 400 PI_LINE_STT_MISMATCH;
 * - the received weight from the form (10000.1 - 0.3 in floats) is compared as stored (3 decimals);
 * - an invoice with every line at rate 0 still posts its 0 = 0 journal;
 * - an STT line sent without an item next to an STT line with one: the item and warehouse are taken
 *   from the STT, the line is not treated as landed cost, and the journal balances (it used to debit
 *   the line twice, which only the deferred balance trigger caught at COMMIT);
 * - a role without approval.bypass queuing a PI above the STT is refused before it is queued, and a
 *   resubmit above the STT is refused too.
 * Every posting scenario ends with assertLedgerInvariant (warehouses included). Fiscal year 2134.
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
  assertApClean, createPurchaseFlowWorld, createPurchaseLineAccount, invoicePayload, invoiceReceipt, journalLinesByRole,
  piServiceLine, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { PI_LINE_STT_MISMATCH, PI_QTY_OVER_RECEIPT } from '../../services/purchaseInvoiceMatch';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';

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
const YEAR = 2134;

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

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = day('03-31');
      invalidatePermissionCache();
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
      } finally {
        state.tx = null;
        state.today = null;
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
  await tx.$executeRawUnsafe('SAVEPOINT pi_match_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pi_match_refusal');
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
}

/** STT of 10.000 kg at a typed provisional cost of 5.000. */
const receive10t = (tx: Tx, w: PurchaseFlowWorld) =>
  receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 10_000, lockedUnitCost: 5_000 }] });

async function journalOf(tx: Tx, entryNumber: string) {
  const items = await tx.journalItem.findMany({ where: { journalEntry: { entryNumber } } });
  const sum = (k: 'debit' | 'credit') => items.reduce((s, i) => s.plus(i[k].toString()), new Decimal(0));
  return { debit: sum('debit'), credit: sum('credit') };
}

d('purchase invoice hard match rules (E5-R11)', () => {
  it('STT 10.000 kg: PI 11.000 kg is refused, the full 10.000 kg posts', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive10t(tx, w);
      const line = stt.lines[0];
      const over = await refusal(tx, () => invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 11_000, rate: 5_000 }] }));
      expect(over.code).toBe(PI_QTY_OVER_RECEIPT);
      expect(over.message).toContain('10000');
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(0);

      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 5_000 }] });
      expect(money(pi.grandTotal.toString())).toBe('50000000.00');
      const accrual = await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE');
      expect(money(accrual.debit)).toBe('50000000.00');
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('a line from an STT of gabah sent as beras, or into another warehouse, is refused', async () => {
    await inWorld(async (tx, w) => {
      const beras = await tx.inventoryItem.create({
        data: { code: `PF-BRS-${Date.now()}`, name: 'Beras PF', unit: 'Kg', isActive: true, accountId: w.accounts.inventory.id },
      });
      const otherWarehouse = await tx.warehouse.create({ data: { code: `PF-W2-${Date.now()}`, name: 'PF gudang 2' } });
      const stt = await receive10t(tx, w);
      const line = stt.lines[0];

      const item = await refusal(tx, () => invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 5_000, itemId: beras.id }] }));
      expect(item.code).toBe(PI_LINE_STT_MISMATCH);
      expect(item.message).toContain(w.item.name);
      const warehouse = await refusal(tx, () => invoiceReceipt(tx, w, {
        day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 5_000, warehouseId: otherWarehouse.id }],
      }));
      expect(warehouse.code).toBe(PI_LINE_STT_MISMATCH);
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(0);
    });
  });

  it('a line from a 10.000 kg STT sent as 11 Ton is refused; a line without a unit stores the STT unit', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive10t(tx, w);
      const line = stt.lines[0];
      const ton = await refusal(tx, () => invoiceReceipt(tx, w, {
        day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 11, rate: 5_000_000, unit: 'Ton' }],
      }));
      expect(ton.code).toBe(PI_LINE_STT_MISMATCH);
      expect(await tx.purchaseInvoice.count({ where: { partyId: w.supplierA.id } })).toBe(0);

      const payload = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000, rate: 5_000 }] });
      const pi = await submitPurchaseInvoiceInTx(tx, { ...payload, items: payload.items.map((it) => ({ ...it, unit: null })) }, w.userId);
      const [stored] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(stored.unit).toBe(w.item.unit);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('timbangan 10.000,1 - refaksi 0,3 from the form bills a 9.999,8 kg STT line in full', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 9_999.8, lockedUnitCost: 5_000 }] });
      const line = stt.lines[0];
      const payload = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty: 10_000.1, rate: 5_000 }] });
      const pi = await submitPurchaseInvoiceInTx(tx, {
        ...payload, items: payload.items.map((it) => ({ ...it, timbanganTruk: 10_000.1, refaksi: 0.3, timbanganDiterima: 10_000.1 - 0.3 })),
      }, w.userId);
      const [stored] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(stored.quantity.toString()).toBe('9999.8');
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id } })).invoiceId).toBe(pi.id);
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('an invoice whose lines are all at rate 0 still posts (0 = 0 journal), as before', async () => {
    await inWorld(async (tx, w) => {
      const pi = await submitPurchaseInvoiceInTx(tx, {
        date: day('03-05'), partyId: w.supplierA.id,
        items: [piServiceLine((await createPurchaseLineAccount(tx)).id, { itemName: 'Jasa bongkar gratis', unit: 'jasa', rate: 0, taxPct: 0, pphPct: 0 })],
      }, w.userId);
      expect(money(pi.grandTotal.toString())).toBe('0.00');
      const je = await journalOf(tx, `JV-${pi.invoiceNumber}`);
      expect(money(je.debit)).toBe('0.00');
      expect(money(je.credit)).toBe('0.00');
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('an STT line sent without an item takes the STT item and warehouse; the journal balances', async () => {
    await inWorld(async (tx, w) => {
      // 1.000 kg + 2.000 kg at 5.000 (accrual 15.000.000), billed at 5.200: +600.000 to stock.
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }, { qty: 2_000, lockedUnitCost: 5_000 }] });
      const [first, second] = stt.lines;
      const pi = await invoiceReceipt(tx, w, {
        day: day('03-05'),
        lines: [
          { goodsReceiptItemId: first.id, qty: 1_000, rate: 5_200, itemId: null, warehouseId: null },
          { goodsReceiptItemId: second.id, qty: 2_000, rate: 5_200 },
        ],
      });

      const lines = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      const firstLine = lines.find((l) => l.goodsReceiptItemId === first.id)!;
      expect(firstLine).toMatchObject({ inventoryItemId: w.item.id, warehouseId: w.warehouse.id, accountId: w.accounts.inventory.id });

      const je = await journalOf(tx, `JV-${pi.invoiceNumber}`);
      expect(money(je.debit)).toBe('15600000.00');
      expect(money(je.credit)).toBe('15600000.00');
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('15000000.00');
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'AP')).credit)).toBe('15600000.00');
      const revals = await tx.stockMovement.findMany({ where: { referenceId: pi.id, movementType: 'Revaluation' }, orderBy: { valueDelta: 'asc' } });
      expect(revals.map((r) => money(r.valueDelta.toString()))).toEqual(['200000.00', '400000.00']);
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '3000.000', value: '15600000.00' });
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('a role without approval.bypass cannot queue or resubmit a PI above the STT', async () => {
    await inWorld(async (tx, w) => {
      const requester = await createCapUser(tx, []);
      const approver = await createCapUser(tx, ['approval.decide', 'approval.view_all'], { perms: { approvals: 'edit' } });
      const stt = await receive10t(tx, w);
      const line = stt.lines[0];
      const body = (qty: number) => invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: line.id, qty, rate: 5_000 }] });

      const over = await callRoute(purchaseRouter, 'post', '/', { body: body(11_000), ...requester });
      expect(over.status).toBe(400);
      expect(over.body.code).toBe(PI_QTY_OVER_RECEIPT);
      expect(await tx.approvalRequest.count({ where: { requestedBy: requester.userId } })).toBe(0);

      const queued = await callRoute(purchaseRouter, 'post', '/', { body: body(10_000), ...requester });
      expect(queued.status).toBe(202);
      const requestId: string = queued.body.request.id;
      const revise = await callRoute(approvalsRouter, 'post', '/requests/:id/request-revision', {
        params: { id: requestId }, body: { notes: 'Cek qty timbangan' }, ...approver,
      });
      expect(revise.status).toBe(200);
      const resubmit = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: requestId }, body: { payload: body(10_500) }, ...requester,
      });
      expect(resubmit.status).toBe(400);
      expect(resubmit.body.code).toBe(PI_QTY_OVER_RECEIPT);
      const early = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: requestId }, body: { payload: { ...body(10_000), dueDate: day('03-04') } }, ...requester,
      });
      expect(early).toMatchObject({ status: 400, body: { code: 'DATE_ORDER_INVALID' } });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('NeedsRevision');
    });
  });
});

d('due date of a purchase invoice (S14 #28)', () => {
  const REFUSED = { status: 400, body: { code: 'DATE_ORDER_INVALID', error: 'Tanggal jatuh tempo tidak boleh sebelum tanggal Invoice.' } };

  it('is refused before the invoice date: posted directly, sent for approval, and on editing the header', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive10t(tx, w);
      const body = invoicePayload(w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 10_000, rate: 5_000 }] });
      const admin = await createCapUser(tx, ['approval.bypass']);
      const staff = await createCapUser(tx, []);
      for (const user of [admin, staff]) {
        expect(await callRoute(purchaseRouter, 'post', '/', { ...user, body: { ...body, dueDate: day('03-04') } })).toMatchObject(REFUSED);
      }
      expect(await tx.approvalRequest.count({ where: { requestedBy: staff.userId } })).toBe(0);

      const posted = await callRoute(purchaseRouter, 'post', '/', { ...admin, body: { ...body, dueDate: day('03-05') } });
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const id = (posted.body as { id: string }).id;
      const edit = (dueDate: string | null) => callRoute(purchaseRouter, 'put', '/:id', { ...admin, params: { id }, body: { dueDate, notes: 'ubah' } });
      expect(await edit(day('03-01'))).toMatchObject(REFUSED);
      expect((await edit(day('04-05'))).status).toBe(200);

      await tx.purchaseInvoice.update({ where: { id }, data: { dueDate: new Date(day('02-01')) } });
      expect((await edit(day('02-01'))).status).toBe(200);
      expect((await edit(null)).status).toBe(200);
    });
  });
});
