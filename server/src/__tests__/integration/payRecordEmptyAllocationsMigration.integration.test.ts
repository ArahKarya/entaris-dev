/**
 * Integration test: queued pay_record calls with `allocations: []` (PR-8.P3a, plan step 8 §2.3).
 * Before this PR the server ignored `allocations` and the AIRA docs said an empty list meant FIFO;
 * since then `[]` means "no FIFO". The SQL is read from
 * prisma/migrations/20261201600000_pay_record_empty_allocations/migration.sql (its
 * pay-record-empty-allocations markers) and from the paired _loose.sql, and runs inside a rollback
 * transaction:
 * - folder: a Pending / NeedsRevision pay_record call loses its empty list (it then runs as FIFO);
 *   a chosen list, a call without allocations, a decided request and another tool stay as they are;
 *   run twice: the same rows;
 * - loose: only calls created before the folder ran lose the empty list; one queued after keeps it.
 * No fiscal year: the requests carry no posting.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = join(__dirname, '../../../prisma/migrations');
const FOLDER = join(MIGRATIONS, '20261201600000_pay_record_empty_allocations/migration.sql');
const LOOSE = join(MIGRATIONS, '20261201600000_pay_record_empty_allocations_loose.sql');
const BEGIN = '-- pay-record-empty-allocations:begin';
const END = '-- pay-record-empty-allocations:end';

/** The DO block between the markers: the one source of the folder's update. */
function folderSql(): string {
  const text = readFileSync(FOLDER, 'utf8');
  const sql = text.slice(text.indexOf(BEGIN) + BEGIN.length, text.indexOf(END)).trim();
  if (!sql.startsWith('DO ')) throw new Error('pay-record-empty-allocations part is not a single DO block');
  return sql;
}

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

async function inRollback(fn: (tx: Tx, userId: string) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      const { userId } = await createCapUser(tx, []);
      await fn(tx, userId);
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const PARTY = '00000000-0000-0000-0000-000000000001';
const args = (extra: Record<string, unknown>) => ({
  date: '2307-10-05', partyId: PARTY, amount: 5_000_000, paymentType: 'Receive', accountId: PARTY, ...extra,
});

async function queued(tx: Tx, userId: string, o: { tool?: string; status?: string; extra?: Record<string, unknown>; createdAt?: Date }) {
  const tool = o.tool ?? 'pay_record';
  const row = await tx.approvalRequest.create({
    data: {
      documentType: `ai_tool:${tool}`,
      payload: { tool, args: args(o.extra ?? {}), handler: 'POST /api/payments', risk: 'critical' },
      status: o.status ?? 'Pending',
      requestedBy: userId,
      amount: 5_000_000,
      ...(o.createdAt ? { createdAt: o.createdAt } : {}),
    },
  });
  return row.id;
}

const argsOf = async (tx: Tx, id: string) => {
  const row = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
  return (row.payload as { args: Record<string, unknown> }).args;
};

d('queued pay_record calls with allocations: [] (PR-8.P3a)', () => {
  it('the folder drops the empty list from pending pay_record calls only, and is safe to run again', async () => {
    await inRollback(async (tx, userId) => {
      const chosen = [{ invoiceType: 'SalesInvoice', invoiceId: PARTY, amount: 5_000_000 }];
      const pending = await queued(tx, userId, { extra: { allocations: [] } });
      const revision = await queued(tx, userId, { status: 'NeedsRevision', extra: { allocations: [] } });
      const picked = await queued(tx, userId, { extra: { allocations: chosen } });
      const none = await queued(tx, userId, {});
      const approved = await queued(tx, userId, { status: 'Approved', extra: { allocations: [] } });
      const otherTool = await queued(tx, userId, { tool: 'pay_cancel', extra: { allocations: [] } });

      await tx.$executeRawUnsafe(folderSql());
      await tx.$executeRawUnsafe(folderSql());

      expect(await argsOf(tx, pending)).toEqual(args({}));
      expect(await argsOf(tx, revision)).toEqual(args({}));
      expect(await argsOf(tx, picked)).toEqual(args({ allocations: chosen }));
      expect(await argsOf(tx, none)).toEqual(args({}));
      expect(await argsOf(tx, approved)).toEqual(args({ allocations: [] }));
      expect(await argsOf(tx, otherTool)).toEqual(args({ allocations: [] }));
    });
  });

  it('the loose file drops the empty list only from calls queued before the folder ran', async () => {
    await inRollback(async (tx, userId) => {
      const before = await queued(tx, userId, { extra: { allocations: [] }, createdAt: new Date('2000-01-01T00:00:00.000Z') });
      const after = await queued(tx, userId, { extra: { allocations: [] } });

      await tx.$executeRawUnsafe(readFileSync(LOOSE, 'utf8'));

      expect(await argsOf(tx, before)).toEqual(args({}));
      expect(await argsOf(tx, after)).toEqual(args({ allocations: [] }));
    });
  });
});
