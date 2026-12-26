/**
 * Integration test: cash flow from the ledger (E2-R20, plan step 9 §2.5, PR-9.K1), fixture year 2412.
 *
 * GET /reports/cash-flow through the route, in a rollback transaction on fixture leaves with their
 * report attributes, two of them mapped to CASH (Bank, BNI). Figures are deltas against the same
 * report read before the fixture posts, so other cash in the database does not matter:
 * - an opening balance of Bank 500 jt dated 1 June is not financing in June; it is part of the
 *   opening cash; opening + net change = closing (difference 0) = balance-sheet cash;
 * - a 280 jt receipt net of a 2.5 jt commission is +277.5 jt operating (+280 receivable, -2.5 fee);
 * - an asset with book value 80 jt sold for 100 jt is +100 jt investing, the 20 jt gain included; the
 *   fixed-asset accounts are those of the FIXED_ASSET / ACCUM_DEPRECIATION roles and of the asset
 *   register, so a journal that also holds another non-current INVESTING account (Piutang Owner)
 *   keeps its operating lines in operating;
 * - a transfer Bank -> BNI and a close journal show nothing; a counterpart without a cash flow
 *   category stays in operating and is listed in meta.review;
 * - a close journal that does touch cash (tagged FY_CLOSE or numbered CLOSE-) is no flow either:
 *   its cash shows only in difference;
 * - a CASH-mapped deposit under the fixed-asset attributes (NON_CURRENT_ASSET + INVESTING) is cash,
 *   so a receipt into it stays operating;
 * - invalid dates and a start after the end are 400; volume: 5,000 ledger rows.
 * Every test that posts ends with assertReportsAgree (third check: cash flow = balance-sheet cash),
 * except the close journal on cash, whose difference is the point.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import {
  assertReportsAgree, createReportWorld, leaf, mapCashAccount, postReportJournal, postVolume, type ReportAccount, type ReportWorld,
} from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2412;
const JT = 1_000_000;
/** The volume test posts 5,000 rows through postJournal; the rollback transaction and the test get this long. */
const VOLUME_TIMEOUT = 300_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface CashWorld extends ReportWorld {
  bni: ReportAccount;
  asset: ReportAccount;
  accum: ReportAccount;
  gain: ReportAccount;
  unclassified: ReportAccount;
  retained: ReportAccount;
}

async function inRollback(fn: (tx: Tx, w: CashWorld) => Promise<void>, agree = true) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createReportWorld(tx, Y);
        const w: CashWorld = {
          ...base,
          bni: await leaf(tx, 'BNI', 'ASSET', 'CURRENT_ASSET', 'CASH'),
          asset: await leaf(tx, 'MESIN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
          accum: await leaf(tx, 'AKUM', 'ASSET', 'NON_CURRENT_ASSET', 'NON_CASH'),
          gain: await leaf(tx, 'LABA-JUAL', 'REVENUE', 'OTHER_INCOME', 'OPERATING'),
          unclassified: await leaf(tx, 'LAIN', 'EXPENSE'),
          retained: await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING'),
        };
        await mapCashAccount(tx, w.accounts.cash.id);
        await mapCashAccount(tx, w.bni.id);
        await tx.systemAccountMapping.create({ data: { role: 'FIXED_ASSET', accountId: w.asset.id, sortOrder: 900 } });
        await tx.systemAccountMapping.create({ data: { role: 'ACCUM_DEPRECIATION', accountId: w.accum.id, sortOrder: 900 } });
        await fn(tx, w);
        if (agree) await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: w.fy.startDay });
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: VOLUME_TIMEOUT });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const cashFlow = async (startDate: string, endDate: string) => {
  const r = await callRoute(reportsRouter, 'get', '/cash-flow', { query: { startDate, endDate } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};

const TOTALS = ['openingCash', 'openingBalanceEntries', 'operating', 'investing', 'financing', 'netChange', 'closingCash', 'difference'] as const;
type Totals = Record<(typeof TOTALS)[number], string>;
/** Each total of `after` minus `before`, in rupiah with two decimals. */
const delta = (before: Record<string, number>, after: Record<string, number>): Totals =>
  Object.fromEntries(TOTALS.map((k) => [k, new Decimal(after[k]).sub(before[k]).toFixed(2)])) as Totals;
const rp = (v: number) => new Decimal(v).toFixed(2);
/** Detail rows of the given fixture accounts, as [accountId, amount]. */
const rows = (items: Array<{ accountId: string; amount: number }>, ids: readonly string[]) =>
  items.filter((i) => ids.includes(i.accountId)).map((i) => [i.accountId, rp(i.amount)]);

/** Asset cost 120 jt and 40 jt depreciation in May; June: the acceptance journals of E2-R20. */
async function june(tx: Tx, w: CashWorld) {
  const { cash: bank, capital, receivable, expense } = w.accounts;
  const post = (at: string, lines: Parameters<typeof postReportJournal>[2]['lines'], sourceType?: 'OPENING' | 'FY_CLOSE') =>
    postReportJournal(tx, w, { at, lines, sourceType });
  await post(`${Y}-05-15`, [{ accountId: w.asset.id, debit: 120 * JT }, { accountId: capital.id, credit: 120 * JT }]);
  await post(`${Y}-05-20`, [{ accountId: expense.id, debit: 40 * JT }, { accountId: w.accum.id, credit: 40 * JT }]);
  await post(`${Y}-06-01`, [{ accountId: bank.id, debit: 500 * JT }, { accountId: capital.id, credit: 500 * JT }], 'OPENING');
  await post(`${Y}-06-05`, [{ accountId: bank.id, debit: 200 * JT }, { accountId: capital.id, credit: 200 * JT }]);
  await post(`${Y}-06-10`, [
    { accountId: bank.id, debit: 277.5 * JT }, { accountId: expense.id, debit: 2.5 * JT },
    { accountId: receivable.id, credit: 280 * JT, partyId: w.customer.id },
  ]);
  await post(`${Y}-06-15`, [
    { accountId: w.bni.id, debit: 100 * JT }, { accountId: w.accum.id, debit: 40 * JT },
    { accountId: w.asset.id, credit: 120 * JT }, { accountId: w.gain.id, credit: 20 * JT },
  ]);
  await post(`${Y}-06-20`, [{ accountId: w.bni.id, debit: 50 * JT }, { accountId: bank.id, credit: 50 * JT }]);
  await post(`${Y}-06-22`, [{ accountId: w.unclassified.id, debit: 5 * JT }, { accountId: bank.id, credit: 5 * JT }]);
  await post(`${Y}-06-30`, [{ accountId: capital.id, debit: 10 * JT }, { accountId: w.retained.id, credit: 10 * JT }], 'FY_CLOSE');
}

d('cash flow from the ledger (year 2412)', () => {
  it('acceptance E2-R20: opening balance not financing, 277.5 jt receipt, 100 jt disposal, opening + net = closing', async () => {
    await inRollback(async (tx, w) => {
      const before = await cashFlow(`${Y}-06-01`, `${Y}-06-30`);
      const beforeJuly = await cashFlow(`${Y}-07-01`, `${Y}-07-31`);
      await june(tx, w);
      const after = await cashFlow(`${Y}-06-01`, `${Y}-06-30`);
      const { cash: bank, capital, receivable, expense, revenue } = w.accounts;

      expect(delta(before, after)).toEqual({
        openingCash: rp(500 * JT), openingBalanceEntries: rp(500 * JT),
        operating: rp(272.5 * JT), investing: rp(100 * JT), financing: rp(200 * JT), netChange: rp(572.5 * JT),
        closingCash: rp(1072.5 * JT), difference: rp(0),
      });
      expect(after.difference).toBe(0);
      const ids = [bank.id, w.bni.id, capital.id, receivable.id, expense.id, revenue.id, w.asset.id, w.accum.id, w.gain.id, w.unclassified.id, w.retained.id];
      // The opening journal is not +500 jt financing, and the close journal is not there at all.
      expect(rows(after.details.financing, ids)).toEqual([[capital.id, rp(200 * JT)]]);
      expect(rows(after.details.operating, ids)).toEqual(expect.arrayContaining([
        [receivable.id, rp(280 * JT)], [expense.id, rp(-2.5 * JT)], [w.unclassified.id, rp(-5 * JT)],
      ]));
      expect(rows(after.details.operating, ids)).toHaveLength(3);
      // The whole disposal is investing: cost +120, accumulated depreciation -40, gain +20.
      expect(rows(after.details.investing, ids)).toEqual(expect.arrayContaining([
        [w.asset.id, rp(120 * JT)], [w.accum.id, rp(-40 * JT)], [w.gain.id, rp(20 * JT)],
      ]));
      expect(rows(after.details.investing, ids)).toHaveLength(3);
      expect(after.meta.review.filter((r: { accountId: string }) => r.accountId === w.unclassified.id))
        .toEqual([expect.objectContaining({ cashFlowCategory: null, amount: -5 * JT })]);
      expect(after.meta.cashAccountIds).toEqual(expect.arrayContaining([bank.id, w.bni.id]));
      expect(after.details.operating[0]).toEqual(expect.objectContaining({ name: expect.any(String), amount: expect.any(Number) }));

      // July opens with June's closing cash; the opening balance is no longer inside the range.
      const july = await cashFlow(`${Y}-07-01`, `${Y}-07-31`);
      expect(delta(beforeJuly, july)).toEqual({
        openingCash: rp(1072.5 * JT), openingBalanceEntries: rp(0), operating: rp(0), investing: rp(0), financing: rp(0),
        netChange: rp(0), closingCash: rp(1072.5 * JT), difference: rp(0),
      });
    });
  }, 120_000);

  it('a close journal on cash is no flow: its cash shows only in difference', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-06-01`, `${Y}-06-30`] as const;
      const { cash: bank } = w.accounts;
      const before = await cashFlow(...range);
      await postReportJournal(tx, w, {
        at: `${Y}-06-29`, sourceType: 'FY_CLOSE', lines: [{ accountId: bank.id, debit: 10 * JT }, { accountId: w.retained.id, credit: 10 * JT }],
      });
      // An untagged close journal, recognised by its CLOSE- number (closeJournals.ts).
      const untagged = await postReportJournal(tx, w, {
        at: `${Y}-06-30`, lines: [{ accountId: bank.id, debit: 3 * JT }, { accountId: w.retained.id, credit: 3 * JT }],
      });
      await tx.journalEntry.update({ where: { id: untagged.journal.id }, data: { entryNumber: `CLOSE-IT-RF-${Y}-${untagged.journal.id.slice(0, 8)}` } });
      const after = await cashFlow(...range);
      expect(delta(before, after)).toEqual({
        openingCash: rp(0), openingBalanceEntries: rp(0), operating: rp(0), investing: rp(0), financing: rp(0),
        netChange: rp(0), closingCash: rp(13 * JT), difference: rp(-13 * JT),
      });
      for (const section of ['operating', 'investing', 'financing'] as const) {
        expect(rows(after.details[section], [w.retained.id])).toEqual([]);
      }
    }, false);
  }, 60_000);

  it('a CASH-mapped deposit with fixed-asset attributes is cash, not the fixed asset of the journal', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-07-01`, `${Y}-07-31`] as const;
      const { receivable } = w.accounts;
      // A restricted bank deposit under 1.8 inherits NON_CURRENT_ASSET + INVESTING (#1) and is mapped to CASH (#3).
      const deposit = await leaf(tx, 'JAMINAN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      await mapCashAccount(tx, deposit.id);
      const before = await cashFlow(...range);
      await postReportJournal(tx, w, {
        at: `${Y}-07-10`, lines: [{ accountId: deposit.id, debit: 100 * JT }, { accountId: receivable.id, credit: 100 * JT, partyId: w.customer.id }],
      });
      const after = await cashFlow(...range);
      expect(delta(before, after)).toEqual({
        openingCash: rp(0), openingBalanceEntries: rp(0), operating: rp(100 * JT), investing: rp(0), financing: rp(0),
        netChange: rp(100 * JT), closingCash: rp(100 * JT), difference: rp(0),
      });
      expect(rows(after.details.operating, [receivable.id])).toEqual([[receivable.id, rp(100 * JT)]]);
      expect(rows(after.details.investing, [receivable.id, deposit.id])).toEqual([]);
    });
  }, 60_000);

  it('an owner receivable is not a fixed asset: only its own line of a mixed journal is investing', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-10-01`, `${Y}-10-31`] as const;
      const { cash: bank, expense } = w.accounts;
      // Piutang Owner (1.2.3) carries the attribute pair of a fixed asset, but no fixed-asset role.
      const owner = await leaf(tx, 'PIUTANG-OWNER', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      const before = await cashFlow(...range);
      await postReportJournal(tx, w, { at: `${Y}-10-05`, lines: [
        { accountId: owner.id, debit: 20 * JT }, { accountId: expense.id, debit: 5 * JT }, { accountId: bank.id, credit: 25 * JT },
      ] });
      const after = await cashFlow(...range);
      expect(delta(before, after)).toEqual({
        openingCash: rp(0), openingBalanceEntries: rp(0), operating: rp(-5 * JT), investing: rp(-20 * JT), financing: rp(0),
        netChange: rp(-25 * JT), closingCash: rp(-25 * JT), difference: rp(0),
      });
      expect(rows(after.details.operating, [expense.id])).toEqual([[expense.id, rp(-5 * JT)]]);
      expect(rows(after.details.investing, [owner.id, expense.id])).toEqual([[owner.id, rp(-20 * JT)]]);
    });
  }, 60_000);

  it('a disposal on the accounts of a registered asset is investing whole, also without a role mapping', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-11-01`, `${Y}-11-30`] as const;
      const { cash: bank, capital, expense } = w.accounts;
      const asset = await leaf(tx, 'TRUK', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      const accum = await leaf(tx, 'AKUM-TRUK', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      await tx.fixedAsset.create({ data: {
        assetNumber: `IT-CF-${asset.id.slice(0, 8)}`, name: 'IT-CF truk', category: 'Kendaraan', acquisitionDate: new Date(`${Y}-01-05T10:00:00+07:00`),
        acquisitionCost: 50 * JT, usefulLifeMonths: 60, bookValue: 30 * JT, assetAccountId: asset.id, depreciationAccountId: expense.id,
        accumulatedDepAccountId: accum.id, fiscalYearId: w.fy.id, createdBy: w.userId,
      } });
      await postReportJournal(tx, w, { at: `${Y}-05-15`, lines: [{ accountId: asset.id, debit: 50 * JT }, { accountId: capital.id, credit: 50 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-05-20`, lines: [{ accountId: expense.id, debit: 20 * JT }, { accountId: accum.id, credit: 20 * JT }] });
      const before = await cashFlow(...range);
      const sale = await postReportJournal(tx, w, { at: `${Y}-11-12`, lines: [
        { accountId: bank.id, debit: 36 * JT }, { accountId: accum.id, debit: 20 * JT }, { accountId: asset.id, credit: 50 * JT }, { accountId: w.gain.id, credit: 6 * JT },
      ] });
      const after = await cashFlow(...range);
      expect(delta(before, after)).toMatchObject({ operating: rp(0), investing: rp(36 * JT), financing: rp(0), difference: rp(0) });
      expect(rows(after.details.investing, [w.gain.id])).toEqual([[w.gain.id, rp(6 * JT)]]);

      // 98: linked as the asset's disposal, its three lines become one: the 36 jt received.
      await tx.fixedAsset.updateMany({ where: { assetAccountId: asset.id }, data: { disposalJournalEntryId: sale.journal.id } });
      const linked = await cashFlow(...range);
      expect(delta(before, linked)).toEqual(delta(before, after));
      expect(rows(linked.details.investing, [asset.id, accum.id, w.gain.id])).toEqual([]);
      const saleOf = (r: typeof linked) => r.details.investing.find((x: { kind?: string }) => x.kind === 'assetSale')?.amount ?? 0;
      expect(saleOf(linked) - saleOf(before)).toBe(36 * JT);
    });
  }, 60_000);

  it('refuses invalid dates and a start after the end with 400', async () => {
    await inRollback(async () => {
      expect((await callRoute(reportsRouter, 'get', '/cash-flow', { query: { startDate: `${Y}-02-30` } })).status).toBe(400);
      expect((await callRoute(reportsRouter, 'get', '/cash-flow', { query: { endDate: 'kemarin' } })).status).toBe(400);
      const reversed = await callRoute(reportsRouter, 'get', '/cash-flow', { query: { startDate: `${Y}-07-01`, endDate: `${Y}-06-30` } });
      expect(reversed.status).toBe(400);
      expect(reversed.body.code).toBe('REPORT_RANGE_INVALID');
    }, false);
  }, 60_000);

  it('volume: 5,000 ledger rows on cash are all counted, without a take', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-08-01`, `${Y}-09-30`] as const;
      const before = await cashFlow(...range);
      const total = await postVolume(tx, w, { firstDay: range[0], journals: 50, pairs: 50, debitId: w.accounts.cash.id, creditId: w.accounts.revenue.id });
      const after = await cashFlow(...range);
      const t = total.toFixed(2);
      expect(delta(before, after)).toEqual({
        openingCash: rp(0), openingBalanceEntries: rp(0), operating: t, investing: rp(0), financing: rp(0),
        netChange: t, closingCash: t, difference: rp(0),
      });
      expect(rows(after.details.operating, [w.accounts.revenue.id])).toEqual([[w.accounts.revenue.id, t]]);
    });
  }, VOLUME_TIMEOUT);
});
