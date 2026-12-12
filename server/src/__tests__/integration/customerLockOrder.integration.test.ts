/**
 * Integration test: Customer-side lock order of the deposit apply and its cancel against a Receive
 * and against each other (plan step 8 §2.2, PR-8.D1b), on committed fixtures of fiscal year 2332 that
 * the test deletes again. Owned by PR-8.D1b only.
 *
 * Every race pauses the first transaction right after it locked the sales invoice, starts the second
 * (which must wait), then lets the first go on to the accounts it posts. With the order
 * deposit (0) -> AR -> SI -> accounts both finish and neither gets 40P01. Under the old order (the
 * apply locked the invoice before AR; the cancel voided its journal, locking the deposit and AR
 * accounts in id order, before the invoice) the waiting side could hold the deposit account the first
 * one still needed. Each case runs once with the Customer deposit account's id below the AR account's
 * id and once above it, since the journal locks its accounts in id order.
 *
 * Cases: apply vs Receive (either first); cancel of an application vs the apply of a second deposit to
 * the same Invoice (either first; the apply posts AR -> SI -> deposit account, the pattern of a
 * Receive that keeps its overpayment as a deposit, PR-8.P4); cancel vs Receive; apply of the second
 * deposit vs the receivables offset of the first (POST /customer-deposits/:id/refund, either first;
 * the offset used to lock the open invoices before AR and post the deposit account before AR); apply
 * and offset vs a manual journal on AR in the same month (either first; the journal used to take the
 * JV number before AR, while the apply and the offset hold AR when they take theirs); apply vs a
 * journal import whose first group is not on AR and whose second is (either first; the import took
 * the first group's JV number, held until commit, before the second group locked AR). A journal or
 * import that goes first pauses right after its first account row lock instead of an invoice lock.
 * The cancel vs apply case stands in for cancel vs a Receive in deposit mode, which PR-8.P4 adds
 * here once that mode exists (plan step 8, Review PR-8.D1b).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { randomBytes } from 'node:crypto';
import { PrismaClient, type SystemAccountMapping } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  /** Set: the next raw query matching `pattern` (a row lock) runs `hook` right after it. */
  pause: null as null | { pattern: RegExp; hook: () => Promise<void> },
  /** Rows of the next journal import (the file reader is replaced). */
  rows: [] as Record<string, string>[],
}));

/** The app's prisma: committed transactions on the test client, with the pause hook on $queryRaw. */
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const client = state.client;
      if (!client) throw new Error('customerLockOrder test: no client');
      if (key === '$transaction') {
        return (fn: (t: Tx) => Promise<unknown>, opts?: { timeout?: number }) =>
          client.$transaction((t) => fn(withPause(t as Tx)), opts);
      }
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

vi.mock('../../routes/import/shared', () => ({
  upload: { single: () => (req: { file?: unknown }, _res: unknown, next: () => void) => { req.file = { buffer: Buffer.from(''), originalname: 'x.csv' }; next(); } },
  parseFileDetailed: vi.fn(async () => ({ rows: state.rows, numericCells: state.rows.map(() => ({})) })),
  sanitizeCellValue: (v: unknown) => String(v ?? '').trim(),
}));

function withPause(tx: Tx): Tx {
  return new Proxy(tx, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === '$queryRaw' && typeof value === 'function') {
        return async (sql: unknown, ...rest: unknown[]) => {
          const result = await value.call(target, sql, ...rest);
          const text = Array.isArray(sql) ? sql.join('?') : String(sql);
          const pause = state.pause;
          if (pause && pause.pattern.test(text)) {
            state.pause = null;
            await pause.hook();
          }
          return result;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts } from '../../services/systemAccounts';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { applyDepositInTx, cancelApplicationInTx } from '../../services/depositSettlement';
import { cancelTrail } from '../../utils/cancelClaim';
import { createManualJournalInTx } from '../../services/manualJournal';
import customerDepositsRouter from '../../routes/customerDeposits';
import importJournalsRouter from '../../routes/import/journals';
import { callRoute } from '../helpers/routeHarness';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2332;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

type Outcome = { ok: true } | { ok: false; code?: string; message: string };

const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(
  () => ({ ok: true as const }),
  (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }),
);

/** Reports whether `p` is still pending after `ms`: the second transaction must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

const INVOICE_LOCK = /FROM sales_invoices[\s\S]*FOR UPDATE/;
const ACCOUNT_LOCK = /FROM accounts[\s\S]*FOR UPDATE/;

/**
 * Starts `first`, pauses it right after its first lock matching `pauseOn` (default: its sales invoice
 * lock), starts `second` (which must wait), then lets `first` post. Both outcomes are returned once
 * both transactions ended.
 */
async function race(first: () => Promise<Outcome>, second: () => Promise<Outcome>, pauseOn = INVOICE_LOCK): Promise<[Outcome, Outcome]> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reachedNow!: () => void;
  const reached = new Promise<void>((r) => { reachedNow = r; });
  state.pause = {
    pattern: pauseOn,
    hook: async () => {
      reachedNow();
      await held;
    },
  };
  const a = first();
  // A first transaction that ends before its pause (e.g. refused) fails here instead of hanging.
  const early = await Promise.race([reached.then(() => null), a]);
  if (early) {
    state.pause = null;
    throw new Error(`race: the first transaction ended before its pause: ${JSON.stringify(early)}`);
  }
  const b = second();
  expect(await stillPending(b)).toBe(true);
  release();
  return Promise.all([a, b]);
}

/** A UUID that sorts before (low) or after (high) every other account id. */
/** Roles the fixture maps to its own leaf accounts; the previous rows are put back at cleanup. */
const MAPPED_ROLES = ['CUSTOMER_DEPOSIT', 'COGS'];

const edgeId = (edge: 'low' | 'high') => {
  const tail = randomBytes(6).toString('hex');
  return edge === 'low' ? `00000000-0000-4000-8000-${tail}` : `ffffffff-ffff-4fff-bfff-${tail}`;
};

/**
 * Committed fixture, year 2332: a Customer, a Customer deposit account whose id sorts `edge` of the AR
 * account's (mapped to CUSTOMER_DEPOSIT for the test), a leaf COGS account and an income account for
 * the manual journal, two deposits of 30 jt (1 Mar) and an Invoice of 100 jt (5 Mar), and one
 * application of 10 jt of the first deposit (31 Mar). The previous mapping and the stored balance of
 * every shared account a fixture journal touched (AR, cash, the invoice's revenue) are restored at
 * cleanup, also when a delete fails.
 */
async function committedSetup(edge: 'low' | 'high') {
  const db = prisma as unknown as Tx;
  const ar = await systemAccounts.getAccount('AR');
  const cash = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  const balances = new Map((await prisma.account.findMany({ select: { id: true, balance: true } })).map((a) => [a.id, a.balance]));
  const mappings: SystemAccountMapping[] = await prisma.systemAccountMapping.findMany({ where: { role: { in: MAPPED_ROLES } } });
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const fy = await createFiscalYear(db, { year: YEAR });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const depositAccount = await prisma.account.create({
    data: { id: edgeId(edge), name: `IT-LOCK UM ${t}`, accountNumber: `IT-LOCK-UM-${t}`, accountType: 'LIABILITY', rootType: 'LIABILITY' },
  });
  expect(edge === 'low' ? depositAccount.id < ar.id : depositAccount.id > ar.id).toBe(true);
  // A database may map COGS to a group account, which the sales invoice submit refuses.
  const cogsAccount = await prisma.account.create({
    data: { name: `IT-LOCK HPP ${t}`, accountNumber: `IT-LOCK-COGS-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
  });
  const incomeAccount = await prisma.account.create({
    data: { name: `IT-LOCK Pendapatan ${t}`, accountNumber: `IT-LOCK-INC-${t}`, accountType: 'REVENUE', rootType: 'REVENUE' },
  });
  const customer = await prisma.party.create({ data: { name: `IT-LOCK Customer ${t}`, partyType: 'Customer', isActive: true } });
  /** The importer: its own role with the journal right (the built-in roles are not in a CI database). */
  let importer: { userId: string; role: string } | null = null;

  /** Deletes by the Customer, the fiscal year and the deposit account; runs as well when the setup fails halfway. */
  const cleanup = async () => {
    state.pause = null;
    const partyId = customer.id;
    const fixtureAccountIds = [depositAccount.id, cogsAccount.id, incomeAccount.id];
    const journalWhere = { OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId } } }, { items: { some: { accountId: { in: fixtureAccountIds } } } }] };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    const touched = await prisma.journalItem.findMany({ where: { journalEntryId: { in: journalIds } }, select: { accountId: true }, distinct: ['accountId'] });
    const shared = [...new Set([ar.id, cash.id, ...touched.map((i) => i.accountId)])].filter((id) => balances.has(id));
    try {
      await prisma.customerDepositApplication.deleteMany({ where: { depositPayment: { partyId } } });
      // payment_allocations is append-only once PR-8.P2 is in the base (wave 10, before this PR): at
      // that merge these two deletes become purgePayments(prisma, { partyId }) (helpers/paymentPurge.ts).
      await prisma.paymentAllocation.deleteMany({ where: { payment: { partyId } } });
      await prisma.paymentSplit.deleteMany({ where: { payment: { partyId } } });
      await prisma.payment.deleteMany({ where: { partyId } });
      await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: { partyId } } });
      await prisma.salesInvoice.deleteMany({ where: { partyId } });
      await prisma.accountingLedgerEntry.deleteMany({
        where: { OR: [{ fiscalYearId: fy.id }, { partyId }, { accountId: { in: fixtureAccountIds } }, { referenceId: { in: journalIds } }] },
      });
      await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
      await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    } finally {
      // The shared mappings and stored balances go back even when a delete above fails.
      await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
      for (const m of mappings) await prisma.systemAccountMapping.create({ data: m });
      for (const id of shared) await prisma.account.update({ where: { id }, data: { balance: balances.get(id) } });
      systemAccounts.invalidateCache();
    }
    await prisma.account.deleteMany({ where: { id: { in: fixtureAccountIds } } });
    if (importer) {
      await prisma.user.delete({ where: { id: importer.userId } });
      await prisma.role.delete({ where: { key: importer.role } }); // permissions and capabilities cascade
    }
    await prisma.party.delete({ where: { id: partyId } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
  };

  const committed = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 30000 });
  const build = async () => {
    await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
    await prisma.systemAccountMapping.create({ data: { role: 'CUSTOMER_DEPOSIT', accountId: depositAccount.id } });
    await prisma.systemAccountMapping.create({ data: { role: 'COGS', accountId: cogsAccount.id } });
    systemAccounts.invalidateCache();
    importer = await createCapUser(db, ['journal.control'], { perms: { journal: 'edit' } });
    const deposit = (amount: number) => committed((tx) => submitPaymentInTx(tx, {
      date: day('03-01'), partyId: customer.id, paymentType: 'CustomerDeposit', accountId: cash.id, amount,
    }, user.id));
    const dp1 = await deposit(30 * JT);
    const dp2 = await deposit(30 * JT);
    const invoice = await committed((tx) => submitSalesInvoiceInTx(tx, {
      date: day('03-05'), partyId: customer.id,
      items: [{ itemName: 'IT-LOCK jasa', itemType: 'service', quantity: 1, rate: 100 * JT }],
    }, user.id));
    const application = await committed((tx) => applyDepositInTx(tx, {
      side: 'CUSTOMER', depositId: dp1.payment.id, invoiceId: invoice.id, amount: 10 * JT, date: day('03-31'), userId: user.id,
    }));
    return { dp1, dp2, invoice, application };
  };

  let built: Awaited<ReturnType<typeof build>>;
  try {
    built = await build();
  } catch (e) {
    await cleanup();
    throw e;
  }
  const { dp1, dp2, invoice, application } = built;

  const applySecond = () => outcome(appPrisma.$transaction((tx: Tx) => applyDepositInTx(tx, {
    side: 'CUSTOMER', depositId: dp2.payment.id, invoiceId: invoice.id, amount: 20 * JT, date: day('03-31'), userId: user.id,
  }), { timeout: 30000 }));
  const cancelFirst = () => outcome(appPrisma.$transaction((tx: Tx) => cancelApplicationInTx(tx, {
    side: 'CUSTOMER', applicationId: application.id, trail: cancelTrail(user.id, 'uji urutan kunci'),
  }), { timeout: 30000 }));
  const receive = () => outcome(appPrisma.$transaction((tx: Tx) => submitPaymentInTx(tx, {
    date: day('04-01'), partyId: customer.id, paymentType: 'Receive', accountId: cash.id, amount: 15 * JT,
  }, user.id), { timeout: 30000 }));

  const offsetFirst = async (): Promise<Outcome> => {
    const r = await callRoute(customerDepositsRouter, 'post', '/:id/refund', {
      params: { id: dp1.payment.id }, userId: user.id,
      body: { date: day('03-31'), offsetAmount: 5 * JT, cashAmount: 0 },
    });
    return r.status === 200 ? { ok: true } : { ok: false, message: `${r.status} ${JSON.stringify(r.body)}` };
  };

  /** A manual journal of 1 jt on 20 Mar, in the apply's JV month: DR AR (the Customer) / CR income. */
  const manualArJournal = () => outcome(appPrisma.$transaction((tx: Tx) => createManualJournalInTx(tx, {
    date: day('03-20'), narration: 'IT-LOCK jurnal piutang',
    items: [
      { accountId: ar.id, partyId: customer.id, debit: JT, credit: 0 },
      { accountId: incomeAccount.id, debit: 0, credit: JT },
    ],
  }, { userId: user.id, sourceType: 'MANUAL', canControl: true }), { timeout: 30000 }));

  /**
   * A journal import of two groups in the apply's JV month: 10 Mar DR cash / CR income (no AR), then
   * 12 Mar DR AR (the Customer) / CR income, 1 jt each. The first group's JV number stays locked
   * until commit, so the import must lock AR before it, not at the second group.
   */
  const importArJournals = async (): Promise<Outcome> => {
    const row = (date: string, narration: string, accountNumber: string, debit: number, credit: number, partyCode = '') =>
      ({ date, narration, accountNumber, debit: String(debit), credit: String(credit), description: '', ref: '', partyCode });
    state.rows = [
      row(day('03-10'), 'IT-LOCK impor kas', cash.accountNumber, JT, 0),
      row(day('03-10'), 'IT-LOCK impor kas', incomeAccount.accountNumber, 0, JT),
      row(day('03-12'), 'IT-LOCK impor piutang', ar.accountNumber, JT, 0, customer.name),
      row(day('03-12'), 'IT-LOCK impor piutang', incomeAccount.accountNumber, 0, JT),
    ];
    const r = await callRoute(importJournalsRouter, 'post', '/journals', importer!);
    return r.status === 200 && r.body?.success === 2 ? { ok: true } : { ok: false, message: `${r.status} ${JSON.stringify(r.body)}` };
  };

  const outstanding = async () => money((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).outstanding.toString());
  const counter = async () => money((await prisma.party.findUniqueOrThrow({ where: { id: customer.id } })).customerDepositBalance.toString());
  const assertClean = () => assertArApClean(db, [customer.id]);

  return { applySecond, cancelFirst, receive, offsetFirst, manualArJournal, importArJournals, outstanding, counter, assertClean, cleanup };
}

type Fixture = Awaited<ReturnType<typeof committedSetup>>;

/** Runs `fn` on a fresh committed fixture with only the Date clock in the fixture year, then deletes it. */
async function withFixture(edge: 'low' | 'high', fn: (f: Fixture) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day('06-30')}T12:00:00+07:00`));
  try {
    const f = await committedSetup(edge);
    try {
      expect(await f.outstanding()).toBe('90000000.00');
      await fn(f);
      await f.assertClean();
    } finally {
      await f.cleanup();
    }
  } finally {
    vi.useRealTimers();
  }
}

const OK = { ok: true };

d.each([
  ['below', 'low'],
  ['above', 'high'],
] as const)('Customer lock order with the deposit account id %s the AR account id (committed fixtures)', (_label, edge) => {
  it('apply first, then a Receive of the same Customer: both pass, no 40P01', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.applySecond, f.receive)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('55000000.00');
      expect(await f.counter()).toBe('30000000.00');
    });
  });

  it('Receive first, then the apply: both pass, no 40P01', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.receive, f.applySecond)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('55000000.00');
      expect(await f.counter()).toBe('30000000.00');
    });
  });

  it('application cancel first, then the apply of a second deposit to the same Invoice: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.cancelFirst, f.applySecond)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('80000000.00');
      expect(await f.counter()).toBe('40000000.00');
    });
  });

  it('apply of a second deposit first, then the application cancel: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.applySecond, f.cancelFirst)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('80000000.00');
      expect(await f.counter()).toBe('40000000.00');
    });
  });

  it('application cancel first, then a Receive: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.cancelFirst, f.receive)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('85000000.00');
      expect(await f.counter()).toBe('60000000.00');
    });
  });

  it('receivables offset of the first deposit first, then the apply of the second: both pass, no 40P01', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.offsetFirst, f.applySecond)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('65000000.00');
      expect(await f.counter()).toBe('25000000.00');
    });
  });

  it('apply of the second deposit first, then the receivables offset of the first: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.applySecond, f.offsetFirst)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('65000000.00');
      expect(await f.counter()).toBe('25000000.00');
    });
  });

  it('apply first, then a manual journal on AR in the same month: both pass, no 40P01', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.applySecond, f.manualArJournal)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('70000000.00');
      expect(await f.counter()).toBe('30000000.00');
    });
  });

  it('manual journal on AR first, then the apply: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.manualArJournal, f.applySecond, ACCOUNT_LOCK)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('70000000.00');
      expect(await f.counter()).toBe('30000000.00');
    });
  });

  it('journal import [no AR, AR] first, then the apply in the same month: both pass, no 40P01', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.importArJournals, f.applySecond, ACCOUNT_LOCK)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('70000000.00');
      expect(await f.counter()).toBe('30000000.00');
    });
  });

  it('apply first, then a journal import [no AR, AR] in the same month: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.applySecond, f.importArJournals)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('70000000.00');
      expect(await f.counter()).toBe('30000000.00');
    });
  });

  it('receivables offset first, then a manual journal on AR in the same month: both pass, no 40P01', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.offsetFirst, f.manualArJournal)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('85000000.00');
      expect(await f.counter()).toBe('45000000.00');
    });
  });

  it('manual journal on AR first, then the receivables offset: both pass', async () => {
    await withFixture(edge, async (f) => {
      expect(await race(f.manualArJournal, f.offsetFirst, ACCOUNT_LOCK)).toEqual([OK, OK]);
      expect(await f.outstanding()).toBe('85000000.00');
      expect(await f.counter()).toBe('45000000.00');
    });
  });
});
