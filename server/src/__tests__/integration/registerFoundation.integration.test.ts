/**
 * Register foundation (plan step 10 §2.2, §2.5; PR-10.F1), fixture year 2432.
 *
 * - The DEP and FA series start at 0001 next to numbers of the old shape (DEP-000123, FA-0009).
 * - Two parallel transactions reserving several months in opposite input order neither deadlock nor
 *   take the same number.
 * - postJournalInTx forwards a reserved entry number and a rule per account.
 * - accountHolding names the account that holds a guarantee's balance after remaps and a sweep made
 *   through the real System Accounts routes, stays put for a move without a reclass, and follows the
 *   reclass of the other role once that one leaves the shared account with the whole balance.
 * - The asset_disposal_role migration (and the seed) maps 8.6 only when it is the seeded account and
 *   the role has no mapping.
 *
 * Rollback transactions, except the parallel test, which commits a fiscal year and journals and
 * deletes them again.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { generateDocumentNumber, reserveDocumentNumbers } from '../../utils/documentNumber';
import { postJournalInTx } from '../../services/paymentRequestService';
import { ACCOUNT_CONTROL, DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { accountHolding, loadRoleTrail } from '../../services/ledger/roleAccountTrail';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { lockAccounts } from '../../services/coa/accountStructure';
import systemAccountsRouter from '../../routes/systemAccounts';
import projectGuaranteesRouter from '../../routes/projectGuarantees';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, leaf } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createRegisterWorld, depositGuarantee, journalTemplate, mapRegisterRole, paidAdvance, registerAsset,
  type RegisterWorld,
} from '../helpers/registerFixture';

const PRISMA_DIR = join(__dirname, '../../../prisma');
const MIGRATION_SQL = readFileSync(join(PRISMA_DIR, 'migrations/20261204610000_asset_disposal_role/migration.sql'), 'utf8');
// prisma/ sits outside tsconfig rootDir (src), so the seed helper is loaded at runtime.
const seedMapping = (tx: Tx) =>
  import(/* @vite-ignore */ join(PRISMA_DIR, 'seedAssetDisposal.ts')).then((m) => m.seedAssetDisposalMapping(tx) as Promise<boolean>);

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2432;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const utc = (md: string) => new Date(`${day(md)}T00:00:00.000Z`);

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

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** Only the Date clock moves: a reclass is dated today and compared with the document's creation time. */
const clockAt = (md: string) => vi.setSystemTime(new Date(`${day(md)}T10:00:00+07:00`));

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  clockAt('01-05');
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

const glOf = async (tx: Tx, accountId: string, asOf: string): Promise<number> =>
  Number((await accountBalancesAsOf(tx, asOf, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

d('DEP and FA number series', () => {
  it('start at 0001 next to old numbers and continue from there', async () => {
    await inRollback(async (tx) => {
      const w = await createRegisterWorld(tx, Y);
      const asset = await registerAsset(w, { day: day('01-10'), cost: 12 * JT, months: 12 });
      if ((await tx.fixedAsset.count({ where: { assetNumber: 'FA-0009' } })) === 0) {
        await tx.fixedAsset.update({ where: { id: asset.id }, data: { assetNumber: 'FA-0009' } });
      }
      const journal = (entryNumber: string) => tx.journalEntry.create({
        data: { entryNumber, date: utc('02-01'), narration: 'IT-RG', status: 'Submitted', fiscalYearId: w.fy.id, createdBy: w.userId },
      });
      if ((await tx.journalEntry.count({ where: { entryNumber: 'DEP-000123' } })) === 0) await journal('DEP-000123');

      expect(await generateDocumentNumber(tx, 'DEP', utc('02-01'), w.fy.id)).toBe(`DEP-${Y}02-0001`);
      expect(await generateDocumentNumber(tx, 'FA', utc('02-01'), w.fy.id)).toBe(`FA-${Y}02-0001`);

      const [[first], [march], [second]] = await reserveDocumentNumbers(tx, [
        { prefix: 'DEP', date: utc('02-01'), count: 1 },
        { prefix: 'DEP', date: utc('03-01'), count: 1 },
        { prefix: 'DEP', date: utc('02-28'), count: 1 },
      ]);
      expect([first, march, second]).toEqual([`DEP-${Y}02-0001`, `DEP-${Y}03-0001`, `DEP-${Y}02-0002`]);
      await journal(first);
      await journal(second);
      expect(await generateDocumentNumber(tx, 'DEP', utc('02-01'), w.fy.id)).toBe(`DEP-${Y}02-0003`);

      await tx.fixedAsset.update({ where: { id: asset.id }, data: { assetNumber: `FA-${Y}02-0001` } });
      expect(await generateDocumentNumber(tx, 'FA', utc('02-01'), w.fy.id)).toBe(`FA-${Y}02-0002`);
    });
  });

  it('two parallel transactions with the months reversed neither deadlock nor share a number', async () => {
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
    const fy = await prisma.$transaction((tx) => createFiscalYear(tx, { year: Y }));
    const pids: number[] = [];
    const waitUntilBlocked = async (index: number) => {
      for (let i = 0; i < 200; i += 1) {
        if (pids[index] !== undefined) {
          const [row] = await prisma.$queryRaw<{ blocked: boolean }[]>`SELECT cardinality(pg_blocking_pids(${pids[index]}::int)) > 0 AS blocked`;
          if (row.blocked) return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`transaction ${index} never waited for a series lock`);
    };
    /** Reserves February and January in the given order, writes the journals and commits. */
    const run = (index: number, months: readonly string[]) => prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      pids[index] = pid;
      const reserved = await reserveDocumentNumbers(tx, months.map((m) => ({ prefix: 'DEP' as const, date: utc(`${m}-01`), count: 2 })));
      for (const [i, numbers] of reserved.entries()) {
        for (const entryNumber of numbers) {
          await tx.journalEntry.create({
            data: { entryNumber, date: utc(`${months[i]}-01`), narration: 'IT-RG paralel', status: 'Submitted', fiscalYearId: fy.id, createdBy: user.id },
          });
        }
      }
      return reserved.flat();
    }, { timeout: 60_000, maxWait: 20_000 });

    const runs: Promise<string[]>[] = [];
    try {
      // A third transaction holds February until both wait: taken in input order, the first would then
      // hold February and want January while the second holds January and wants February.
      await prisma.$transaction(async (tx) => {
        await generateDocumentNumber(tx, 'DEP', utc('02-01'), fy.id);
        runs.push(run(0, ['02', '01']));
        await waitUntilBlocked(0);
        runs.push(run(1, ['01', '02']));
        await waitUntilBlocked(1);
      }, { timeout: 60_000 });
      const numbers = (await Promise.all(runs)).flat();
      expect([...numbers].sort()).toEqual([1, 2].flatMap((m) => [1, 2, 3, 4].map((n) => `DEP-${Y}0${m}-000${n}`)));
    } finally {
      await Promise.allSettled(runs);
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.fiscalYear.delete({ where: { id: fy.id } });
    }
  }, 90_000);
});

d('postJournalInTx with several journals', () => {
  it('posts two months with reserved numbers and a rule for the account the server sets', async () => {
    await inRollback(async (tx) => {
      const w = await createRegisterWorld(tx, Y);
      // A control account, which PAYMENT_REQUEST_RULE refuses; the server vouches for it by rule.
      const control = await leaf(tx, 'KONTROL', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING');
      await mapRegisterRole(tx, 'ACCRUED_PAYABLE', control.id);
      const post = (md: string, entryNumber?: string, withRule = true) => postJournalInTx(tx, {
        date: utc(md), narration: 'IT-RG dua bulan', fiscalYearId: w.fy.id, actorId: w.userId, now: new Date(), entryNumber,
        lines: [
          { accountId: w.accounts.expense.id, debit: 5 * JT, credit: 0, description: 'beban' },
          { accountId: control.id, debit: 0, credit: 5 * JT, description: 'lawan' },
        ],
        lineRules: withRule ? new Map([[control.id, DOCUMENT_RULE]]) : undefined,
      });
      await expect(post('01-31', undefined, false)).rejects.toMatchObject({ code: ACCOUNT_CONTROL });

      const [[jan], [feb]] = await reserveDocumentNumbers(tx, [
        { prefix: 'JV', date: utc('01-31'), count: 1 }, { prefix: 'JV', date: utc('02-28'), count: 1 },
      ]);
      await lockAccounts(tx, [w.accounts.expense.id, control.id]);
      expect((await post('01-31', jan)).entryNumber).toBe(jan);
      expect((await post('02-28', feb)).entryNumber).toBe(feb);
      expect((await post('02-28')).entryNumber).toBe(`JV-${Y}02-0002`);
      expect(await glOf(tx, w.accounts.expense.id, day('01-31'))).toBe(5 * JT);
      expect(await glOf(tx, w.accounts.expense.id, day('12-31'))).toBe(15 * JT);
    });
  });
});

d('role account trail through the System Accounts routes', () => {
  const put = async (userId: string, body: object) => {
    const res = await callRoute(systemAccountsRouter, 'put', '/', { body, userId, role: 'Admin' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.transfers as unknown[];
  };
  const remap = (w: RegisterWorld, accountId: string, role = 'PROJECT_GUARANTEE') =>
    put(w.userId, { mappings: [{ role, accountId }], transferBalance: true, reason: 'Pindah akun register' });

  it('follows the balance over remaps, a sweep and a move without a reclass', async () => {
    await inRollback(async (tx) => {
      const w = await createRegisterWorld(tx, Y);
      const a = w.registers.guarantee.id;
      const [b, c, e, f] = [
        await leaf(tx, 'JAMINAN-B', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
        await leaf(tx, 'JAMINAN-C', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
        await leaf(tx, 'JAMINAN-E', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
        await leaf(tx, 'KASBON-F', 'ASSET', 'CURRENT_ASSET', 'OPERATING'),
      ].map((x) => x.id);
      /** Where the guarantee's own journal put it, and when. */
      const posted = async (guaranteeId: string) => {
        const g = await tx.projectGuarantee.findUniqueOrThrow({ where: { id: guaranteeId } });
        const je = await tx.journalEntry.findUniqueOrThrow({ where: { id: g.journalEntryId! }, include: { items: true } });
        return { accountId: je.items.find((i) => Number(i.debit) > 0)!.accountId, postedAt: je.createdAt };
      };

      clockAt('01-10');
      const kept = await posted((await depositGuarantee(w, { day: day('01-10'), amount: 10 * JT })).id);
      const cancelledId = (await depositGuarantee(w, { day: day('01-10'), amount: 3 * JT })).id;
      expect(kept.accountId).toBe(a);

      clockAt('03-01');
      expect(await remap(w, b)).toHaveLength(1);
      clockAt('04-01');
      const later = await posted((await depositGuarantee(w, { day: day('04-01'), amount: 4 * JT })).id);
      expect(later.accountId).toBe(b);

      // Voiding an old guarantee reverses its own lines, so the former account is left with -3 jt.
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancelled = await callRoute(projectGuaranteesRouter, 'patch', '/:id/cancel', { params: { id: cancelledId }, body: { reason: 'Salah input' }, ...canceller });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await glOf(tx, a, day('12-31'))).toBe(-3 * JT);

      clockAt('05-01');
      expect(await remap(w, c)).toHaveLength(1);
      clockAt('06-01');
      const swept = await callRoute(systemAccountsRouter, 'post', '/:role/sweep', {
        params: { role: 'PROJECT_GUARANTEE' }, body: { reason: 'Sisa batal jaminan' }, userId: w.userId, role: 'Admin',
      });
      expect(swept.status, JSON.stringify(swept.body)).toBe(200);
      expect(swept.body.transfers).toEqual([expect.objectContaining({ fromAccountId: a, toAccountId: c, amount: '-3000000.00' })]);

      // The account is shared with another role: the mapping moves, the balance and the trail do not.
      clockAt('07-01');
      await mapRegisterRole(tx, 'EMPLOYEE_ADVANCE', c);
      expect(await put(w.userId, { mappings: [{ role: 'PROJECT_GUARANTEE', accountId: e }] })).toEqual([]);
      expect(await tx.systemAccountRoleMove.count({ where: { role: 'PROJECT_GUARANTEE', fromAccountId: c, toAccountId: e } })).toBe(1);

      const trail = await loadRoleTrail(tx, 'PROJECT_GUARANTEE');
      const own = trail.steps.filter((s) => [a, b, c, e].includes(s.fromAccountId));
      expect(own.map((s) => [s.fromAccountId, s.toAccountId, s.day])).toEqual([
        [a, b, day('03-01')], [b, c, day('05-01')], [a, c, day('06-01')],
      ]);
      expect(accountHolding(trail, kept)).toBe(c);
      expect(accountHolding(trail, later)).toBe(c);

      // Per day, the GL shows the guarantees on the account the trail names (a void takes the 3 jt back
      // on its own day, so February already shows 10 jt; March carries what the first remap moved).
      for (const [asOf, account, amount] of [['02-28', a, 10], ['03-31', b, 13], ['04-30', b, 17], ['05-31', c, 17], ['06-30', c, 14]] as const) {
        expect(accountHolding(trail, kept, day(asOf)), asOf).toBe(account);
        expect(await glOf(tx, account, day(asOf)), asOf).toBe(amount * JT);
      }
      expect(await glOf(tx, a, day('12-31'))).toBe(0);

      // The other role leaves the shared account last and takes the whole balance along, guarantees
      // included, under its own sourceKey. A guarantee posted to the new account is not touched.
      clockAt('07-10');
      const advance = await paidAdvance(tx, w, { day: day('07-10'), amount: 2 * JT });
      const advancePosted = { accountId: c, postedAt: (await tx.journalEntry.findUniqueOrThrow({ where: { id: advance.journal.id } })).createdAt };
      const onNew = await posted((await depositGuarantee(w, { day: day('07-10'), amount: 5 * JT })).id);
      expect(await glOf(tx, c, day('07-31'))).toBe(16 * JT);
      clockAt('08-01');
      expect(await remap(w, f, 'EMPLOYEE_ADVANCE')).toEqual([
        expect.objectContaining({ role: 'EMPLOYEE_ADVANCE', fromAccountId: c, toAccountId: f, amount: '16000000.00' }),
      ]);
      const shared = await loadRoleTrail(tx, 'PROJECT_GUARANTEE');
      for (const doc of [kept, later]) {
        expect(accountHolding(shared, doc, day('07-31'))).toBe(c);
        expect(accountHolding(shared, doc)).toBe(f);
      }
      expect(accountHolding(shared, onNew)).toBe(e);
      expect(accountHolding(await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE'), advancePosted)).toBe(f);
      for (const [account, amount] of [[c, 0], [f, 16], [e, 5]] as const) {
        expect(await glOf(tx, account, day('12-31'))).toBe(amount * JT);
      }
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
    });
  });
});

d('register fixture', () => {
  it('builds an asset, a template and a paid advance through the real services', async () => {
    await inRollback(async (tx) => {
      const w = await createRegisterWorld(tx, Y);
      const asset = await registerAsset(w, { day: day('01-10'), cost: 12 * JT, months: 12 });
      expect(await tx.depreciationEntry.count({ where: { fixedAssetId: asset.id } })).toBe(12);
      const template = await journalTemplate(w, { nextRunDay: day('02-15'), amount: 500_000, dayOfMonth: 15 });
      expect(template).toMatchObject({ templateType: 'journal', frequency: 'monthly', dayOfMonth: 15 });
      const advance = await paidAdvance(tx, w, { day: day('01-20'), amount: 2 * JT });
      expect(advance.request).toMatchObject({ status: 'PAID', settlementStatus: 'OPEN', requesterId: advance.employeeId });
      expect(await glOf(tx, w.registers.employeeAdvance.id, day('01-31'))).toBe(2 * JT);
      // 12 jt for the asset (NEW_JOURNAL) and 2 jt for the advance.
      expect(await glOf(tx, w.registers.fixedAsset.id, day('01-31'))).toBe(12 * JT);
      expect(await glOf(tx, w.accounts.cash.id, day('01-31'))).toBe(-14 * JT);
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
    });
  });

  it('refuses to report a register as matching while its finder does not exist', async () => {
    await inRollback(async (tx) => {
      await expect(assertRegistersMatchGl(tx, day('12-31'), { registers: ['nothing' as never] })).rejects.toThrow('no finder');
    });
  });
});

d('ASSET_DISPOSAL_GAIN_LOSS on 8.6', () => {
  const ROLE = 'ASSET_DISPOSAL_GAIN_LOSS';
  const SEEDED = { name: 'Laba/Rugi Disposisi Aset', accountNumber: '8.6', accountType: 'EXPENSE', rootType: 'EXPENSE' } as const;

  /** No mapping of the role and no 8.6, whatever the database holds. */
  async function emptyScene(tx: Tx) {
    await tx.systemAccountMapping.deleteMany({ where: { role: ROLE } });
    await tx.account.updateMany({ where: { accountNumber: '8.6' }, data: { accountNumber: `IT-RG-OLD-${Date.now()}` } });
  }
  const mapped = async (tx: Tx) => (await tx.systemAccountMapping.findMany({ where: { role: ROLE } })).map((m) => m.accountId);

  describe.each([
    ['migration', async (tx: Tx) => { await tx.$executeRawUnsafe(MIGRATION_SQL); }],
    ['seed', async (tx: Tx) => { await seedMapping(tx); }],
  ] as const)('%s', (_label, apply) => {
    it('maps the seeded account, once', async () => {
      await inRollback(async (tx) => {
        await emptyScene(tx);
        const acc = await tx.account.create({ data: SEEDED });
        await apply(tx);
        await apply(tx);
        expect(await mapped(tx)).toEqual([acc.id]);
      });
    });

    it('keeps a mapping the accountant chose', async () => {
      await inRollback(async (tx) => {
        await emptyScene(tx);
        await tx.account.create({ data: SEEDED });
        const own = await leaf(tx, 'SENDIRI', 'EXPENSE');
        await tx.systemAccountMapping.create({ data: { role: ROLE, accountId: own.id } });
        await apply(tx);
        expect(await mapped(tx)).toEqual([own.id]);
      });
    });

    it.each([
      ['a group', { isGroup: true }],
      ['inactive', { isActive: false }],
      ['an account with another name', { name: 'Beban Sewa Gudang' }],
      ['not an expense account', { rootType: 'REVENUE', accountType: 'REVENUE' }],
    ] as const)('leaves the role unmapped when 8.6 is %s', async (_case, over) => {
      await inRollback(async (tx) => {
        await emptyScene(tx);
        await tx.account.create({ data: { ...SEEDED, ...over } });
        await apply(tx);
        expect(await mapped(tx)).toEqual([]);
      });
    });
  });
});
