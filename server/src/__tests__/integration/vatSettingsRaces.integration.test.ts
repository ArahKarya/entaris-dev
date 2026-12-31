/**
 * Integration test: the company's VAT status and the VAT status of items against work in progress (step 12,
 * rule 1). Two connections; the fixtures are committed in fiscal year 2695 and deleted after, the company
 * settings themselves are only changed in transactions that are rolled back.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { setItemVatStatus } from '../../services/inventory/itemVatStatus';
import { companyTaxData, type CompanyTaxInput } from '../../services/vat/companyTaxSettings';
import { assertPeriodOpen } from '../../utils/periodGuard';
import { createFiscalYear } from '../helpers/periodFixture';
import type { Tx } from '../helpers/routeHarness';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2695;
const DAY = new Date(`${Y}-03-10`);
const TAG = `IT-VSR-${Date.now()}`;

let prisma: PrismaClient;
let pool: Pool;
let fyId: string;
let partyId: string;
let userId: string;
let accountId: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  fyId = (await createFiscalYear(prisma, { year: Y })).id;
  partyId = (await prisma.party.create({ data: { name: TAG, partyType: 'Customer' } })).id;
  accountId = (await prisma.account.findFirstOrThrow({ where: { rootType: 'REVENUE', isGroup: false }, select: { id: true } })).id;
  userId = (await prisma.user.findFirstOrThrow({ select: { id: true } })).id;
});
afterAll(async () => {
  if (!hasDb) return;
  await prisma.salesInvoice.deleteMany({ where: { partyId } });
  await prisma.party.delete({ where: { id: partyId } });
  await prisma.fiscalYear.delete({ where: { id: fyId } });
  await prisma.$disconnect();
  await pool.end();
});

class Rollback extends Error {}
const rolledBack = async (fn: (tx: Tx) => Promise<void>) => {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 20_000 }).catch((e: unknown) => {
    if (!(e instanceof Rollback)) throw e;
  });
};
const pkpFrom = (tx: Tx, pkpSince: string) => tx.companySettings.upsert({
  where: { slug: 'default' }, update: { taxStatus: 'PKP', pkpSince: new Date(pkpSince), pkpUntil: null }, create: { slug: 'default', companyName: 'IT', taxStatus: 'PKP', pkpSince: new Date(pkpSince) },
});
/** Saves the settings in a transaction of its own that is rolled back; the error when it is refused. */
const save = async (input: CompanyTaxInput): Promise<unknown> => {
  let answer: unknown = 'saved';
  await rolledBack(async (tx) => {
    await pkpFrom(tx, `${Y}-01-01`);
    answer = await companyTaxData(tx, input, false).then(() => 'saved', (e: unknown) => e);
  });
  return answer;
};
const stillWaiting = (work: Promise<unknown>) => Promise.race([work.then(() => false), new Promise<boolean>((r) => { setTimeout(() => r(true), 700); })]);

d('company tax status against running work', () => {
  it('waits for a posting that already read the old status, and then sees its document', async () => {
    let pending: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      await assertPeriodOpen(tx, { date: DAY }, 'invoice');
      await tx.salesInvoice.create({ data: {
        invoiceNumber: TAG, date: DAY, partyId, status: 'Submitted', grandTotal: 1_110, outstanding: 1_110, fiscalYearId: fyId, createdBy: userId,
        items: { create: [{ itemName: 'Jasa', itemType: 'service', quantity: 1, unit: 'Jasa', rate: 1_000, amount: 1_000, taxPct: 11, accountId }] },
      } });
      pending = save({ pkpSince: `${Y}-04-01` });
      expect(await stillWaiting(pending)).toBe(true);
    }, { timeout: 20_000 });
    expect(await pending).toMatchObject({ code: 'COMPANY_VAT_DOCUMENTS_EXIST', message: expect.stringContaining(TAG) });
  }, 30_000);

  it('two saves at once: the second checks what the first one left', async () => {
    const status: CompanyTaxInput = { taxStatus: 'PKP', pkpSince: `${Y}-01-01` };
    let second: Promise<unknown> | undefined;
    await rolledBack(async (tx) => {
      await companyTaxData(tx, status, false);
      second = rolledBack(async (other) => { await companyTaxData(other, status, false); });
      expect(await stillWaiting(second)).toBe(true);
    });
    await second;
  }, 30_000);

  it('answers PERIOD_BUSY while a fiscal year is being closed', async () => {
    await rolledBack(async (tx) => {
      await tx.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${fyId} FOR UPDATE`;
      expect(await save({ pkpSince: `${Y}-02-01` })).toMatchObject({ code: 'PERIOD_BUSY' });
    });
  }, 30_000);
});

d('VAT status of many items', () => {
  it('locks the items in id order, as a stock posting does', async () => {
    const [first, last] = [randomUUID(), randomUUID()].sort() as [string, string];
    // Stored the other way round, so an update without the lock would start with `last`.
    for (const id of [last, first]) await prisma.inventoryItem.create({ data: { id, code: `${TAG}-${id.slice(0, 8)}`, name: TAG, unit: 'kg' } });
    try {
      let update: Promise<unknown> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM inventory_items WHERE id = ${first} FOR NO KEY UPDATE`;
        update = prisma.$transaction((other) => setItemVatStatus(other, { ids: [last, first], vatStatus: 'EXEMPT' }), { timeout: 20_000 });
        expect(await stillWaiting(update)).toBe(true);
        await tx.$queryRaw`SELECT id FROM inventory_items WHERE id = ${last} FOR NO KEY UPDATE NOWAIT`;
      }, { timeout: 20_000 });
      expect(await update).toEqual({ updated: 2 });
    } finally {
      await prisma.inventoryItem.deleteMany({ where: { id: { in: [first, last] } } });
    }
  }, 30_000);
});
