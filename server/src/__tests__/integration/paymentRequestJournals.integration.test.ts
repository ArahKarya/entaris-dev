/**
 * Integration test: payment_request_journals (PR-10.P1a, plan step 10 §2.7).
 *
 * Fixture year 2464, inside rollback transactions; every journal goes through the payment request
 * services. An advance of 5 jt is paid, then settled:
 * - 4 jt spent, 1 jt handed back: one journal, one row with advance_amount 5 jt (the advance account
 *   is credited twice), and the request detail keeps settlementJournal next to the new list;
 * - cancel and post again: two rows, only the journal that is not cancelled counts; the Journal menu
 *   refuses both, and also a settlement linked only by settlement_journal_id;
 * - backfill (the block read from the migration folder, the same as its _loose.sql pair): the same
 *   5 jt, also when more than the advance was spent and when the payment journal is unknown; running
 *   it again changes nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';

const h = vi.hoisted(() => ({ tx: null as unknown }));
vi.mock('../../lib/prisma', async () => {
  const { txPrismaProxy } = await import('../helpers/routeHarness');
  return { prisma: txPrismaProxy(h as { tx: Tx | null }) };
});

import { callRoute } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, createReportWorld, mapWorldCash, type ReportWorld } from '../helpers/reportFixture';
import paymentRequestsRouter from '../../routes/paymentRequests';
import { journalMenuCancelBlockReason } from '../../services/journalCancelGuard';
import { ACTIVE_REQUEST_JOURNAL } from '../../services/paymentRequestJournals';
import type { Actor } from '../../services/paymentRequestRules';
import { payPaymentRequestInTx } from '../../services/paymentRequestService';
import { cancelSettlementPostingInTx, postSettlementInTx } from '../../services/paymentRequestSettlementService';
import { systemAccounts } from '../../services/systemAccounts';

const Y = 2464;
const ADVANCE = 5_000_000;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = join(__dirname, '../../../prisma/migrations');
const NAME = '20261204600000_payment_request_journals';

/** The DO block of a migration file: everything after its comment header. */
function blockOf(file: string): string {
  const text = readFileSync(join(MIGRATIONS, file), 'utf8');
  return text.slice(text.indexOf('DO $payment_request_journals$')).trim();
}
const BACKFILL = blockOf(`${NAME}/migration.sql`);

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

interface World {
  w: ReportWorld;
  finance: Actor;
  requestId: string;
}

/** A travel advance of 5 jt paid on 5 March, its settlement of `spent` waiting for Finance. */
async function paidAdvance(tx: Tx, spent: number): Promise<World> {
  const w = await createReportWorld(tx, Y);
  await mapWorldCash(tx, w);
  const requester = await createCapUser(tx, []);
  const user = await createCapUser(tx, [], { perms: { payment_request: 'edit' } });
  const finance: Actor = { id: user.userId, role: user.role, isSuperAdmin: false, isFinance: true };
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const type = await tx.paymentRequestType.create({ data: { code: `IT-PRJ-${tag}`, name: `IT-PRJ ${tag}`, kind: 'TRAVEL', requiresSettlement: true } });
  const pr = await tx.paymentRequest.create({ data: {
    number: `PP-IT-${tag}`, requesterId: requester.userId, typeId: type.id, payeeName: 'IT-PRJ', purpose: 'Dinas uji', totalAmount: ADVANCE,
    status: 'APPROVED', lines: { create: [{ lineNo: 1, description: 'Uang muka dinas', amount: ADVANCE }] },
  } });
  await payPaymentRequestInTx(tx, pr.id, finance, { cashAccountId: w.accounts.cash.id, paymentDate: `${Y}-03-05` });
  await tx.paymentRequest.update({ where: { id: pr.id }, data: {
    settlementStatus: 'PENDING_FINANCE',
    settlementLines: { create: [{ lineNo: 1, description: 'Tiket dan hotel', amount: spent, expenseAccountId: w.accounts.expense.id }] },
  } });
  return { w, finance, requestId: pr.id };
}

const settle = (tx: Tx, x: World, day: string) =>
  postSettlementInTx(tx, x.requestId, x.finance, { settlementDate: `${Y}-${day}`, cashAccountId: x.w.accounts.cash.id }, { now: new Date(`${Y}-06-01T03:00:00Z`) });

const rowsOf = async (tx: Tx, paymentRequestId: string) => {
  const rows = await tx.paymentRequestJournal.findMany({ where: { paymentRequestId }, orderBy: { originDay: 'asc' } });
  return rows.map((r) => ({
    journalEntryId: r.journalEntryId, kind: r.kind, originDay: r.originDay.toISOString().slice(0, 10), advance: r.advanceAmount.toFixed(2),
  }));
};

async function inWorld(spent: number, fn: (tx: Tx, x: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      h.tx = tx;
      const x = await paidAdvance(tx, spent);
      await fn(tx, x);
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    h.tx = null;
    systemAccounts.invalidateCache();
  }
}

it('the loose SQL pair repeats the folder block word for word', () => {
  expect(BACKFILL).toMatch(/^DO \$payment_request_journals\$[\s\S]+\$payment_request_journals\$;$/);
  expect(blockOf(`${NAME}_loose.sql`)).toBe(BACKFILL);
});

d('payment_request_journals (PR-10.P1a)', () => {
  it('a settlement with a remainder records the whole advance, and the detail lists the journal', async () => {
    await inWorld(4_000_000, async (tx, x) => {
      const { journal } = await settle(tx, x, '03-20');
      const row = { journalEntryId: journal.id, kind: 'SETTLEMENT', originDay: `${Y}-03-20`, advance: '5000000.00' };
      expect(await rowsOf(tx, x.requestId)).toEqual([row]);

      const detail = await callRoute(paymentRequestsRouter, 'get', '/:id', { params: { id: x.requestId }, userId: x.finance.id, role: x.finance.role });
      expect(detail.status, JSON.stringify(detail.body)).toBe(200);
      expect(detail.body.settlementJournal).toEqual({ id: journal.id, entryNumber: journal.entryNumber, status: 'Submitted' });
      expect(detail.body.journals).toHaveLength(1);
      expect(detail.body.journals[0]).toMatchObject({
        kind: 'SETTLEMENT', journalEntry: { id: journal.id, entryNumber: journal.entryNumber, status: 'Submitted' },
      });
      expect(String(detail.body.journals[0].advanceAmount)).toBe('5000000');
    });
  });

  it('cancel and post again: two rows, one counted; the Journal menu refuses both', async () => {
    await inWorld(4_000_000, async (tx, x) => {
      const first = await settle(tx, x, '03-20');
      await cancelSettlementPostingInTx(tx, x.requestId, x.finance, 'Salah tanggal');
      const second = await settle(tx, x, '03-25');

      expect((await rowsOf(tx, x.requestId)).map((r) => [r.journalEntryId, r.advance])).toEqual([
        [first.journal.id, '5000000.00'], [second.journal.id, '5000000.00'],
      ]);
      const active = await tx.paymentRequestJournal.findMany({ where: { paymentRequestId: x.requestId, ...ACTIVE_REQUEST_JOURNAL } });
      expect(active.map((r) => r.journalEntryId)).toEqual([second.journal.id]);

      const detail = await callRoute(paymentRequestsRouter, 'get', '/:id', { params: { id: x.requestId }, userId: x.finance.id, role: x.finance.role });
      expect(detail.body.settlementJournal.id).toBe(second.journal.id);
      expect(detail.body.journals.map((j: { journalEntry: { id: string } }) => j.journalEntry.id)).toEqual([second.journal.id]);

      // Only the table still names the first journal: settlement_journal_id moved on.
      expect(await journalMenuCancelBlockReason(tx, first.journal.id)).toMatch(/Pengajuan Pembayaran/);
      expect(await journalMenuCancelBlockReason(tx, second.journal.id)).toMatch(/Pengajuan Pembayaran/);
    });
  });

  it('the Journal menu refuses a settlement posted without a row (an older release after a rollback)', async () => {
    await inWorld(4_000_000, async (tx, x) => {
      const { journal } = await settle(tx, x, '03-20');
      await tx.paymentRequestJournal.deleteMany({ where: { paymentRequestId: x.requestId } });
      expect(await journalMenuCancelBlockReason(tx, journal.id)).toMatch(/Pengajuan Pembayaran/);
    });
  });

  it.each([['less than', 4_000_000], ['exactly', ADVANCE], ['more than', 6_000_000]])(
    'the backfill gives a settlement that spent %s the advance the same row as the posting, once',
    async (_label, spent) => {
      await inWorld(spent, async (tx, x) => {
        const { journal } = await settle(tx, x, '03-20');
        const posted = [{ journalEntryId: journal.id, kind: 'SETTLEMENT', originDay: `${Y}-03-20`, advance: '5000000.00' }];
        expect(await rowsOf(tx, x.requestId)).toEqual(posted);
        const redo = async () => {
          await tx.paymentRequestJournal.deleteMany({ where: { paymentRequestId: x.requestId } });
          await tx.$executeRawUnsafe(BACKFILL);
          return rowsOf(tx, x.requestId);
        };

        expect(await redo()).toEqual(posted);
        await tx.$executeRawUnsafe(BACKFILL);
        expect(await rowsOf(tx, x.requestId)).toEqual(posted);

        // Without a payment journal the credits off the settlement's cash account count.
        await tx.paymentRequest.update({ where: { id: x.requestId }, data: { journalEntryId: null } });
        expect(await redo()).toEqual(posted);
      });
    },
  );
});
