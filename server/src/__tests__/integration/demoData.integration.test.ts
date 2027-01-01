/**
 * Demo data end to end: generate through the real HTTP handlers, check the books, then delete and
 * check that only settings and pre-existing masters remain. The delete runs with the audit_trail
 * append-only trigger active: only the demo's audit rows go.
 *
 * Starts the full app (src/index.ts) on a free port. Needs DATABASE_URL pointing at a database with
 * NO business data (exclusive mode) and DEMO_DATA_IT=1, so it never runs against a dev database by
 * accident. Example:
 *   DEMO_DATA_IT=1 DATABASE_URL=postgresql://.../entaris_demo_test npm run test:integration -- demoData
 */
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = Boolean(process.env.DATABASE_URL) && process.env.DEMO_DATA_IT === '1';
const d = enabled ? describe : describe.skip;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

d('demo data (exclusive mode)', () => {
  let prisma: typeof import('../../lib/prisma').prisma;
  let admin: { id: string; role: string };

  beforeAll(async () => {
    process.env.JWT_SECRET ||= 'integration-test-jwt-secret-0123456789abcdef';
    process.env.PORT = String(await freePort());
    ({ prisma } = await import('../../lib/prisma'));
    const { findNonEmptyDataTables } = await import('../../services/demoData/guard');
    const busy = await findNonEmptyDataTables();
    if (busy.length) throw new Error(`Test database must have no business data; found rows in: ${busy.join(', ')}`);
    await import('../../index');
    for (let i = 0; i < 50; i++) {
      const ok = await fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => r.ok).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    // The built-in roles are seeded after listen, in the background; the demo needs them (staff requester).
    await (await import('../../services/rbacSeed')).rbacSeedSettled();
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, select: { id: true, role: true } });
    admin = user;
  }, 60_000);

  afterAll(async () => {
    const { wipeDemoData } = await import('../../services/demoData/wipe');
    if (await prisma.demoDataBatch.findFirst()) await wipeDemoData();
  });

  it('generates every demo module with balanced books', async () => {
    const { runBatch } = await import('../../services/demoData/runner');
    const { createDemoApi } = await import('../../services/demoData/api');
    const batch = await prisma.demoDataBatch.create({ data: { createdBy: admin.id } });
    await runBatch(batch.id, admin, createDemoApi());

    const done = await prisma.demoDataBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(done.error).toBeNull();
    expect(done.status).toBe('done');

    const totals = await prisma.accountingLedgerEntry.aggregate({ where: { isCancelled: false }, _sum: { debit: true, credit: true } });
    expect(Number(totals._sum.debit)).toBeCloseTo(Number(totals._sum.credit), 2);

    const counts = await Promise.all([
      prisma.inquiry.count(),
      prisma.quotation.count(),
      prisma.salesOrder.count(),
      prisma.deliveryOrder.count(),
      prisma.salesInvoice.count(),
      prisma.salesReturn.count(),
      prisma.purchaseOrder.count(),
      prisma.goodsReceipt.count(),
      prisma.purchaseInvoice.count(),
      prisma.payment.count(),
      prisma.productionRun.count(),
      prisma.stockTransfer.count(),
      prisma.stockOpname.count(),
      prisma.fixedAsset.count(),
      prisma.depreciationEntry.count({ where: { isPosted: true } }),
      prisma.paymentRequest.count(),
      prisma.cashBookDraft.count(),
      prisma.bankReconciliation.count(),
      prisma.projectGuarantee.count(),
      prisma.recurringTemplate.count(),
      prisma.gaAsset.count(),
      prisma.gaVehicleFuelLog.count(),
      prisma.gaVehicleInspection.count(),
      prisma.gaWorkOrder.count(),
      prisma.gaMaterialRequest.count(),
      prisma.gaDocument.count(),
      prisma.chatSession.count(),
    ]);
    for (const c of counts) expect(c).toBeGreaterThan(0);
    expect(await prisma.auditLog.count({ where: { via: 'demo' } })).toBeGreaterThan(0);
    expect(await prisma.inventoryStock.count({ where: { currentStock: { lt: 0 } } })).toBe(0);
  }, 300_000);

  it('closes its last finished month, which accrues the goods delivered in it and billed in the next', async () => {
    const { createDemoApi } = await import('../../services/demoData/api');
    const api = createDemoApi();
    const now = new Date();
    const day = (d: number) => new Date(Date.UTC(now.getFullYear(), now.getMonth(), d)).toISOString().slice(0, 10);
    const [monthEnd, firstOfNext] = [day(0), day(1)];
    await api.put(admin, '/period-lock', { lockDate: monthEnd });
    try {
      const unbilled = await prisma.account.findFirstOrThrow({ where: { systemAccountMappings: { some: { role: 'UNBILLED_RECEIVABLE' } } } });
      const rows = await prisma.accountingLedgerEntry.findMany({ where: { accountId: unbilled.id, isCancelled: false }, orderBy: { date: 'asc' } });
      const { businessDayOf } = await import('../../utils/businessDate');
      const onDay = (d: string) => rows.filter((r) => businessDayOf(r.date) === d).reduce((sum, r) => sum + Number(r.debit) - Number(r.credit), 0);
      // 40 Pcs gula at 19.000 and 40 Pcs tepung at 14.000.
      expect(onDay(monthEnd)).toBeGreaterThanOrEqual(1_320_000);
      expect(onDay(firstOfNext)).toBe(-onDay(monthEnd));
    } finally {
      await api.put(admin, '/period-lock', { lockDate: null, reason: 'Uji data demo selesai' });
    }
  }, 120_000);

  it('deletes everything it created and leaves settings intact', async () => {
    const { wipeDemoData } = await import('../../services/demoData/wipe');
    const { findNonEmptyDataTables } = await import('../../services/demoData/guard');
    const { purgeAuditRows } = await import('../helpers/auditPurge');
    const usersBefore = await prisma.user.count();
    const accountsBefore = await prisma.account.count();
    // A non-demo audit row: the append-only trigger (E7-R11) lets the wipe delete only via='demo' rows.
    const kept = await prisma.auditLog.create({
      data: { userId: admin.id, action: 'CREATE', entityType: 'it-demo-wipe-keep', entityId: `${Date.now()}` },
    });

    // Follow-ups logged on the demo's Inquiries and Customers while trying the app out.
    const { createDemoApi } = await import('../../services/demoData/api');
    const inquiry = await prisma.inquiry.findFirstOrThrow({ where: { partyId: { not: null } } });
    const crm = createDemoApi();
    await crm.post(admin, '/crm/activities', { inquiryId: inquiry.id, type: 'Telepon', summary: 'Tanya rencana order' });
    await crm.post(admin, '/crm/activities', { partyId: inquiry.partyId, type: 'Kunjungan', summary: 'Kunjungan ke gudang' });
    expect(await prisma.crmActivity.count()).toBe(2);

    // The demo's opening balances go with it, so does the cut-over date they fixed (E2-R11).
    await prisma.companySettings.updateMany({ where: { slug: 'default' }, data: { cutoverDate: new Date('2026-01-01') } });
    try {
      await wipeDemoData();
      expect((await prisma.companySettings.findFirst({ where: { slug: 'default' } }))?.cutoverDate ?? null).toBeNull();
      expect(await prisma.auditLog.findUnique({ where: { id: kept.id } })).not.toBeNull();
    } finally {
      await purgeAuditRows(prisma, { id: kept.id });
    }

    expect(await findNonEmptyDataTables()).toEqual([]);
    expect(await prisma.crmActivity.count()).toBe(0);
    expect(await prisma.party.count({ where: { isDummy: true } })).toBe(0);
    expect(await prisma.demoDataBatch.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { via: 'demo' } })).toBe(0);
    expect(await prisma.user.count()).toBe(usersBefore);
    expect(await prisma.account.count()).toBe(accountsBefore);
    const nonZero = await prisma.account.count({ where: { NOT: { balance: 0 } } });
    expect(nonZero).toBe(0);
  }, 120_000);
});
