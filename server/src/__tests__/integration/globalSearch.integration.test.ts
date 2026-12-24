/**
 * Integration test: GET /api/search (PR-13.S2, plan step 13 §4), used by the command palette and by
 * the AIRA tool search_global.
 *
 * Fixture year 2630, inside rollback transactions; nothing is posted.
 * - The limit is shared by the record types: ten matching contacts do not hide the one invoice.
 * - A record whose number is exactly the query comes first, also when newer records contain it.
 * - Each built-in role finds exactly the types whose own list it may open. The gates are read from
 *   index.ts and the rows from the list handlers, so a gate that changes there fails here.
 * - Payment requests follow the tabs of their list: a requester does not find somebody else's.
 * - Cancelled documents are marked, and `limit` holds for every value a caller can send.
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type PaymentType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Router } from 'express';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { DEFAULT_MATRIX } from '../../constants/modules';
import { can, invalidatePermissionCache } from '../../services/permissionService';
import { PR_SCOPES } from '../../services/paymentRequestRules';
import searchRouter from '../../routes/search';
import coaRouter from '../../routes/coa';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import goodsReceiptsRouter from '../../routes/goodsReceipts';
import itemsRouter from '../../routes/inventory/items';
import journalsRouter from '../../routes/journals';
import partiesRouter from '../../routes/parties';
import paymentRequestsRouter from '../../routes/paymentRequests';
import paymentsRouter from '../../routes/payments';
import purchaseRouter from '../../routes/purchase';
import purchaseOrdersRouter from '../../routes/purchaseOrders';
import purchaseReturnsRouter from '../../routes/purchaseReturns';
import quotationsRouter from '../../routes/quotations';
import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import salesReturnsRouter from '../../routes/salesReturns';

const Y = 2630;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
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

interface Actor { userId: string; role: string }

interface World {
  tx: Tx;
  token: string;
  admin: Actor;
  requester: Actor;
  /** Parties of the documents; their names do not contain the token. */
  customerId: string;
  supplierId: string;
  /** Source documents of the returns. */
  salesInvoiceId: string;
  purchaseInvoiceId: string;
  cashAccountId: string;
  fiscalYearId: string;
  requestTypeId: string;
}

async function superAdmin(tx: Tx): Promise<Actor> {
  const user = await createCapUser(tx, []);
  await tx.role.update({ where: { key: user.role }, data: { isSuperAdmin: true } });
  invalidatePermissionCache();
  return user;
}

const at = (day: string) => new Date(`${Y}-${day}T00:00:00.000Z`);

async function inWorld(fn: (w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        const token = `GS${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
        const [admin, requester] = [await superAdmin(tx), await createCapUser(tx, [])];
        const fy = await createFiscalYear(tx, { year: Y });
        const customer = await tx.party.create({ data: { name: 'IT Customer pencarian', partyType: 'Customer' } });
        const supplier = await tx.party.create({ data: { name: 'IT Supplier pencarian', partyType: 'Supplier' } });
        const cash = await tx.account.create({
          data: { accountNumber: `1.1.${Y}`, name: 'IT kas pencarian', accountType: 'ASSET', rootType: 'ASSET' },
        });
        const type = await tx.paymentRequestType.create({ data: { code: `IT-${token}`, name: 'IT', kind: 'OTHER' } });
        const source = {
          invoiceNumber: `IT-SUMBER-${Y}`, date: at('01-02'), grandTotal: 0, outstanding: 0,
          fiscalYearId: fy.id, createdBy: admin.userId,
        };
        const sale = await tx.salesInvoice.create({ data: { ...source, partyId: customer.id } });
        const bill = await tx.purchaseInvoice.create({ data: { ...source, partyId: supplier.id } });
        await fn({
          tx, token, admin, requester, customerId: customer.id, supplierId: supplier.id,
          salesInvoiceId: sale.id, purchaseInvoiceId: bill.id, cashAccountId: cash.id, fiscalYearId: fy.id, requestTypeId: type.id,
        });
      } finally {
        state.tx = null;
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

interface MakeOptions { day?: string; cancelled?: boolean; notes?: string }
type Make = (w: World, number: string, opts?: MakeOptions) => Promise<{ id: string }>;

const base = (w: World, o: MakeOptions = {}) => ({
  date: at(o.day ?? '03-10'), notes: o.notes ?? null, fiscalYearId: w.fiscalYearId, createdBy: w.admin.userId,
});
const status = (o: MakeOptions = {}) => (o.cancelled ? 'Cancelled' as const : 'Submitted' as const);

/** Creates one record of a search result type with this number (a party: this name). */
const MAKE: Record<string, Make> = {
  party: ({ tx }, name) => tx.party.create({ data: { name, partyType: 'Customer' } }),
  account: ({ tx }, accountNumber) =>
    tx.account.create({ data: { accountNumber, name: 'IT akun', accountType: 'ASSET', rootType: 'ASSET' } }),
  item: ({ tx }, code) => tx.inventoryItem.create({ data: { code, name: 'IT barang', unit: 'kg' } }),
  sales: (w, invoiceNumber, o) => w.tx.salesInvoice.create({
    data: { ...base(w, o), invoiceNumber, status: status(o), partyId: w.customerId, grandTotal: 0, outstanding: 0 },
  }),
  purchase: (w, invoiceNumber, o) => w.tx.purchaseInvoice.create({
    data: { ...base(w, o), invoiceNumber, status: status(o), partyId: w.supplierId, grandTotal: 0, outstanding: 0 },
  }),
  payment: (w, paymentNumber, o) => w.tx.payment.create({
    data: {
      ...base(w, o), paymentNumber, status: status(o), partyId: w.customerId, accountId: w.cashAccountId,
      paymentType: 'Receive' as PaymentType, amount: 0,
    },
  }),
  journal: (w, entryNumber, o) => {
    const { notes, ...rest } = base(w, o);
    return w.tx.journalEntry.create({ data: { ...rest, entryNumber, narration: notes, status: status(o) } });
  },
  sales_order: (w, soNumber, o) => w.tx.salesOrder.create({
    data: { ...base(w, o), soNumber, status: status(o), partyId: w.customerId, subtotal: 0, grandTotal: 0 },
  }),
  delivery_order: (w, doNumber, o) => w.tx.deliveryOrder.create({
    data: { ...base(w, o), doNumber, status: status(o), partyId: w.customerId },
  }),
  quotation: (w, quotationNumber, o) => w.tx.quotation.create({
    data: {
      ...base(w, o), quotationNumber, status: o?.cancelled ? 'Cancelled' : 'Sent', validUntil: at('12-31'),
      partyId: w.customerId, subtotal: 0, grandTotal: 0,
    },
  }),
  sales_return: (w, returnNumber, o) => w.tx.salesReturn.create({
    data: {
      ...base(w, o), returnNumber, status: status(o), partyId: w.customerId, salesInvoiceId: w.salesInvoiceId,
      subtotal: 0, totalReturn: 0,
    },
  }),
  purchase_order: (w, poNumber, o) => w.tx.purchaseOrder.create({
    data: { ...base(w, o), poNumber, status: status(o), partyId: w.supplierId },
  }),
  goods_receipt: (w, sttNumber, o) => w.tx.goodsReceipt.create({
    data: { ...base(w, o), sttNumber, status: status(o), partyId: w.supplierId },
  }),
  purchase_return: (w, returnNumber, o) => w.tx.purchaseReturn.create({
    data: { ...base(w, o), returnNumber, status: status(o), partyId: w.supplierId, purchaseInvoiceId: w.purchaseInvoiceId },
  }),
  payment_request: (w, number, o) => w.tx.paymentRequest.create({
    data: {
      number, requesterId: w.requester.userId, typeId: w.requestTypeId, payeeName: 'IT penerima',
      purpose: o?.notes ?? 'IT keperluan', status: o?.cancelled ? 'CANCELLED' : 'SUBMITTED',
      createdAt: at(o?.day ?? '03-10'),
    },
  }),
};
const TYPES = Object.keys(MAKE);
const DOCUMENT_TYPES = TYPES.filter((t) => !['party', 'account', 'item'].includes(t));

interface Hit { type: string; id: string; title: string; subtitle: string | null; url: string; cancelled: boolean }

async function search(actor: Actor, q: string, limit?: string): Promise<Hit[]> {
  const res = await callRoute(searchRouter, 'get', '/', { ...actor, query: limit === undefined ? { q } : { q, limit } });
  expect(res.status).toBe(200);
  expect(Array.isArray(res.body)).toBe(true);
  return res.body as Hit[];
}

const countOf = (hits: Hit[], type: string) => hits.filter((h) => h.type === type).length;

async function makeMany(w: World, type: string, count: number, prefix: string, opts?: MakeOptions) {
  for (let i = 0; i < count; i++) await MAKE[type](w, `${prefix}${String(i).padStart(2, '0')}`, opts);
}

d('global search (GET /api/search)', () => {
  it('shows the one matching invoice next to ten matching contacts', async () => {
    await inWorld(async (w) => {
      await makeMany(w, 'party', 10, `PT ${w.token} `);
      const invoice = await MAKE.sales(w, `SI-${w.token}`);
      const hits = await search(w.admin, w.token);
      expect(hits).toHaveLength(10);
      expect(hits.filter((h) => h.type === 'sales').map((h) => h.id)).toEqual([invoice.id]);
      expect(countOf(hits, 'party')).toBe(9);
    });
  });

  it('gives the share a type does not use to the types with more matches', async () => {
    await inWorld(async (w) => {
      await makeMany(w, 'party', 12, `PT ${w.token} `);
      await makeMany(w, 'journal', 12, `JV-${w.token}-`);
      await makeMany(w, 'purchase_order', 2, `PO-${w.token}-`);
      const hits = await search(w.admin, w.token, '12');
      expect(hits).toHaveLength(12);
      expect([countOf(hits, 'party'), countOf(hits, 'journal'), countOf(hits, 'purchase_order')]).toEqual([5, 5, 2]);
      // Rows of one type stay together.
      expect(hits.map((h) => h.type)).toEqual([
        ...Array(5).fill('party'), ...Array(5).fill('journal'), ...Array(2).fill('purchase_order'),
      ]);
    });
  });

  it('puts the record with exactly this number first, also below newer records that contain it', async () => {
    await inWorld(async (w) => {
      await makeMany(w, 'party', 8, `PT ${w.token}_`);
      for (const type of TYPES.filter((t) => t !== 'party')) {
        // An underscore is a LIKE wildcard: it must match itself only.
        const number = `${w.token}_${type.toUpperCase()}`;
        await makeMany(w, type, 6, `0${number}`, { day: '06-01' });
        const target = await MAKE[type](w, number, { day: '01-05' });
        await MAKE[type](w, `${w.token}X${type.toUpperCase()}`, { day: '06-02' });
        const hits = await search(w.admin, number.toLowerCase(), '4');
        expect({ type, first: hits[0]?.id }).toEqual({ type, first: target.id });
        expect(hits).toHaveLength(4);
        expect(hits.some((h) => h.title.includes(`${w.token}X`))).toBe(false);
      }
    });
  });

  it('marks cancelled documents of every type', async () => {
    await inWorld(async (w) => {
      for (const type of DOCUMENT_TYPES) {
        const live = await MAKE[type](w, `${type}-${w.token}-A`);
        const cancelled = await MAKE[type](w, `${type}-${w.token}-B`, { cancelled: true });
        const hits = await search(w.admin, `${type}-${w.token}`);
        expect({ type, hits: new Map(hits.map((h) => [h.id, h.cancelled])) })
          .toEqual({ type, hits: new Map([[live.id, false], [cancelled.id, true]]) });
      }
      const party = await MAKE.party(w, `PT ${w.token}`);
      expect((await search(w.admin, `PT ${w.token}`)).find((h) => h.id === party.id)?.cancelled).toBe(false);
    });
  });

  it('keeps to the limit for every value a caller can send', async () => {
    await inWorld(async (w) => {
      for (const type of TYPES) await makeMany(w, type, 2, `${type}-${w.token}-`);
      for (const [limit, expected] of [['1', 1], ['4', 4], ['15', 15], ['20', 20], ['500', 20], ['2.7', 2], ['-5', 1], ['x', 10], ['0', 10]] as const) {
        expect({ limit, rows: (await search(w.admin, w.token, limit)).length }).toEqual({ limit, rows: expected });
      }
      // The palette asks for 15: one of each type.
      expect(new Set((await search(w.admin, w.token, '15')).map((h) => h.type))).toEqual(new Set(TYPES));
      expect(await search(w.admin, 'x')).toEqual([]);
    });
  });

  it('leaves out backfilled receipts, as the receipt list does', async () => {
    await inWorld(async (w) => {
      const legacy = await MAKE.goods_receipt(w, `STT-${w.token}`);
      expect(await search(w.admin, w.token)).toHaveLength(1);
      await w.tx.goodsReceipt.update({ where: { id: legacy.id }, data: { isLegacyBackfill: true } });
      expect(await search(w.admin, w.token)).toEqual([]);
    });
  });
});

// ---- rights: search against the list each type comes from ----

interface ListSource { mount: string; router: Router; path?: string; query?: Record<string, string> }

const LISTS: Record<string, ListSource> = {
  party: { mount: '/api/parties', router: partiesRouter, query: { page: '1' } },
  account: { mount: '/api/coa', router: coaRouter, path: '/flat' },
  item: { mount: '/api/inventory/items', router: itemsRouter },
  sales: { mount: '/api/sales/invoices', router: salesRouter },
  purchase: { mount: '/api/purchase/invoices', router: purchaseRouter },
  payment: { mount: '/api/payments', router: paymentsRouter },
  journal: { mount: '/api/journals', router: journalsRouter },
  sales_order: { mount: '/api/sales-orders', router: salesOrdersRouter },
  delivery_order: { mount: '/api/delivery-orders', router: deliveryOrdersRouter },
  quotation: { mount: '/api/quotations', router: quotationsRouter },
  sales_return: { mount: '/api/sales-returns', router: salesReturnsRouter },
  purchase_order: { mount: '/api/purchase-orders', router: purchaseOrdersRouter },
  goods_receipt: { mount: '/api/goods-receipts', router: goodsReceiptsRouter },
  purchase_return: { mount: '/api/purchase/returns', router: purchaseReturnsRouter },
  payment_request: { mount: '/api/payment-requests', router: paymentRequestsRouter },
};

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../../', file), 'utf8');

/** The gate in front of a list: the module a GET needs, or null when every signed-in user may read it. */
function listGate(mount: string): string | null {
  const inventory = mount.startsWith('/api/inventory/');
  const source = inventory ? read('routes/inventory/index.ts') : read('index.ts');
  const prefix = inventory ? `router.use('${mount.replace('/api/inventory', '')}', ` : `app.use('${mount}', `;
  const line = source.split('\n').find((l) => l.startsWith(prefix));
  if (!line) throw new Error(`no mount line for ${mount}`);
  const gate = /^(requirePerm|requireWrite)\('(\w+)'\)/.exec(line.slice(prefix.length));
  if (!gate && !/^\w+(Router|Routes)\)/.test(line.slice(prefix.length))) throw new Error(`unknown gate: ${line}`);
  return gate?.[1] === 'requirePerm' ? gate[2] : null;
}

/** Ids of fixture rows the actor gets from the type's own list; the payment request list has one per tab. */
async function listedIds(type: string, actor: Actor, token: string): Promise<string[]> {
  const { mount, router, path: route = '/', query } = LISTS[type];
  const gate = listGate(mount);
  if (gate && !(await can(actor.role, gate, 'view'))) return [];
  const scopes = type === 'payment_request' ? PR_SCOPES.map((scope) => ({ scope })) : [{}];
  const ids = new Set<string>();
  for (const scope of scopes) {
    const res = await callRoute(router, 'get', route, { ...actor, query: { limit: '200', search: token, ...query, ...scope } });
    if (res.status === 403) continue;
    expect(res.status).toBe(200);
    const rows = (Array.isArray(res.body) ? res.body : res.body.data) as Array<{ id: string }>;
    // Lists without a search field return other rows too.
    rows.filter((r) => JSON.stringify(r).includes(token)).forEach((r) => ids.add(r.id));
  }
  return [...ids];
}

d('global search follows the rights of each list', () => {
  const ROLES = ['Admin', ...Object.keys(DEFAULT_MATRIX), 'no rights'];

  it.each(ROLES)('%s finds what its own lists show, for every type', async (name) => {
    await inWorld(async (w) => {
      const actor = name === 'Admin' ? w.admin : await createCapUser(w.tx, [], { perms: DEFAULT_MATRIX[name] ?? {} });
      const made = new Map<string, string>();
      for (const type of TYPES) made.set(type, (await MAKE[type](w, `${type}-${w.token}`)).id);

      const hits = await search(actor, w.token, '20');
      const rows = [];
      for (const type of TYPES) {
        rows.push({ type, listed: await listedIds(type, actor, w.token), found: hits.filter((h) => h.type === type).map((h) => h.id) });
      }
      expect(rows.map(({ type, found }) => ({ type, ids: found }))).toEqual(rows.map(({ type, listed }) => ({ type, ids: listed })));

      // Not an empty comparison: Admin finds all, a role without rights only the lists open to everyone.
      const types = rows.filter((r) => r.found.length > 0).map((r) => r.type);
      if (name === 'Admin') expect(types).toEqual(TYPES);
      if (name === 'no rights') expect(types).toEqual(['party', 'account', 'item']);
      if (name === 'Admin') expect(rows.every((r) => r.found[0] === made.get(r.type))).toBe(true);
    });
  });

  it('shows a payment request to its requester, to who decides it, and to finance', async () => {
    await inWorld(async (w) => {
      const other = await createCapUser(w.tx, []);
      const supervisor = await createCapUser(w.tx, []);
      const finance = await createCapUser(w.tx, [], { perms: { payment_request: 'edit' } });
      const request = await MAKE.payment_request(w, `PR-${w.token}`);
      await w.tx.paymentRequest.update({ where: { id: request.id }, data: { supervisorId: supervisor.userId } });

      for (const actor of [w.requester, supervisor, finance, w.admin]) {
        const hits = await search(actor, w.token);
        expect(hits.map((h) => [h.type, h.id, h.url])).toEqual([['payment_request', request.id, `/payment-requests/${request.id}`]]);
      }
      expect(await search(other, w.token)).toEqual([]);
      // Also not by its exact number.
      expect(await search(other, `PR-${w.token}`)).toEqual([]);
    });
  });
});
