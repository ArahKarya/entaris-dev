/**
 * Integration test of the repair run framework (PR-11.F1a): the READ ONLY dry run, the run lock, the
 * batches with retry and ledger postconditions, the write freeze, and the command line end to end with
 * a toy script that renames its own accounts.
 *
 * Fixture year 2502 (unique to this file). Lock, retry and freeze need real separate connections, so
 * the fixtures are committed (tagged) and removed in afterAll, audit rows through auditPurge. Everything
 * uses the client of lib/prisma: the first CLI call runs before any other query, so all its connections
 * carry the application name of the run, as in a real process.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Prisma, type FiscalYear } from '@prisma/client';
import { Client } from 'pg';
import { prisma } from '../../lib/prisma';
import { runRepairCli, type RepairRunAudit, type RepairScript } from '../../scripts/repair/lib/repairCli';
import { REPAIR_RUN, REPAIR_RUN_END, REPAIR_RUN_ENTITY, findApprovedRuns, type ApprovedRow } from '../../services/repair/repairApproval';
import {
  RepairBatchError, acquireRunLock, assertWriteFreeze, runBatchTx, withRepairBatch, type RepairRunContext, type RepairStep,
} from '../../services/repair/repairBatch';
import { correctionRows } from '../../services/repair/repairCorrections';
import { readCsv, readInstance } from '../../services/repair/repairManifest';
import {
  assertRepairPeriodsOpen, periodStatusNoLock, readPlanTx, rowFingerprint, type RepairClass, type RepairPlanRow, type Tx,
} from '../../services/repair/repairPlan';
import { assertPeriodsOpen } from '../../utils/periodGuard';
import { purgeAuditRows } from '../helpers/auditPurge';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { systemAccountNumber } from '../helpers/systemAccountNumbers';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const TAG = `IT2502-${Date.now()}`;
const SCRIPT = 'e11-uji-kerangka';
const NOW = new Date('2502-06-01T03:00:00Z');
const DAY = new Date('2502-04-10T00:00:00Z');
const FIXED = 'sudah dibetulkan';
const REGISTRY = [{ script: SCRIPT, runbook: [], lockSteps: [], detection: [], decisionKey: null, undo: 'none' as const, undoBlockedBy: [] }];
/** An account of this name counts as a row of a closed year. */
const CLOSED = 'tahun ditutup';

let dir: string;
let fy: FiscalYear;
let operator: { userId: string; role: string };
let outsider: { userId: string; role: string };
/** application_name of this process, set by the CLI. */
let applicationName: string;
let seq = 0;

/** Class and choices of the toy script's rows, by the letter that ends the account number. */
const ROWS: Record<string, { cls: RepairClass; choices?: string[] }> = {
  A: { cls: 'repair' }, B: { cls: 'repair' }, C: { cls: 'review', choices: ['skip', 'apply'] }, X: { cls: 'irreversible' },
  P: { cls: 'repair' }, // stays in the plan once it is renamed
  L: { cls: 'repair', choices: ['reclass', 'leave'] }, V: { cls: 'irreversible', choices: ['void-split', 'void-only', 'skip'] },
};
/** Difference a row L takes away unless it is decided 'leave'. */
const DIFFERENCE = { scope: 'party' as const, role: 'AR', key: 'p1', label: 'PT Uji', before: new Prisma.Decimal(-2_000_000), after: new Prisma.Decimal(0) };

/** Renames the accounts `<prefix>-<letter>`; `during` runs inside the batch, before the rename. */
function toyScript(prefix: string, during?: (item: ApprovedRow) => Promise<void>): RepairScript {
  const read = async (db: Tx): Promise<RepairPlanRow[]> => {
    const found = await db.account.findMany({
      where: { accountNumber: { startsWith: `${prefix}-` }, OR: [{ name: { not: FIXED } }, { accountNumber: { endsWith: '-P' } }] }, select: { accountNumber: true, name: true },
    });
    return found.map((a) => {
      const settled = a.name === CLOSED ? 'closed-year' as const : a.name === FIXED ? 'handled-elsewhere' as const : null;
      const { cls, choices } = settled ? { cls: settled } : { choices: undefined, ...ROWS[a.accountNumber.slice(-1)] };
      return {
        key: a.accountNumber, cls, choices, action: 'rename', fingerprint: rowFingerprint(cls, 'rename', a), fiscalYear: null, yearClosed: false,
        originFiscalYear: null, originClosed: false, amount: null, detail: { document: a.accountNumber },
        ...(a.accountNumber.endsWith('-L') ? { impact: [DIFFERENCE] } : {}),
      };
    });
  };
  return {
    name: SCRIPT, version: 1, plan: read,
    impact: async (_tx, item) => (item.decision === 'leave' ? [] : item.row.impact ?? []),
    step: {
      ledger: false,
      lock: async (tx, items) => {
        await tx.$queryRaw`SELECT id FROM accounts WHERE "accountNumber" = ANY(${items.map((i) => i.row.key)}::text[]) ORDER BY id FOR UPDATE`;
      },
      current: async (tx) => new Map((await read(tx)).map((r) => [r.key, r.fingerprint])),
      apply: async (tx, item) => {
        await during?.(item);
        await tx.account.update({ where: { accountNumber: item.row.key }, data: { name: FIXED } });
      },
    },
  };
}

/** Stand-in for repairAudit.ts: only the REPAIR_RUN rows the approval reader looks for. */
const auditRow = (action: string, runId: string, approvalHash: string) => prisma.auditLog.create({
  data: { userId: operator.userId, action, entityType: REPAIR_RUN_ENTITY, entityId: runId, via: 'repair', viaMeta: { script: SCRIPT, runId, approvalHash } },
});
const audit: RepairRunAudit = {
  startRun: async (ctx, _plan, _matches, claim) => {
    const resumed = (await findApprovedRuns(prisma, ctx.approvalHash)).length > 0;
    if (!resumed) await prisma.$transaction(async (tx) => { await claim?.(tx); });
    await auditRow(REPAIR_RUN, ctx.runId, ctx.approvalHash);
  },
  endRun: async (ctx) => { await auditRow(REPAIR_RUN_END, ctx.runId, ctx.approvalHash); },
};

async function cli(script: RepairScript, argv: string[], deps: { audit?: RepairRunAudit; now?: Date } = {}) {
  const lines: string[] = [];
  const code = await runRepairCli(script, argv, { audit: deps.audit, registry: REGISTRY, now: () => deps.now ?? NOW, log: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}

const file = (name: string) => path.join(dir, name);
/** The arguments of an apply of this manifest, with an approval of its own; `runId`: the run that used it already. */
const memo = async (manifest: string, runId?: string): Promise<string[]> => {
  const { planHash, approvalHash } = manifestOf(manifest);
  await prisma.repairApproval.updateMany({ where: { approvalHash: approvalHash ?? '-', status: 'Approved' }, data: { status: 'Revoked' } });
  const { id } = await prisma.repairApproval.create({
    data: {
      script: SCRIPT, action: 'run', planHash, approvalHash: approvalHash ?? '-', requestedBy: operator.userId, memoNumber: 'MEMO-UJI-1', approvedBy: operator.userId,
      approvedAt: NOW, expiresAt: new Date(NOW.getTime() + 7 * 24 * 3_600_000), ...(runId ? { status: 'Used', runId, usedAt: NOW } : { status: 'Approved' }),
    },
  });
  return ['--apply', '--approved-plan', file(manifest), '--approval', id, '--operator-user', operator.role];
};
const manifestOf = (name: string) => JSON.parse(readFileSync(file(name), 'utf8')) as { planHash: string; approvalHash: string | null; rows: Record<string, string> };

async function accounts(letters: string): Promise<string> {
  const prefix = `${TAG}-${++seq}`;
  for (const letter of letters) {
    await prisma.account.create({ data: { name: 'nama lama', accountNumber: `${prefix}-${letter}`, accountType: 'ASSET', rootType: 'ASSET' } });
  }
  return prefix;
}
const namesOf = async (prefix: string) => Object.fromEntries(
  (await prisma.account.findMany({ where: { accountNumber: { startsWith: `${prefix}-` } }, select: { accountNumber: true, name: true } }))
    .map((a) => [a.accountNumber.slice(-1), a.name]),
);

/** A connection of somebody else: its application_name is not the run's. */
async function stranger(name: string): Promise<Client> {
  const client = new Client({ connectionString: process.env.DATABASE_URL, application_name: name });
  await client.connect();
  return client;
}

beforeAll(async () => {
  if (!hasDb) return;
  dir = mkdtempSync(path.join(tmpdir(), 'repair-it-'));
  const empty = await cli(toyScript(`${TAG}-none`), ['--out', file('empty.csv')]);
  expect(empty, empty.text).toMatchObject({ code: 0 });
  applicationName = process.env.PGAPPNAME ?? '';
  fy = await prisma.$transaction((tx) => createFiscalYear(tx, { year: 2502 }));
  operator = await prisma.$transaction((tx) => createCapUser(tx, [], { perms: { audit: 'view' } }));
  outsider = await prisma.$transaction((tx) => createCapUser(tx, ['journal.control']));
});

afterAll(async () => {
  if (!hasDb) return;
  await purgeAuditRows(prisma, { userId: operator.userId });
  await prisma.repairApproval.deleteMany({ where: { requestedBy: operator.userId } });
  await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
  await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
  await prisma.account.deleteMany({ where: { accountNumber: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { id: { in: [operator.userId, outsider.userId] } } });
  await prisma.role.deleteMany({ where: { key: { in: [operator.role, outsider.role] } } });
  await prisma.fiscalYear.delete({ where: { id: fy.id } });
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

d('dry run reads', () => {
  it('classifies a closed year in the READ ONLY transaction, where the locking guard fails', async () => {
    await prisma.fiscalYear.update({ where: { id: fy.id }, data: { isClosed: true } });
    try {
      const status = await readPlanTx((tx) => periodStatusNoLock(tx, [{ date: DAY }]));
      expect(status).toEqual({ cls: 'closed-year', fiscalYear: fy.name, yearClosed: true });
      await expect(readPlanTx((tx) => assertPeriodsOpen(tx, [{ date: DAY }], 'jurnal'))).rejects.toThrow(/read-only/i);
      await expect(readPlanTx((tx) => tx.account.updateMany({ where: { accountNumber: TAG }, data: { name: 'x' } }))).rejects.toThrow(/read-only/i);
    } finally {
      await prisma.fiscalYear.update({ where: { id: fy.id }, data: { isClosed: false } });
    }
  });

  it('one closed stored year is enough, then a missing year, then the lock date', async () => {
    const rollback = new Error('rollback');
    await expect(prisma.$transaction(async (tx) => {
      const closed = await tx.fiscalYear.create({
        data: { name: `${TAG}-tutup`, startDate: new Date('2525-01-01'), endDate: new Date('2525-12-31'), isClosed: true },
      });
      const cls = async (...refs: Parameters<typeof periodStatusNoLock>[1]) => (await periodStatusNoLock(tx, refs)).cls;
      expect(await cls({ date: DAY, fiscalYearId: fy.id })).toBeNull();
      // Open journal, one ledger row stamped with the closed year; and the other way round.
      const mixed = [{ date: DAY, fiscalYearId: fy.id }, { date: DAY, fiscalYearId: closed.id }];
      expect(await cls(...mixed)).toBe('closed-year');
      expect(await cls({ date: new Date('2525-05-01'), fiscalYearId: fy.id })).toBe('closed-year');
      await expect(assertRepairPeriodsOpen(tx, [{ date: new Date('2525-05-01'), fiscalYearId: fy.id }])).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      expect(await cls({ date: new Date('2530-05-01'), fiscalYearId: fy.id })).toBe('no-fiscal-year');
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date) VALUES (1, '2502-04-10') ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await cls({ date: DAY })).toBe('period-locked');
      expect(await cls({ date: new Date('2502-04-11') })).toBeNull();
      expect(await cls(...mixed)).toBe('closed-year');
      throw rollback;
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    await expect(readPlanTx((tx) => periodStatusNoLock(tx, []))).rejects.toThrow('no dates');
  });

  it('knows the instance: same identity twice, database OID included', async () => {
    const [a, b] = [await readPlanTx((tx) => readInstance(tx)), await readPlanTx((tx) => readInstance(tx))];
    expect(a).toEqual(b);
    expect(a.databaseOid).toMatch(/^\d+$/);
  });

  it('corrections of a closed year use Retained Earnings; cash and register lines hold the whole journal for review', async () => {
    const [cash, retained, sales, guarantee] = await Promise.all(['CASH', 'RETAINED_EARNINGS', 'SALES', 'PROJECT_GUARANTEE'].map((r) => systemAccountNumber(prisma, r)));
    const line = (accountNumber: string, debit: number, credit: number) =>
      ({ kind: 'doc' as const, accountNumber, debit: new Prisma.Decimal(debit), credit: new Prisma.Decimal(credit) });
    const row = (key: string, other: string, extra: Partial<RepairPlanRow> = {}): RepairPlanRow => ({
      key, cls: 'closed-year', action: 'void-ale', fingerprint: 'f', fiscalYear: '2501', yearClosed: true, originFiscalYear: '2501', originClosed: true,
      amount: null, detail: {}, correction: [line(sales, 100, 0), line(other, 0, 100)], ...extra,
    });
    const { id: guaranteeId } = await prisma.account.findUniqueOrThrow({ where: { accountNumber: guarantee }, select: { id: true } });
    const impact = (after: number, key = guaranteeId, before = -100) => ({
      scope: 'register' as const, role: 'PROJECT_GUARANTEE', key, label: key, before: new Prisma.Decimal(before), after: new Prisma.Decimal(after),
    });
    const rows = await readPlanTx((tx) => correctionRows(tx, SCRIPT, [
      row('K', cash), row('T', retained), row('O', retained, { originClosed: false }),
      row('G', guarantee, { impact: [impact(-150)] }), row('H', guarantee, { impact: [impact(0)] }),
      // Another account of the same role: its improvement clears nothing, its growth stops the journal.
      row('I', guarantee, { impact: [impact(0, 'akun-lain')] }), row('J', guarantee, { impact: [impact(0), impact(100, 'akun-lain', 0)] }),
      // Rows a script writes itself propose nothing; a row it may write by decision is not ready to post.
      row('R', retained, { cls: 'repair' }), row('V', retained, { cls: 'irreversible' }), row('E', retained, { cls: 'handled-elsewhere' }),
      row('P', retained, { choices: ['correct-today', 'skip'] }), row('S', retained, { choices: ['', 'skip'] }), row('W', retained, { correctionHold: 'menunggu akuntan' }),
    ]));
    const of = (key: string) => rows.filter((r) => r.key === key);
    expect(of('T').map((r) => [r.accountNumber, r.counter, r.status])).toEqual([[retained, sales, 'proposed'], [retained, null, 'proposed']]);
    expect(of('O')[0]).toMatchObject({ accountNumber: sales, counter: null });
    expect(of('K').map((r) => r.status)).toEqual(['review', 'review']);
    expect(of('G')[0]).toMatchObject({ status: 'review', finding: expect.stringContaining('e11-guarantee-register') });
    expect(of('H').map((r) => r.status)).toEqual(['proposed', 'proposed']);
    expect([...of('I'), ...of('J')].map((r) => r.status)).toEqual(['review', 'review', 'review', 'review']);
    expect([...of('R'), ...of('V'), ...of('E')]).toEqual([]);
    // A row its script can only skip is nobody's but the accountant's: the proposal stands.
    expect(of('S').map((r) => r.status)).toEqual(['proposed', 'proposed']);
    expect(of('P')[0]).toMatchObject({ status: 'review', finding: expect.stringContaining(`decided in ${SCRIPT}: correct-today|skip`) });
    expect(of('W').map((r) => [r.status, r.finding])).toEqual([1, 2].map(() => ['review', `${SCRIPT}:W (menunggu akuntan)`]));
  });
});

d('batches', () => {
  const approved = (key: string, cls: RepairClass = 'repair'): ApprovedRow => ({
    row: { key, cls, action: 'uji', fingerprint: key, fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, amount: null, detail: {} },
    decision: 'apply', counter: '',
  });
  const context = async (batchSize = 25): Promise<RepairRunContext> => {
    const lock = await acquireRunLock(SCRIPT);
    if (!lock) throw new Error('run lock is taken');
    return {
      script: SCRIPT, version: 1, runId: 'uji', planHash: 'p', approvalHash: 'a', approvedBy: 'Akuntan Uji', approvalRef: 'MEMO-UJI-1',
      operatorId: operator.userId, applicationName, allowActiveSessions: false, batchSize, now: NOW, lock, transaction: runBatchTx,
    };
  };
  const step = (apply: RepairStep['apply'], extra: Partial<RepairStep> = {}): RepairStep => ({
    ledger: false, lock: async () => undefined, current: async (_tx, items) => new Map(items.map((i) => [i.row.key, i.row.key])), apply, ...extra,
  });

  it('the run lock holds through consecutive batches and is free after the release', async () => {
    const ctx = await context(1);
    const seen: unknown[] = [];
    const outcomes = await withRepairBatch(ctx, ['1', '2', '3'].map((k) => approved(k)), step(async () => { seen.push(await acquireRunLock(SCRIPT)); }));
    expect(outcomes.map((o) => o.status)).toEqual(['applied', 'applied', 'applied']);
    expect(seen).toEqual([null, null, null]);
    expect(await acquireRunLock(SCRIPT)).toBeNull();
    await ctx.lock.release();
    const next = await acquireRunLock(SCRIPT);
    expect(next).not.toBeNull();
    await next?.release();
  });

  it('stops before the next batch when the connection holding the lock is gone', async () => {
    const ctx = await context(1);
    const killed = step(async (tx) => {
      await tx.$queryRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND pid <> pg_backend_pid()
        AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${`repair:${SCRIPT}`}, 0)`;
    });
    const error = await withRepairBatch(ctx, [approved('1'), approved('2')], killed).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepairBatchError);
    expect((error as RepairBatchError).message).toContain('run lock is gone');
    expect((error as RepairBatchError).outcomes).toEqual([{ key: '1', status: 'applied' }]);
    await ctx.lock.release().catch(() => undefined);
  });

  it('retries a real deadlock with another connection, then gives up after three retries', async () => {
    const ctx = await context();
    const other = await stranger('pengguna-uji');
    const [k1, k2] = [`${TAG}-k1`, `${TAG}-k2`];
    let attempts = 0;
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(hashtext($1))', [k2]);
      let blocked: Promise<unknown> = Promise.resolve();
      const outcomes = await withRepairBatch(ctx, [approved('1')], step(async (tx) => {
        attempts += 1;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${k1}))::text`;
        if (attempts === 1) {
          // The other side waits first and passes its own deadlock check (1 s), so this one is the victim.
          blocked = other.query('SELECT pg_advisory_xact_lock(hashtext($1))', [k1]).then(() => other.query('COMMIT'));
          await new Promise((resolve) => { setTimeout(resolve, 1500); });
        }
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${k2}))::text`;
      }));
      await blocked;
      expect(outcomes).toEqual([{ key: '1', status: 'applied' }]);
      expect(attempts).toBe(2);

      attempts = 0;
      const always = step(async (tx) => {
        attempts += 1;
        await tx.$executeRawUnsafe(`DO $$ BEGIN RAISE EXCEPTION 'buatan' USING ERRCODE = '40001'; END $$`);
      });
      await expect(withRepairBatch(ctx, [approved('1')], always)).rejects.toBeInstanceOf(RepairBatchError);
      expect(attempts).toBe(4);
    } finally {
      await other.end();
      await ctx.lock.release();
    }
  });

  it('skips a row whose fingerprint changed, and refuses an irreversible row without its own approval', async () => {
    const ctx = await context();
    try {
      const done: string[] = [];
      const changing = step(async (_tx, item) => { done.push(item.row.key); }, { current: async () => new Map([['1', 'lain'], ['2', '2']]) });
      expect(await withRepairBatch(ctx, ['1', '2', '3'].map((k) => approved(k)), changing)).toEqual([
        { key: '1', status: 'changed-since-plan' }, { key: '2', status: 'applied' }, { key: '3', status: 'changed-since-plan' },
      ]);
      expect(done).toEqual(['2']);
      await expect(withRepairBatch(ctx, [{ ...approved('9', 'irreversible'), decision: '' }], changing)).rejects.toThrow('without an approval');
      await expect(withRepairBatch(ctx, [approved('9', 'review')], changing)).rejects.toThrow('without an approval');
      const choice = { ...approved('9', 'irreversible'), row: { ...approved('9', 'irreversible').row, choices: ['void-split', 'void-only'] } };
      await expect(withRepairBatch(ctx, [{ ...choice, decision: 'apply' }], changing)).rejects.toThrow('without an approval');
      expect(await withRepairBatch(ctx, [{ ...choice, decision: 'void-only' }], changing)).toEqual([{ key: '9', status: 'changed-since-plan' }]);
    } finally {
      await ctx.lock.release();
    }
  });

  it('rolls the batch back when it leaves the ledger unbalanced, split over years or with a new cause', async () => {
    const [debit, credit] = await Promise.all(['D', 'K'].map((l) => prisma.account.create({
      data: { name: 'buku besar', accountNumber: `${TAG}-${l}`, accountType: 'ASSET', rootType: 'ASSET' },
    })));
    const journal = async (status: 'Submitted' | 'Cancelled') => {
      const je = await prisma.journalEntry.create({
        data: {
          entryNumber: `${TAG}-${++seq}`, date: DAY, status, fiscalYearId: fy.id, createdBy: operator.userId,
          items: { create: [{ accountId: debit.id, debit: 100, credit: 0 }, { accountId: credit.id, debit: 0, credit: 100 }] },
        },
      });
      const base = { date: DAY, referenceType: 'JournalEntry', referenceId: je.id, fiscalYearId: fy.id };
      await prisma.accountingLedgerEntry.createMany({ data: [{ ...base, accountId: debit.id, debit: 100, credit: 0 }, { ...base, accountId: credit.id, debit: 0, credit: 100 }] });
      return je.id;
    };
    const [good, stale] = [await journal('Submitted'), await journal('Cancelled')];
    const active = (referenceId: string) => prisma.accountingLedgerEntry.count({ where: { referenceId, isCancelled: false } });
    const cancelRows = (where: Prisma.AccountingLedgerEntryWhereInput) => step(
      async (tx, item) => { await tx.accountingLedgerEntry.updateMany({ where: { referenceId: item.row.key, ...where }, data: { isCancelled: true } }); },
      { ledger: true, journalIds: (item) => [item.row.key] },
    );
    const ctx = await context();
    try {
      await expect(withRepairBatch(ctx, [approved(stale), approved(good)], cancelRows({ accountId: debit.id }))).rejects.toThrow(/off by 100\.00/);
      await expect(withRepairBatch(ctx, [approved(good)], cancelRows({}))).rejects.toThrow('now has no-ledger');
      const split = step(async (tx, item) => {
        const other = await createFiscalYear(tx, { year: 2526 });
        await tx.accountingLedgerEntry.updateMany({ where: { referenceId: item.row.key }, data: { fiscalYearId: other.id } });
        await tx.accountingLedgerEntry.updateMany({ where: { referenceId: item.row.key, accountId: debit.id }, data: { fiscalYearId: fy.id } });
        return { journalIds: [item.row.key] };
      }, { ledger: true });
      await expect(withRepairBatch(ctx, [approved(good)], split)).rejects.toThrow('split over fiscal years');
      expect([await active(good), await active(stale)]).toEqual([2, 2]);
      expect(await withRepairBatch(ctx, [approved(stale)], cancelRows({}))).toEqual([{ key: stale, status: 'applied' }]);
      expect([await active(good), await active(stale)]).toEqual([2, 0]);
    } finally {
      await ctx.lock.release();
    }
  });

  it('the write freeze names a foreign session, not the own ones', async () => {
    const other = await stranger('pengguna-uji');
    const ctx = await context();
    const freeze = (over: Partial<RepairRunContext> = {}) => runBatchTx((tx) => assertWriteFreeze(tx, { ...ctx, ...over }));
    try {
      const error = await freeze().catch((e: Error) => e);
      expect(String(error)).toContain('pengguna-uji');
      expect(String(error)).not.toContain(applicationName);
      await expect(freeze({ applicationName: 'nama-lain' })).rejects.toThrow('cannot recognize its own connections');
      await expect(freeze({ allowActiveSessions: true })).resolves.toBeUndefined();
      // Inside the run: no irreversible row is written while the session is there.
      let written = 0;
      await expect(withRepairBatch(ctx, [approved('1', 'irreversible')], step(async () => { written += 1; }))).rejects.toThrow('Other sessions');
      expect(written).toBe(0);
    } finally {
      await ctx.lock.release();
      await other.end();
    }
  });
});

d('command line', () => {
  it('dry run, dry run with decisions, apply: only approved and unchanged rows are written, once', async () => {
    const prefix = await accounts('ABCX');
    const toy = toyScript(prefix);
    const before = await prisma.auditLog.count();

    const first = await cli(toy, ['--out', file('1.csv')]);
    expect(first.code, first.text).toBe(1);
    expect(manifestOf('1.manifest.json')).toMatchObject({ approvalHash: null });
    expect(readdirSync(dir)).not.toContain('1.effective.csv');

    const decisions = (c: string, x: string) => `key,decision\n${prefix}-C,${c}\n${prefix}-X,${x}\n`;
    writeFileSync(file('keputusan.csv'), decisions('apply', 'skip'));
    writeFileSync(file('diubah.csv'), decisions('apply', 'apply'));
    writeFileSync(file('salah.csv'), decisions('split', ''));
    expect(await cli(toy, ['--decisions', file('salah.csv'), '--out', file('0.csv')])).toMatchObject({ code: 2, text: expect.stringContaining('does not take the decision "split"') });
    const second = await cli(toy, ['--decisions', file('keputusan.csv'), '--out', file('2.csv')]);
    expect(second.code, second.text).toBe(1);
    expect(readdirSync(dir)).toContain('2.effective.csv');
    const hash = (manifestOf('2.manifest.json').approvalHash ?? '').slice(0, 12);
    expect(second.text).toContain(hash);
    expect(await namesOf(prefix)).toEqual({ A: 'nama lama', B: 'nama lama', C: 'nama lama', X: 'nama lama' });
    expect(await prisma.auditLog.count()).toBe(before);

    const args = [...(await memo('2.manifest.json')), '--decisions', file('keputusan.csv')];
    const refused = async (argv: string[], text: string, deps: Parameters<typeof cli>[2] = { audit }) =>
      expect(await cli(toy, argv, deps)).toMatchObject({ code: 2, text: expect.stringContaining(text) });
    await refused([...(await memo('1.manifest.json')), '--decisions', file('keputusan.csv')], '--decisions');
    await refused([...args.slice(0, -1), file('diubah.csv')], 'decisions differ');
    await refused(args.map((a) => (a === args[4] ? 'tidak-ada' : a)), 'REPAIR_APPROVAL_MISSING');
    await refused(args, 'REPAIR_APPROVAL_EXPIRED', { audit, now: new Date(NOW.getTime() + 7 * 24 * 3_600_000) });
    await refused(args.map((a) => (a === operator.role ? outsider.role : a)), 'access to the audit trail');
    const running = await acquireRunLock(SCRIPT);
    await refused(args, `Another run of ${SCRIPT} is active`);
    await running?.release();
    expect(await namesOf(prefix)).toEqual({ A: 'nama lama', B: 'nama lama', C: 'nama lama', X: 'nama lama' });
    expect(await prisma.auditLog.count()).toBe(before);

    await prisma.account.update({ where: { accountNumber: `${prefix}-B` }, data: { name: 'diubah pengguna' } });
    const applied = await cli(toy, [...args, '--out', file('hasil.csv')], { audit });
    expect(applied.code, applied.text).toBe(1);
    expect(await namesOf(prefix)).toEqual({ A: FIXED, B: 'diubah pengguna', C: FIXED, X: 'nama lama' });
    const result = readFileSync(file('hasil.csv'), 'utf8').split('\n');
    const appliedCell = (letter: string) => result.find((l) => l.includes(`,${prefix}-${letter},`))?.split(',').at(-3);
    expect(['A', 'B', 'C', 'X'].map(appliedCell)).toEqual(['yes', 'changed-since-plan', 'yes', 'skipped-by-decision']);

    await refused([...args, '--out', file('lagi.csv')], 'REPAIR_APPROVAL_USED');
    const runId = result.find((l) => l.includes(`,${prefix}-A,`))?.split(',').at(-2) ?? '';
    await refused([...args, '--resume', runId], 'cannot be resumed');
  });

  it('a script with blockers is dry-run with their names, and its apply is refused before the run starts', async () => {
    const prefix = await accounts('A');
    const blocked: RepairScript = { ...toyScript(prefix), blockers: async () => ['e11-lain first'] };
    const dry = await cli(blocked, ['--out', file('blokir.csv')]);
    expect(dry).toMatchObject({ code: 0, text: expect.stringContaining('An apply would be refused: e11-lain first') });
    const args = await memo('blokir.manifest.json');
    const runs = await prisma.auditLog.count();
    expect(await cli(blocked, [...args, '--out', file('blokir-hasil.csv')], { audit })).toMatchObject({ code: 2, text: expect.stringContaining('Refused: e11-lain first') });
    expect([await namesOf(prefix), await prisma.auditLog.count()]).toEqual([{ A: 'nama lama' }, runs]);
  });

  it('exits 3 when every approved row changed, without using up the approval', async () => {
    const prefix = await accounts('A');
    const toy = toyScript(prefix);
    expect((await cli(toy, ['--out', file('3.csv')])).code).toBe(0);
    const { approvalHash } = manifestOf('3.manifest.json');
    await prisma.account.update({ where: { accountNumber: `${prefix}-A` }, data: { name: 'diubah pengguna' } });
    const run = await cli(toy, [...(await memo('3.manifest.json')), '--out', file('3-hasil.csv')], { audit });
    expect(run.code, run.text).toBe(3);
    expect(await findApprovedRuns(prisma, approvalHash ?? '')).toEqual([]);
    expect(await namesOf(prefix)).toEqual({ A: 'diubah pengguna' });
  });

  it('a decided row whose year closed after the dry run is skipped, not written; a failing batch ends the run as failed', async () => {
    const prefix = await accounts('AC');
    writeFileSync(file('c.csv'), `key,decision\n${prefix}-C,apply\n`);
    const statuses: string[] = [];
    const recording: RepairRunAudit = { ...audit, endRun: async (ctx, status, outcomes) => { statuses.push(status); await audit.endRun(ctx, status, outcomes); } };
    const plan = async (out: string) => {
      await cli(toyScript(prefix), ['--decisions', file('c.csv'), '--out', file(`${out}.csv`)]);
      return [...(await memo(`${out}.manifest.json`)), '--decisions', file('c.csv'), '--out', file(`${out}-hasil.csv`)];
    };
    const failedArgs = await plan('6');
    const failing = await cli(toyScript(prefix, () => Promise.reject(new Error('gagal buatan'))), failedArgs, { audit: recording });
    expect(failing).toMatchObject({ code: 2, text: expect.stringContaining('gagal buatan') });
    expect(statuses).toEqual(['failed']);
    expect(await namesOf(prefix)).toEqual({ A: 'nama lama', C: 'nama lama' });

    // The approval of the failed run is used up; a new dry run of the same rows and decisions gets a hash of its own.
    expect(await cli(toyScript(prefix), failedArgs.map((a) => a.replace('6-hasil', '6-lagi')), { audit: recording }))
      .toMatchObject({ code: 2, text: expect.stringContaining('REPAIR_APPROVAL_USED') });
    const args = await plan('7');
    expect(manifestOf('7.manifest.json').rows).toEqual(manifestOf('6.manifest.json').rows);
    expect(manifestOf('7.manifest.json').approvalHash).not.toBe(manifestOf('6.manifest.json').approvalHash);
    await prisma.account.update({ where: { accountNumber: `${prefix}-C` }, data: { name: CLOSED } });
    const run = await cli(toyScript(prefix), args, { audit: recording });
    expect(run.code, run.text).toBe(1);
    expect(statuses).toEqual(['failed', 'completed']);
    expect(await namesOf(prefix)).toEqual({ A: FIXED, C: CLOSED });
  });

  it('an irreversible row waits for the write freeze, also right before the run is recorded', async () => {
    const prefix = await accounts('X');
    writeFileSync(file('x.csv'), `key,decision\n${prefix}-X,apply\n`);
    const toy = toyScript(prefix);
    await cli(toy, ['--decisions', file('x.csv'), '--out', file('4.csv')]);
    const { approvalHash } = manifestOf('4.manifest.json');
    const args = [...(await memo('4.manifest.json')), '--decisions', file('x.csv')];
    const other = await stranger('pengguna-uji');
    try {
      const refused = await cli(toy, [...args, '--out', file('4a.csv')], { audit });
      expect(refused).toMatchObject({ code: 2, text: expect.stringContaining('pengguna-uji') });
      expect(await findApprovedRuns(prisma, approvalHash ?? '')).toEqual([]);
      const allowed = await cli(toy, [...args, '--allow-active-sessions', '--out', file('4b.csv')], { audit });
      expect(allowed.code, allowed.text).toBe(0);
      expect(await namesOf(prefix)).toEqual({ X: FIXED });
    } finally {
      await other.end();
    }
  });

  it('an interrupted run is found by its hand-written audit row and resumes with the same id', async () => {
    const prefix = await accounts('AB');
    const toy = toyScript(prefix);
    await cli(toy, ['--out', file('5.csv')]);
    const approvalHash = manifestOf('5.manifest.json').approvalHash ?? '';
    const runId = `${TAG}-terputus`;
    await auditRow(REPAIR_RUN, runId, approvalHash);
    await prisma.account.update({ where: { accountNumber: `${prefix}-A` }, data: { name: FIXED } });
    expect(await findApprovedRuns(prisma, approvalHash)).toEqual([{ runId, script: SCRIPT, ended: false }]);
    const args = await memo('5.manifest.json', runId);
    expect(await cli(toy, [...args, '--out', file('5a.csv')], { audit })).toMatchObject({ code: 2, text: expect.stringContaining(runId) });
    const resumed = await cli(toy, [...args, '--resume', runId, '--out', file('5b.csv')], { audit });
    expect(resumed.code, resumed.text).toBe(0);
    expect(await namesOf(prefix)).toEqual({ A: FIXED, B: FIXED });
    expect(await findApprovedRuns(prisma, approvalHash)).toEqual([{ runId, script: SCRIPT, ended: true }]);
  });

  it.each(['A', 'AB'])('a row the run wrote before the interruption counts as written, also when the plan still lists what is left of it (%s)', async (letters) => {
    const prefix = await accounts(letters);
    const toy = toyScript(prefix);
    const out = `sisa-${letters}`;
    await cli(toy, ['--out', file(`${out}.csv`)]);
    const approvalHash = manifestOf(`${out}.manifest.json`).approvalHash ?? '';
    const runId = `${TAG}-${out}`;
    await auditRow(REPAIR_RUN, runId, approvalHash);
    await prisma.auditLog.create({
      data: { userId: operator.userId, action: 'rename', entityType: 'Account', entityId: `${prefix}-A`, via: 'repair', viaMeta: { script: SCRIPT, runId, part: 'item', rowKey: `${prefix}-A` } },
    });
    await prisma.account.update({ where: { accountNumber: `${prefix}-A` }, data: { name: 'sebagian' } });
    const resumed = await cli(toy, [...(await memo(`${out}.manifest.json`, runId)), '--resume', runId, '--out', file(`${out}-hasil.csv`)], { audit });
    expect(resumed.code, resumed.text).toBe(0);
    expect(resumed.text).toContain(`Written by this run before the interruption (1): ${prefix}-A`);
    expect(resumed.text).not.toContain('Changed since the plan');
    expect(await namesOf(prefix)).toEqual({ A: 'sebagian', ...(letters === 'AB' ? { B: FIXED } : {}) });
    expect(readCsv(readFileSync(file(`${out}-hasil.csv`), 'utf8')).map((r) => r.applied)).toEqual([...letters].map(() => 'yes'));
  });

  it.each([['A', 'gone from the plan', 0], ['P', 'listed as handled elsewhere', 1]])('a resumed run with nothing left to write is still ended (row %s, %s)', async (letter, _state, code) => {
    const prefix = await accounts(letter);
    const toy = toyScript(prefix);
    await cli(toy, ['--out', file(`8${letter}.csv`)]);
    const approvalHash = manifestOf(`8${letter}.manifest.json`).approvalHash ?? '';
    const runId = `${TAG}-tanpa-akhir-${letter}`;
    await auditRow(REPAIR_RUN, runId, approvalHash);
    await prisma.account.update({ where: { accountNumber: `${prefix}-${letter}` }, data: { name: FIXED } });
    const resumed = await cli(toy, [...(await memo(`8${letter}.manifest.json`, runId)), '--resume', runId, '--out', file(`8${letter}-a.csv`)], { audit });
    expect(resumed.code, resumed.text).toBe(code);
    expect(resumed.text).toContain(`changed since (1): ${prefix}-${letter}`);
    expect(await findApprovedRuns(prisma, approvalHash)).toEqual([{ runId, script: SCRIPT, ended: true }]);
    expect(readCsv(readFileSync(file(`8${letter}-a.csv`), 'utf8'))).toEqual([expect.objectContaining({ key: `${prefix}-${letter}`, applied: 'left-the-plan', run_id: runId })]);
  });

  it('ends the run even when its result file cannot be written', async () => {
    const prefix = await accounts('A');
    const out = file('9a.csv');
    // A directory in place of the file stands for a full or read-only disk.
    const toy = toyScript(prefix, async () => { rmSync(out); mkdirSync(out); });
    await cli(toy, ['--out', file('9.csv')]);
    const approvalHash = manifestOf('9.manifest.json').approvalHash ?? '';
    const run = await cli(toy, [...(await memo('9.manifest.json')), '--out', out], { audit });
    expect(run).toMatchObject({ code: 2, text: expect.stringContaining('its result file could not be written') });
    expect(await namesOf(prefix)).toEqual({ A: FIXED });
    expect(await findApprovedRuns(prisma, approvalHash)).toEqual([expect.objectContaining({ ended: true })]);
  });

  it('exits 3 over the rows approved for writing: a skipped or new row does not hide that all of them changed', async () => {
    const prefix = await accounts('AC');
    const toy = toyScript(prefix);
    writeFileSync(file('lewati.csv'), `key,decision\n${prefix}-C,skip\n`);
    await cli(toy, ['--decisions', file('lewati.csv'), '--out', file('10.csv')]);
    const approvalHash = manifestOf('10.manifest.json').approvalHash ?? '';
    await prisma.account.update({ where: { accountNumber: `${prefix}-A` }, data: { name: 'diubah pengguna' } });
    await prisma.account.create({ data: { name: 'nama lama', accountNumber: `${prefix}-B`, accountType: 'ASSET', rootType: 'ASSET' } });
    const args = [...(await memo('10.manifest.json')), '--decisions', file('lewati.csv')];
    const run = await cli(toy, [...args, '--out', file('10a.csv')], { audit });
    expect(run.code, run.text).toBe(3);
    expect(run.text).toContain(`Changed since the plan, not written (1): ${prefix}-A`);
    expect(run.text).toContain(`Not in the approved plan, not written (1): ${prefix}-B`);
    expect(await findApprovedRuns(prisma, approvalHash)).toEqual([]);
  });

  it('names an approved row that is gone, in the log and in the result file', async () => {
    const prefix = await accounts('AB');
    const toy = toyScript(prefix);
    await cli(toy, ['--out', file('11.csv')]);
    await prisma.account.delete({ where: { accountNumber: `${prefix}-B` } });
    const run = await cli(toy, [...(await memo('11.manifest.json')), '--out', file('11a.csv')], { audit });
    expect(run.code, run.text).toBe(1);
    expect(run.text).toContain(`Changed since the plan, not written (1): ${prefix}-B`);
    expect(readCsv(readFileSync(file('11a.csv'), 'utf8')).map((r) => [r.key, r.applied, r.decision])).toEqual([
      [`${prefix}-A`, 'yes', 'apply'], [`${prefix}-B`, 'changed-since-plan', 'apply'],
    ]);
  });

  it('a decision without effect keeps the difference in the effective file; the other irreversible choice reaches the script', async () => {
    const prefix = await accounts('LV');
    const decided: string[] = [];
    const toy = toyScript(prefix, async (item) => { decided.push(item.decision); });
    writeFileSync(file('pilihan.csv'), `key,decision\n${prefix}-L,leave\n${prefix}-V,void-only\n`);
    const silent = await cli({ ...toy, impact: undefined }, ['--decisions', file('pilihan.csv'), '--out', file('12x.csv')]);
    expect(silent).toMatchObject({ code: 2, text: expect.stringContaining('does not say what "leave" does') });
    const dry = await cli(toy, ['--decisions', file('pilihan.csv'), '--out', file('12.csv')]);
    expect(dry.code, dry.text).toBe(0);
    const party = readCsv(readFileSync(file('12.effective.csv'), 'utf8')).find((r) => r.section === 'party');
    expect(party).toMatchObject({ party: 'PT Uji', before: '-2000000.00', after: '-2000000.00' });
    const run = await cli(toy, [...(await memo('12.manifest.json')), '--decisions', file('pilihan.csv'), '--out', file('12a.csv')], { audit });
    expect(run.code, run.text).toBe(0);
    expect(decided).toEqual(['leave', 'void-only']);
  });

  it('says which difference the decisions leave wider, in the dry run and after the apply', async () => {
    const prefix = await accounts('L');
    const toy = toyScript(prefix);
    const wider = [{ ...DIFFERENCE, before: DIFFERENCE.after, after: DIFFERENCE.before }];
    const script: RepairScript = {
      ...toy, impact: undefined, impactTogether: async (_tx, items) => new Map(items.map((i) => [i.row.key, wider])),
      plan: async (tx, input) => (await toy.plan(tx, input)).map((r) => ({ ...r, impact: wider, detail: { ...r.detail, opposite_rows: 'e11-lain PAY-1' } })),
    };
    writeFileSync(file('satu.csv'), `key,decision\n${prefix}-L,reclass\n`);
    const message = `WIDER DIFFERENCE under these decisions: AR PT Uji 0.00 -> -2000000.00 by ${prefix}-L. It stays until the opposite error is repaired as well (${prefix}-L: e11-lain PAY-1).`;
    const dry = await cli(script, ['--decisions', file('satu.csv'), '--out', file('15.csv')]);
    expect(dry.text).toContain(message);
    expect(readCsv(readFileSync(file('15.effective.csv'), 'utf8')).filter((r) => r.section === 'widened')).toHaveLength(1);
    const run = await cli(script, [...(await memo('15.manifest.json')), '--decisions', file('satu.csv'), '--out', file('15a.csv')], { audit });
    expect(run.text).toContain(message.replace('under these decisions', 'left by this run'));
  });

  /** Rows A and B take 2 juta off the party and put it back: each alone widens the difference, both together do not. */
  function oppositeToy(prefix: string, during?: (item: ApprovedRow) => Promise<void>): RepairScript {
    const toy = toyScript(prefix, during);
    const [none, off] = [DIFFERENCE.after, DIFFERENCE.before];
    const impactOf = (key: string, before: Prisma.Decimal) => [{ ...DIFFERENCE, before, after: before.plus(key.endsWith('-A') ? off : off.neg()) }];
    return {
      ...toy, impact: undefined,
      impactTogether: async (_tx, items) => new Map(items.map((i, n) => [i.row.key, impactOf(i.row.key, n === 0 ? none : off)])),
      plan: async (tx, input) => (await toy.plan(tx, input)).map((r) => ({ ...r, impact: impactOf(r.key, none), detail: { ...r.detail, opposite_rows: 'baris lawan' } })),
    };
  }
  const opened = (prefix: string) => `WIDER DIFFERENCE left by this run: AR PT Uji 0.00 -> -2000000.00 by ${prefix}-A. It stays until the opposite error is repaired as well`;
  const unwritten = (prefix: string) => `Approved for the same difference and not written: ${prefix}-B; make a new dry run for what is left.`;

  it.each(['fails', 'changed'])('of two opposite rows only one is written, because the other one %s: the apply names the difference it opened', async (how) => {
    const prefix = await accounts('AB');
    const script = oppositeToy(prefix, async (item) => {
      if (how === 'fails' && item.row.key.endsWith('-B')) throw new Error('gagal buatan');
      if (how === 'changed' && item.row.key.endsWith('-A')) await prisma.account.update({ where: { accountNumber: `${prefix}-B` }, data: { name: 'diubah pengguna' } });
    });
    const dry = await cli(script, ['--out', file(`lawan-${how}.csv`)]);
    expect(dry.text).not.toContain('WIDER DIFFERENCE');
    const run = await cli(script, [...(await memo(`lawan-${how}.manifest.json`)), '--batch-size', '1', '--out', file(`lawan-${how}-hasil.csv`)], { audit });
    expect(run.code, run.text).toBe(how === 'fails' ? 2 : 1);
    expect(await namesOf(prefix)).toEqual({ A: FIXED, B: how === 'fails' ? 'nama lama' : 'diubah pengguna' });
    expect(run.text).toContain(opened(prefix));
    expect(run.text).toContain(unwritten(prefix));
  });

  it('both opposite rows written: no wider difference is reported', async () => {
    const prefix = await accounts('AB');
    const script = oppositeToy(prefix);
    await cli(script, ['--out', file('lawan-dua.csv')]);
    const run = await cli(script, [...(await memo('lawan-dua.manifest.json')), '--batch-size', '1', '--out', file('lawan-dua-hasil.csv')], { audit });
    expect(run.code, run.text).toBe(0);
    expect(run.text).not.toContain('WIDER DIFFERENCE');
  });

  it('a resumed run that can no longer write the opposite row names the difference the first part opened', async () => {
    const prefix = await accounts('AB');
    const script = oppositeToy(prefix);
    await cli(script, ['--out', file('lawan-lanjut.csv')]);
    const approvalHash = manifestOf('lawan-lanjut.manifest.json').approvalHash ?? '';
    const runId = `${TAG}-lawan-lanjut`;
    await auditRow(REPAIR_RUN, runId, approvalHash);
    await prisma.auditLog.create({
      data: { userId: operator.userId, action: 'rename', entityType: 'Account', entityId: `${prefix}-A`, via: 'repair', viaMeta: { script: SCRIPT, runId, part: 'item', rowKey: `${prefix}-A` } },
    });
    await prisma.account.update({ where: { accountNumber: `${prefix}-A` }, data: { name: FIXED } });
    await prisma.account.update({ where: { accountNumber: `${prefix}-B` }, data: { name: 'diubah pengguna' } });
    const resumed = await cli(script, [...(await memo('lawan-lanjut.manifest.json', runId)), '--resume', runId, '--out', file('lawan-lanjut-hasil.csv')], { audit });
    expect(resumed.code, resumed.text).toBe(1);
    expect(resumed.text).toContain(opened(prefix));
    expect(resumed.text).toContain(unwritten(prefix));
  });

  it('a wider inventory difference names the inventory scripts, not the opposite error of the party', async () => {
    const prefix = await accounts('L');
    const toy = toyScript(prefix);
    const party = { ...DIFFERENCE, before: DIFFERENCE.after, after: DIFFERENCE.before };
    const stock = { ...party, scope: 'register' as const, role: 'Inventory vs GL', key: 'a1', label: '1.4.0' };
    const script: RepairScript = {
      ...toy, impact: undefined, impactTogether: async (_tx, items) => new Map(items.map((i) => [i.row.key, [party, stock]])),
      plan: async (tx, input) => (await toy.plan(tx, input)).map((r) => ({ ...r, impact: [party], detail: { ...r.detail, opposite_rows: 'e11-lain PAY-1' } })),
    };
    writeFileSync(file('sediaan-pilihan.csv'), `key,decision\n${prefix}-L,reclass\n`);
    const lines = (await cli(script, ['--decisions', file('sediaan-pilihan.csv'), '--out', file('sediaan.csv')])).text.split('\n').filter((l) => l.startsWith('WIDER'));
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.includes('AR PT Uji'))).toContain('e11-lain PAY-1');
    const inventory = lines.find((l) => l.includes('Inventory vs GL 1.4.0'));
    expect(inventory).toMatch(/e11-inventory-value-correction.*e11-inventory-gl-align/);
    expect(inventory).not.toContain('e11-lain');
  });

  it('refuses a decisions file without lines, and names the rows that take their default', async () => {
    const prefix = await accounts('CLX');
    const toy = toyScript(prefix);
    writeFileSync(file('kosong.csv'), 'key,decision\n');
    const empty = await cli(toy, ['--decisions', file('kosong.csv'), '--out', file('13.csv')]);
    expect(empty).toMatchObject({ code: 2, text: expect.stringContaining('has no line') });
    expect(readdirSync(dir)).not.toContain('13.manifest.json');
    writeFileSync(file('sebagian.csv'), `key,decision\n${prefix}-C,\n`);
    const partial = await cli(toy, ['--decisions', file('sebagian.csv'), '--out', file('14.csv')]);
    expect(partial.text).toContain(`without a line in the decisions file, default taken (2): ${prefix}-L=reclass, ${prefix}-X=not written`);
    expect(partial.text).toContain(`left blank in the decisions file, default taken (1): ${prefix}-C=skip`);
  });
});
