/**
 * Integration test: "Hapus data uji coba" (wipeDemoData) and CRM activities, inside a rollback
 * transaction, plus the database side of the rule that keeps the wipe possible:
 * - no table outside DATA_TABLES has a foreign key to one of them (TRUNCATE without CASCADE refuses
 *   otherwise), read from pg_constraint so keys made only by SQL migrations count too;
 * - activities logged since the demo started go with it, on an Inquiry, on a demo Customer and on
 *   the user's own Customer alike;
 * - an activity logged before the demo started (possible on versions that did not count activities
 *   as existing data) is real data and stays, with its Customer and contact; its follow-up is open
 *   again when it was completed since the demo started;
 * - existing activities block a new demo, and the refusal names them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { createActivityInTx } from '../../services/crm/activities';
import { findNonEmptyDataTables } from '../../services/demoData/guard';
import { DATA_TABLES } from '../../services/demoData/tables';
import { wipeDemoData } from '../../services/demoData/wipe';
import demoDataRouter from '../../routes/settings/demoData';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const DEMO_START = new Date('2026-03-10T03:00:00.000Z');
const BEFORE = new Date('2026-03-01T03:00:00.000Z');
const BETWEEN = new Date('2026-03-05T03:00:00.000Z');
const AFTER = new Date('2026-03-12T03:00:00.000Z');

let prisma: PrismaClient;
let pool: Pool;
let userId: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  userId = (await prisma.user.findFirstOrThrow({ where: { role: 'Admin' }, select: { id: true } })).id;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const customer = (tx: Tx, name: string) => tx.party.create({ data: { name: `IT-WIPE ${name}`, partyType: 'Customer', isActive: true } });

/** Logs an activity through the real service, then dates its row `createdAt`. */
async function activity(tx: Tx, createdAt: Date, input: { partyId?: string; inquiryId?: string; contactId?: string; nextFollowUpDate?: string }) {
  const { id } = await createActivityInTx(tx, { ...input, type: 'Telepon', summary: 'Tanya rencana order' }, userId, createdAt);
  return tx.crmActivity.update({ where: { id }, data: { createdAt } });
}

d('demo wipe and CRM activities', () => {
  it('no table outside DATA_TABLES has a foreign key to a DATA table', async () => {
    const rows = await prisma.$queryRaw<{ child: string; parent: string }[]>`
      SELECT DISTINCT child.relname::text AS child, parent.relname::text AS parent
      FROM pg_constraint c
      JOIN pg_class child ON child.oid = c.conrelid
      JOIN pg_class parent ON parent.oid = c.confrelid
      WHERE c.contype = 'f' AND c.connamespace = current_schema()::regnamespace`;
    expect(rows.length).toBeGreaterThan(100);
    const data = new Set<string>(DATA_TABLES);
    expect(rows.filter((r) => data.has(r.parent) && !data.has(r.child))).toEqual([]);
  });

  it('deletes the activities logged since the demo started, and keeps one logged before it', async () => {
    await inRollback(async (tx) => {
      const own = await customer(tx, 'Customer sendiri');
      const contact = await tx.partyContact.create({ data: { partyId: own.id, name: 'PIC' } });
      const real = await activity(tx, BEFORE, { partyId: own.id, contactId: contact.id });

      const batch = await tx.demoDataBatch.create({ data: { createdBy: userId, status: 'done', startedAt: DEMO_START } });
      const demo = await customer(tx, 'Customer demo');
      await tx.demoDataRecord.create({ data: { batchId: batch.id, model: 'parties', recordId: demo.id } });
      const fiscalYear = await tx.fiscalYear.findFirstOrThrow({ select: { id: true } });
      const inquiry = await tx.inquiry.create({
        data: {
          inquiryNumber: `INQ-WIPE-${Date.now()}`, date: AFTER, partyId: demo.id, prospectName: demo.name,
          fiscalYearId: fiscalYear.id, createdBy: userId,
        },
      });
      await activity(tx, AFTER, { inquiryId: inquiry.id });
      await activity(tx, AFTER, { partyId: demo.id });
      await activity(tx, AFTER, { partyId: own.id });

      await wipeDemoData();

      expect(await tx.inquiry.count()).toBe(0);
      expect(await tx.party.count({ where: { id: demo.id } })).toBe(0);
      expect(await tx.party.count({ where: { id: own.id } })).toBe(1);
      expect(await tx.crmActivity.findMany()).toEqual([real]);
    });
  });

  it('opens a follow-up again that a deleted activity completed, and keeps one completed before the demo', async () => {
    await inRollback(async (tx) => {
      const own = await customer(tx, 'Customer sendiri');
      const early = await activity(tx, BEFORE, { partyId: own.id, nextFollowUpDate: '2026-03-02' });
      const due = await activity(tx, BETWEEN, { partyId: own.id, nextFollowUpDate: '2026-03-11' });
      const doneAt = async (id: string) => (await tx.crmActivity.findUniqueOrThrow({ where: { id } })).followUpDoneAt;
      expect(await doneAt(early.id)).toEqual(BETWEEN);

      await tx.demoDataBatch.create({ data: { createdBy: userId, status: 'done', startedAt: DEMO_START } });
      await activity(tx, AFTER, { partyId: own.id });
      expect(await doneAt(due.id)).toEqual(AFTER);

      await wipeDemoData();

      expect(await tx.crmActivity.count()).toBe(2);
      expect(await doneAt(early.id)).toEqual(BETWEEN);
      expect(await doneAt(due.id)).toBeNull();
    });
  });

  it('counts existing activities as data: a demo cannot start beside them, and the refusal names them', async () => {
    await inRollback(async (tx) => {
      const own = await customer(tx, 'Customer sendiri');
      await activity(tx, BEFORE, { partyId: own.id });
      expect(await findNonEmptyDataTables(tx)).toContain('crm_activities');
      const res = await callRoute(demoDataRouter, 'post', '/demo-data/generate', await createCapUser(tx, ['approval.bypass'], { perms: { settings: 'edit' } }));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('not_empty');
      expect(res.body.error).toContain('aktivitas CRM');
    });
  });
});
