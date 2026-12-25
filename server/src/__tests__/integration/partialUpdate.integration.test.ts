/**
 * Integration test: an edit that sends one field changes that field only. Zod keeps the defaults of a
 * create schema inside partial(), so these routes used to write them back over the stored values.
 * Rolled back.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { tag } from '../helpers/gaBillFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import documentsRouter from '../../routes/ga/documents';
import gaInventoryRouter from '../../routes/ga/inventory';
import masterRouter from '../../routes/ga/master';
import vehicleRouter from '../../routes/ga/vehicle';
import machinesRouter from '../../routes/inventory/machines';
import processesRouter from '../../routes/inventory/productionProcesses';
import partiesRouter from '../../routes/parties';
import paymentRequestTypesRouter from '../../routes/paymentRequestTypes';
import serviceItemsRouter from '../../routes/serviceItems';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const ROLLBACK = new Error('rollback');

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    state.tx = tx;
    try { await fn(tx); } finally { state.tx = null; }
    throw ROLLBACK;
  }, { timeout: 30_000 }).catch((e) => { if (e !== ROLLBACK) throw e; });
}

interface Row { id: string }
interface Case {
  router: Router;
  method: 'put' | 'patch';
  path: string;
  create: (tx: Tx, t: string) => Promise<Row>;
  read: (tx: Tx, id: string) => Promise<object>;
  /** The one field sent; default a new name. */
  body?: Record<string, unknown>;
  /** Fields the route requires beside it, sent with their stored values. */
  required?: string[];
}

const branch = (tx: Tx, t: string) => tx.gaBranch.create({ data: { code: `B-${t}`, name: 'Cabang', address: 'Jl. Uji 1', isActive: false } });
const docType = (tx: Tx, t: string) => tx.gaDocumentType.create({ data: { code: `T-${t}`, name: 'Izin', category: 'Legal', isActive: false, customFieldsSchema: { a: 1 } } });
const assetCategory = (tx: Tx, t: string) => tx.gaAssetCategory.create({ data: { code: `C-${t}`, name: 'Kategori', isActive: false } });
const asset = async (tx: Tx, t: string, picUserId?: string) => tx.gaAsset.create({
  data: { code: `A-${t}`, name: 'Mobil', categoryId: (await assetCategory(tx, t)).id, branchId: (await branch(tx, t)).id, picUserId },
});

const expenseAccount = (tx: Tx, t: string) => tx.account.create({
  data: { accountNumber: `6.99.${t}`, name: `Biaya ${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
});
const requestType = async (tx: Tx, t: string) => tx.paymentRequestType.create({
  data: {
    code: `P-${t}`.toUpperCase(), name: 'Jenis', kind: 'OTHER', description: 'Keterangan', defaultExpenseAccountId: (await expenseAccount(tx, t)).id,
    requiresAttachment: true, requiresSettlement: true, isActive: false, sortOrder: 7,
  },
});

const CASES: Record<string, Case> = {
  'GA branch': { router: masterRouter, method: 'put', path: '/branches/:id', create: branch, read: (tx, id) => tx.gaBranch.findUniqueOrThrow({ where: { id } }) },
  'GA cost center': {
    router: masterRouter, method: 'put', path: '/cost-centers/:id',
    create: async (tx, t) => tx.gaCostCenter.create({ data: { code: `CC-${t}`, name: 'CC', branchId: (await branch(tx, t)).id, isActive: false } }),
    read: (tx, id) => tx.gaCostCenter.findUniqueOrThrow({ where: { id } }),
  },
  'GA asset category': { router: masterRouter, method: 'put', path: '/asset-categories/:id', create: assetCategory, read: (tx, id) => tx.gaAssetCategory.findUniqueOrThrow({ where: { id } }) },
  'GA document type': { router: masterRouter, method: 'put', path: '/document-types/:id', create: docType, read: (tx, id) => tx.gaDocumentType.findUniqueOrThrow({ where: { id } }) },
  'GA document': {
    router: documentsRouter, method: 'put', path: '/:id', body: { title: 'Baru' },
    create: async (tx, t) => tx.gaDocument.create({
      data: {
        code: `D-${t}`, title: 'Izin usaha', typeId: (await docType(tx, t)).id, assetId: (await asset(tx, t)).id, issuedBy: 'Dinas', issuedNumber: '12/2026',
        effectiveDate: new Date('2026-01-01'), expiryDate: new Date('2027-01-01'), status: 'ARCHIVED', createdBy: await adminId(tx),
      },
    }),
    read: (tx, id) => tx.gaDocument.findUniqueOrThrow({ where: { id } }),
  },
  'GA inventory item': {
    router: gaInventoryRouter, method: 'put', path: '/items/:id',
    create: async (tx, t) => tx.gaInventoryItem.create({
      data: {
        sku: `S-${t}`, name: 'Filter', uom: 'pcs', minStock: 7, isActive: false,
        categoryId: (await tx.gaInventoryCategory.create({ data: { code: `IC-${t}`, name: 'Suku cadang', type: 'SPAREPART' } })).id,
      },
    }),
    read: (tx, id) => tx.gaInventoryItem.findUniqueOrThrow({ where: { id } }),
  },
  Party: {
    router: partiesRouter, method: 'put', path: '/:id',
    create: (tx, t) => tx.party.create({ data: { name: `PT ${t}`, partyType: 'Customer', isWapu: true, taxId: '01.234', isActive: false } }),
    read: (tx, id) => tx.party.findUniqueOrThrow({ where: { id } }),
  },
  'Payment request type': {
    router: paymentRequestTypesRouter, method: 'put', path: '/:id', required: ['code', 'kind'], create: requestType,
    read: (tx, id) => tx.paymentRequestType.findUniqueOrThrow({ where: { id } }),
  },
  Machine: {
    router: machinesRouter, method: 'put', path: '/:id',
    create: (tx, t) => tx.machine.create({ data: { code: `M-${t}`, name: 'Mesin', unit: 'ton', isActive: false } }),
    read: (tx, id) => tx.machine.findUniqueOrThrow({ where: { id } }),
  },
  'Production process': {
    router: processesRouter, method: 'put', path: '/:id',
    create: (tx, t) => tx.productionProcess.create({ data: { name: `Proses ${t}`, sortOrder: 9, isActive: false } }),
    read: (tx, id) => tx.productionProcess.findUniqueOrThrow({ where: { id } }),
  },
  'Service item': {
    router: serviceItemsRouter, method: 'patch', path: '/:id',
    create: async (tx, t) => tx.serviceItem.create({
      data: { code: `J-${t}`, name: 'Angkut', unit: 'Rit', isActive: false, accountId: (await tx.account.findFirstOrThrow({ where: { rootType: 'REVENUE', isGroup: false } })).id },
    }),
    read: (tx, id) => tx.serviceItem.findUniqueOrThrow({ where: { id } }),
  },
};

const adminId = async (tx: Tx) => (await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } })).id;
const withoutStamp = (row: object) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'updatedAt'));

d('an edit that sends one field', () => {
  it.each(Object.entries(CASES))('%s: every other field keeps its value', async (_name, { router, method, path, create, read, body, required = [] }) => {
    await inRollback(async (tx) => {
      const t = tag();
      const { id } = await create(tx, t);
      const before = withoutStamp(await read(tx, id));
      const stored = Object.fromEntries(Object.entries(before).filter(([key]) => required.includes(key)));
      const sent = { ...stored, ...(body ?? { name: `Baru ${t}` }) };
      const res = await callRoute(router, method, path, { userId: await adminId(tx), params: { id }, body: sent });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(withoutStamp(await read(tx, id))).toEqual({ ...before, ...sent });
    });
  });

  it('GA document and document type: null still clears a field', async () => {
    await inRollback(async (tx) => {
      const { id } = await CASES['GA document'].create(tx, tag());
      const cleared = { assetId: null, issuedBy: null, issuedNumber: null, effectiveDate: null, expiryDate: null };
      const res = await callRoute(documentsRouter, 'put', '/:id', { params: { id }, body: cleared });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const doc = await tx.gaDocument.findUniqueOrThrow({ where: { id } });
      expect(doc).toMatchObject({ ...cleared, title: 'Izin usaha', status: 'ARCHIVED' });
      await callRoute(masterRouter, 'put', '/document-types/:id', { params: { id: doc.typeId }, body: { category: null } });
      expect(await tx.gaDocumentType.findUniqueOrThrow({ where: { id: doc.typeId } })).toMatchObject({ category: null, isActive: false });
    });
  });

  it('payment request type: null clears the description and the default account, and nothing else', async () => {
    await inRollback(async (tx) => {
      const { id, code, name, kind } = await requestType(tx, tag());
      const cleared = { description: null, defaultExpenseAccountId: null };
      const res = await callRoute(paymentRequestTypesRouter, 'put', '/:id', { params: { id }, body: { code, name, kind, ...cleared } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await tx.paymentRequestType.findUniqueOrThrow({ where: { id } }))
        .toMatchObject({ ...cleared, requiresAttachment: true, requiresSettlement: true, isActive: false, sortOrder: 7 });
    });
  });

  it('payment request type: the rules read the stored values of what is not sent', async () => {
    await inRollback(async (tx) => {
      const { id, code, name, defaultExpenseAccountId } = await requestType(tx, tag());
      const put = (body: object) => callRoute(paymentRequestTypesRouter, 'put', '/:id', { params: { id }, body: { code, name, kind: 'OTHER', ...body } });
      expect((await put({ requiresSettlement: false })).body).toMatchObject({ requiresSettlement: false });
      expect((await put({ kind: 'TRAVEL' })).body).toMatchObject({ requiresSettlement: true });
      expect((await put({ kind: 'TRAVEL', requiresSettlement: false })).body).toMatchObject({ code: 'ADVANCE_TYPE_NEEDS_SETTLEMENT' });
      await tx.account.update({ where: { id: defaultExpenseAccountId! }, data: { isActive: false } });
      expect((await put({ isActive: true })).status).toBe(400);
      expect((await put({ isActive: true, defaultExpenseAccountId: null })).body).toMatchObject({ isActive: true, defaultExpenseAccountId: null });
    });
  });

  it('vehicle driver: an empty request keeps the driver, null removes it', async () => {
    await inRollback(async (tx) => {
      const driver = await adminId(tx);
      const { id } = await asset(tx, tag(), driver);
      const assign = async (body: object) => (await callRoute(vehicleRouter, 'patch', '/assets/:id/driver', { params: { id }, body })).body.picUserId;
      expect(await assign({})).toBe(driver);
      expect(await assign({ picUserId: null })).toBeNull();
    });
  });
});
