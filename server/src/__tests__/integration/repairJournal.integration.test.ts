/**
 * Repair journals, repair revaluation and their impact on parties and registers (plan step 11 §2.3,
 * PR-11.F2), fixture year 2503. Old data is posted onto the fixture's own leaves inside a rollback
 * transaction; every test ends with assertReportsAgree.
 * - postRepairJournal: source, key, day and narration; one journal per key; every refusal code;
 *   `from` lines on the rows without a party and on group or inactive accounts;
 * - the Journal menu cancels none of them;
 * - party-adjust moves the subledger too, and voidRepairJournal puts the party back;
 * - partyImpact / registerImpact foretell what the finders say after the posting;
 * - repairRevaluation keeps the value book equal to the ledger, also at stock 0;
 * - checkRepairJournal (the dry-run) gives the refusal code of every posting made here.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import journalsRouter from '../../routes/journals';
import { JOURNAL_NOT_MANUAL, JOURNAL_REPAIR_USE_UNDO } from '../../services/journalCancelGuard';
import { reverseMovement } from '../../services/inventory/inventoryLedger';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { ACCOUNT_GROUP, DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { findArSubledgerDiffs } from '../../services/ledger/arSubledgerCheck';
import { isRepairSourceKey } from '../../services/ledger/journalSource';
import { manualPartyAdjustments } from '../../services/ledger/partyAdjustments';
import { PARTY_NOT_ALLOWED, PARTY_TYPE_MISMATCH } from '../../services/ledger/partyRules';
import { findAccruedPayableDiffs } from '../../services/purchasing/purchaseSubledgerCheck';
import { findFixedAssetRegisterDiffs } from '../../services/assets/fixedAssetRegisterCheck';
import { findGuaranteeRegisterDiffs } from '../../services/guarantees/guaranteeRegisterCheck';
import { invalidatePermissionCache } from '../../services/permissionService';
import { partyImpact, registerImpact, worsens, type ImpactRow } from '../../services/repair/repairImpact';
import {
  REPAIR_CASH_ACCOUNT, REPAIR_CLOSED_YEAR_PL, REPAIR_FROM_EXCEEDS_BALANCE, REPAIR_INVENTORY_ACCOUNT, REPAIR_JOURNAL_NOT_FOUND,
  REPAIR_ORIGIN_NOT_FOUND, REPAIR_PARTY_REQUIRED, REPAIR_REGISTER_ACCOUNT, REPAIR_UNDO_PERIOD_CLOSED,
  checkRepairJournal, claimRepairKey, postRepairJournal, voidRepairJournal, type RepairJournalInput, type RepairJournalLine,
} from '../../services/repair/repairJournal';
import {
  REPAIR_REVALUATION_CHANGED, REPAIR_REVALUATION_NO_EFFECT, REPAIR_REVALUATION_REFERENCE, planRepairRevaluation, repairRevaluation,
} from '../../services/repair/repairRevaluation';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { systemAccounts } from '../../services/systemAccounts';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { PERIOD_CLOSED, PERIOD_LOCKED } from '../../utils/periodGuard';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, leaf, postReportJournal, type ReportAccount, type ReportLine } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createAsset, createAssetAccounts, createRegisterWorld, depositGuarantee, mapRegisterRole, registerDifferences, type RegisterWorld,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2503;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const TODAY = day('06-15');
const CTX = { script: 'e11-it-repair', runId: 'run-it-1' };
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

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

interface World extends RegisterWorld {
  customerDeposit: ReportAccount;
}

/** The register world with AR, AP, CUSTOMER_DEPOSIT and COGS on its own leaves, today 15 June. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T10:00:00+07:00`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      const w: World = { ...base, customerDeposit: await leaf(tx, 'UM-CUST', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING') };
      await mapRegisterRole(tx, 'AR', w.accounts.receivable.id);
      await mapRegisterRole(tx, 'AP', w.accounts.payable.id);
      await mapRegisterRole(tx, 'CUSTOMER_DEPOSIT', w.customerDeposit.id);
      await mapRegisterRole(tx, 'COGS', w.accounts.cogs.id);
      await fn(tx, w);
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  }
}

let seq = 0;
/** A repair journal of the fixture, for a new finding unless `over` names one. The dry-run check must foretell the outcome, the period aside. */
async function repair(tx: Tx, w: World, lines: RepairJournalLine[], over: Partial<RepairJournalInput> = {}) {
  seq += 1;
  const input: RepairJournalInput = { kind: 'reclass', id: `F-${seq}`, narration: 'uji', lines, createdBy: w.userId, ...over };
  const foretold = (await checkRepairJournal(tx, input))?.code ?? null;
  try {
    const posted = await postRepairJournal(tx, CTX, input);
    if (posted.created) expect(foretold).toBeNull();
    return posted;
  } catch (err) {
    if (err instanceof BusinessError && err.code !== PERIOD_CLOSED && err.code !== PERIOD_LOCKED) expect(foretold).toBe(err.code);
    throw err;
  }
}

const dr = (accountId: string, amount: number, over: Partial<RepairJournalLine> = {}): RepairJournalLine => ({ accountId, debit: amount, ...over });
const cr = (accountId: string, amount: number, over: Partial<RepairJournalLine> = {}): RepairJournalLine => ({ accountId, credit: amount, ...over });

const old = (tx: Tx, w: World, lines: ReportLine[]) =>
  postReportJournal(tx, w, { at: day('02-10'), lines, sourceType: 'SYSTEM_DOC', accountRule: DOCUMENT_RULE });

/** The year before the fixture year, open until `close` ends it. */
const priorYear = async (tx: Tx) => {
  const { id } = await createFiscalYear(tx, { year: Y - 1 });
  return { id, close: () => tx.fiscalYear.update({ where: { id }, data: { isClosed: true } }) };
};

const refused = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code });
const balance = async (tx: Tx, id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).balance.toString();
const party = (tx: Tx, id: string) =>
  tx.party.findUniqueOrThrow({ where: { id }, select: { receivableOutstanding: true, outstandingAmount: true } });
const figures = (rows: readonly ImpactRow[]) => rows.map((r) => [r.role, r.key, r.before.toFixed(2), r.after.toFixed(2)]);

d('postRepairJournal', () => {
  it('posts SYSTEM_DOC on the business day of the apply, once per finding, and again after an undo', async () => {
    await inWorld(async (tx, w) => {
      const lines = [dr(w.accounts.expense.id, JT), cr(w.accounts.capital.id, JT)];
      // 31 August 17:30 UTC is 1 September in WIB.
      const input = { id: 'JE-1', now: new Date(`${day('08-31')}T17:30:00.000Z`) };
      const first = await repair(tx, w, lines, input);
      const je = await tx.journalEntry.findUniqueOrThrow({ where: { id: first.journalId } });
      expect(je).toMatchObject({
        sourceType: 'SYSTEM_DOC', sourceKey: 'REPAIR:e11-it-repair:reclass:JE-1', status: 'Submitted', createdBy: w.userId,
        narration: 'Perbaikan data lama (e11-it-repair): uji', date: new Date(`${day('09-01')}T00:00:00.000Z`), submittedAt: input.now,
      });
      expect(isRepairSourceKey(je.sourceKey)).toBe(true);
      expect(first.created).toBe(true);

      expect(await repair(tx, w, lines, input)).toEqual({ ...first, created: false });
      expect(await balance(tx, w.accounts.expense.id)).toBe(String(JT));

      expect(await voidRepairJournal(tx, first.journalId, cancelTrail(w.userId, 'undo uji'))).toBe(true);
      expect(await balance(tx, w.accounts.expense.id)).toBe('0');
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: first.journalId } }))
        .toMatchObject({ status: 'Cancelled', cancelledById: w.userId, cancelReason: 'undo uji' });
      expect(await voidRepairJournal(tx, first.journalId)).toBe(false);
      expect(await repair(tx, w, lines, input)).toMatchObject({ created: true });
    });
  });

  it('refuses cash, an unbalanced journal, a party off the subledger accounts and a ":" in the key', async () => {
    await inWorld(async (tx, w) => {
      const { cash, expense, capital } = w.accounts;
      await refused(repair(tx, w, [dr(expense.id, 5), cr(cash.id, 5)]), REPAIR_CASH_ACCOUNT);
      await refused(repair(tx, w, [dr(expense.id, 5), cr(capital.id, 4)]), 'JOURNAL_UNBALANCED');
      await refused(repair(tx, w, [dr(expense.id, 5, { partyId: w.customer.id }), cr(capital.id, 5)]), PARTY_NOT_ALLOWED);
      await expect(repair(tx, w, [dr(expense.id, 5), cr(capital.id, 5)], { id: 'JE:1' })).rejects.toThrow(/no ":"/);
      await expect(repair(tx, w, [dr(expense.id, 5), cr(capital.id, 5)], { kind: 'Re_class' })).rejects.toThrow(/must match/);
      expect(await tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } })).toBe(0);
    });
  });

  it('refuses a bank that left the CASH role', async () => {
    await inWorld(async (tx, w) => {
      const bank = await leaf(tx, 'BANK LAMA', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      const lines = [dr(w.accounts.expense.id, 5), cr(bank.id, 5)];
      expect(await checkRepairJournal(tx, { lines })).toBeNull();
      await tx.bankReconciliation.create({ data: { accountId: bank.id, statementDate: new Date(`${Y}-02-28`), statementBalance: 0, status: 'Completed', createdBy: w.userId } });
      await refused(repair(tx, w, lines), REPAIR_CASH_ACCOUNT);
    });
  });

  it('refuses a closed or locked day', async () => {
    await inWorld(async (tx, w) => {
      const lines = [dr(w.accounts.expense.id, 5), cr(w.accounts.capital.id, 5)];
      await createFiscalYear(tx, { year: Y - 1, isClosed: true });
      await refused(repair(tx, w, lines, { date: new Date(`${Y - 1}-12-31T00:00:00.000Z`) }), PERIOD_CLOSED);
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date) VALUES (1, ${TODAY}::date) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      await refused(repair(tx, w, lines), PERIOD_LOCKED);
    });
  });

  it('needs a party on receivable, payable and deposit accounts, except to take off the rows without one', async () => {
    await inWorld(async (tx, w) => {
      const { receivable, payable, capital } = w.accounts;
      for (const id of [receivable.id, payable.id, w.customerDeposit.id]) {
        await refused(repair(tx, w, [dr(id, 5), cr(capital.id, 5)]), REPAIR_PARTY_REQUIRED);
      }
      // 100 without a party next to 500 of the Customer: only the 100 can be taken without naming one.
      await old(tx, w, [{ accountId: receivable.id, debit: 100 }, { accountId: receivable.id, debit: 500, partyId: w.customer.id }, { accountId: capital.id, credit: 600 }]);
      const from = (amount: number) => cr(receivable.id, amount, { from: true });
      const to = (amount: number) => dr(receivable.id, amount, { partyId: w.customer.id });
      await refused(repair(tx, w, [from(100.01), to(100.01)]), REPAIR_FROM_EXCEEDS_BALANCE);
      await refused(repair(tx, w, [from(60), from(60), to(120)]), REPAIR_FROM_EXCEEDS_BALANCE);
      await refused(repair(tx, w, [dr(receivable.id, 10, { from: true }), cr(receivable.id, 10, { partyId: w.customer.id })]), REPAIR_FROM_EXCEEDS_BALANCE);
      await refused(repair(tx, w, [cr(receivable.id, 100), to(100)]), REPAIR_PARTY_REQUIRED);

      await repair(tx, w, [from(100), to(100)], { partyAdjust: true });
      const [bucket] = await tx.$queryRaw<{ net: string }[]>`
        SELECT COALESCE(SUM(debit - credit), 0)::text AS net FROM accounting_ledger_entries
         WHERE account_id = ${receivable.id} AND party_id IS NULL AND is_cancelled = false`;
      expect(Number(bucket.net)).toBe(0);
      await refused(repair(tx, w, [from(1), to(1)]), REPAIR_FROM_EXCEEDS_BALANCE);
    });
  });

  it('empties a group or inactive account through from lines only, up to its balance', async () => {
    await inWorld(async (tx, w) => {
      const { expense, capital } = w.accounts;
      const [group, inactive, otherGroup] = [await leaf(tx, 'GRUP', 'EXPENSE', 'OPERATING_EXPENSE'), await leaf(tx, 'NONAKTIF', 'EXPENSE', 'OPERATING_EXPENSE'), await leaf(tx, 'GRUP-2', 'EXPENSE')];
      await old(tx, w, [{ accountId: group.id, debit: 300 }, { accountId: inactive.id, debit: 200 }, { accountId: capital.id, credit: 500 }]);
      await tx.account.updateMany({ where: { id: { in: [group.id, otherGroup.id] } }, data: { isGroup: true } });
      await tx.account.update({ where: { id: inactive.id }, data: { isActive: false } });

      await refused(repair(tx, w, [cr(group.id, 300.01, { from: true }), dr(expense.id, 300.01)]), REPAIR_FROM_EXCEEDS_BALANCE);
      await refused(repair(tx, w, [cr(otherGroup.id, 1, { from: true }), dr(expense.id, 1)]), REPAIR_FROM_EXCEEDS_BALANCE);
      await refused(repair(tx, w, [cr(group.id, 300, { from: true }), dr(otherGroup.id, 300)]), ACCOUNT_GROUP);
      await refused(repair(tx, w, [cr(group.id, 200, { from: true }), cr(group.id, 100), dr(expense.id, 300)]), ACCOUNT_GROUP);
      // A back-dated line may not take what came only later.
      await refused(repair(tx, w, [cr(group.id, 300, { from: true }), dr(expense.id, 300)], { date: new Date(`${day('01-20')}T00:00:00.000Z`) }), REPAIR_FROM_EXCEEDS_BALANCE);

      await repair(tx, w, [cr(group.id, 300, { from: true }), cr(inactive.id, 200, { from: true }), dr(expense.id, 500)]);
      expect([await balance(tx, group.id), await balance(tx, inactive.id), await balance(tx, expense.id)]).toEqual(['0', '0', '500']);
      // Nor what was there on its day and has left since.
      await refused(repair(tx, w, [cr(group.id, 300, { from: true }), dr(expense.id, 300)], { date: new Date(`${day('03-01')}T00:00:00.000Z`) }), REPAIR_FROM_EXCEEDS_BALANCE);
      await tx.account.updateMany({ where: { id: group.id }, data: { isGroup: false } });
    });
  });

  it('refuses inventory without its value row: the role, an item account, and a sibling without an item', async () => {
    await inWorld(async (tx, w) => {
      const role = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'INVENTORY' }, select: { account: true } });
      expect(role.account.parentId).not.toBeNull();
      const sibling = await leaf(tx, 'SED-SAUDARA', 'ASSET');
      await tx.account.update({ where: { id: sibling.id }, data: { parentId: role.account.parentId } });
      const { accountId } = await stockItem(tx, w, 0, 0);
      for (const id of [role.account.id, accountId, sibling.id]) {
        await refused(repair(tx, w, [dr(id, 5), cr(w.accounts.capital.id, 5)]), REPAIR_INVENTORY_ACCOUNT);
      }
      await repair(tx, w, [dr(accountId, 5), cr(w.accounts.capital.id, 5)], { allowInventory: 'align' });
      expect(await balance(tx, accountId)).toBe('5');
    });
  });

  it('keeps an error of a closed year out of income and expense unless the row names the account (#17)', async () => {
    await inWorld(async (tx, w) => {
      const { revenue, expense, capital } = w.accounts;
      const origin = { fiscalYearId: w.fy.id, closed: true };
      const retained = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'RETAINED_EARNINGS' }, select: { accountId: true } });
      await refused(repair(tx, w, [dr(expense.id, 5), cr(capital.id, 5)], { origin }), REPAIR_CLOSED_YEAR_PL);
      await refused(repair(tx, w, [dr(capital.id, 5), cr(revenue.id, 5)], { origin }), REPAIR_CLOSED_YEAR_PL);
      await repair(tx, w, [dr(retained.accountId, 5), cr(capital.id, 5)], { origin });
      await repair(tx, w, [dr(expense.id, 5), cr(capital.id, 5)], { origin, plCounterApproved: true });
      await repair(tx, w, [dr(expense.id, 5), cr(capital.id, 5)], { origin: { ...origin, closed: false } });
    });
  });

  it('asks the origin year itself: one closed after the dry-run counts as closed (#17)', async () => {
    await inWorld(async (tx, w) => {
      const { expense, capital } = w.accounts;
      const lines = [dr(expense.id, 5), cr(capital.id, 5)];
      const prior = await priorYear(tx);
      const origin = { fiscalYearId: prior.id, closed: false };
      await repair(tx, w, lines, { origin });
      await prior.close();
      await refused(repair(tx, w, lines, { origin }), REPAIR_CLOSED_YEAR_PL);
      await repair(tx, w, lines, { origin, plCounterApproved: true });
      await refused(repair(tx, w, lines, { origin: { fiscalYearId: 'no-such-year', closed: false } }), REPAIR_ORIGIN_NOT_FOUND);

      // A close of the origin year waits for the posting: it cannot take the row of a seeded year.
      const seeded = await prisma.fiscalYear.findFirstOrThrow({ where: { isClosed: false } });
      const take = () => prisma.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${seeded.id} FOR UPDATE NOWAIT`;
      await take();
      await repair(tx, w, lines, { origin: { fiscalYearId: seeded.id, closed: false } });
      await expect(take()).rejects.toThrow(/could not obtain lock/);
    });
  });

  it('takes off an expense account only what its open years booked', async () => {
    await inWorld(async (tx, w) => {
      const { expense, capital } = w.accounts;
      const [group, equity] = [await leaf(tx, 'GRUP', 'EXPENSE', 'OPERATING_EXPENSE'), await leaf(tx, 'MODAL-2', 'EQUITY', 'EQUITY', 'FINANCING')];
      const prior = await priorYear(tx);
      await postReportJournal(tx, w, { at: `${Y - 1}-03-01`, lines: [{ accountId: group.id, debit: 50 }, { accountId: equity.id, credit: 50 }] });
      await old(tx, w, [{ accountId: group.id, debit: 5 }, { accountId: equity.id, credit: 5 }]);
      await tx.account.update({ where: { id: group.id }, data: { isGroup: true } });
      await prior.close();

      const empty = (amount: number) => repair(tx, w, [cr(group.id, amount, { from: true }), dr(expense.id, amount)]);
      await refused(empty(55), REPAIR_FROM_EXCEEDS_BALANCE);
      await empty(5);
      await refused(empty(1), REPAIR_FROM_EXCEEDS_BALANCE);
      // A balance-sheet account carries every year.
      await repair(tx, w, [dr(equity.id, 55, { from: true }), cr(capital.id, 55)]);
      await tx.account.update({ where: { id: group.id }, data: { isGroup: false } });
    });
  });

  it('two runs cannot correct one finding at the same time', async () => {
    const key = `REPAIR:e11-it-repair:lock:${tag()}`;
    await prisma.$transaction(async (a) => {
      expect(await claimRepairKey(a, key)).toBeNull();
      const second = prisma.$transaction(async (b) => {
        await b.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
        return claimRepairKey(b, key);
      });
      await expect(second).rejects.toThrow(/lock timeout/);
    });
  });
});

d('Journal menu and undo', () => {
  it('the menu cancels neither kind of repair journal', async () => {
    await inWorld(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel', 'journal.control'], { perms: { journal: 'edit' } });
      const cancel = (id: string) => callRoute(journalsRouter, 'patch', '/:id/cancel', { params: { id }, body: { reason: 'uji' }, ...actor });
      const doc = await repair(tx, w, [dr(w.accounts.expense.id, 5), cr(w.accounts.capital.id, 5)]);
      const adjust = await repair(tx, w, [dr(w.accounts.receivable.id, 5, { partyId: w.customer.id }), cr(w.accounts.capital.id, 5)], { partyAdjust: true });
      expect(await cancel(doc.journalId)).toMatchObject({ status: 400, body: { code: JOURNAL_NOT_MANUAL } });
      expect(await cancel(adjust.journalId)).toMatchObject({ status: 400, body: { code: JOURNAL_REPAIR_USE_UNDO } });
      expect(await tx.journalEntry.count({ where: { id: { in: [doc.journalId, adjust.journalId] }, status: 'Submitted' } })).toBe(2);
    });
  });

  it('party-adjust is a manual adjustment of the party, and its undo puts the outstanding back (#20)', async () => {
    await inWorld(async (tx, w) => {
      const { receivable, capital } = w.accounts;
      const lines = [dr(receivable.id, 750, { partyId: w.customer.id }), cr(capital.id, 750)];
      expect(figures(await partyImpact(tx, { lines }))).toEqual([['AR', w.customer.id, '0.00', '750.00']]);
      expect(figures(await partyImpact(tx, { lines, partyAdjust: true }))).toEqual([['AR', w.customer.id, '0.00', '0.00']]);

      const doc = await repair(tx, w, lines);
      expect((await manualPartyAdjustments(tx, 'AR', [w.customer.id])).size).toBe(0);
      expect((await findArSubledgerDiffs(tx, { partyIds: [w.customer.id] }))[0].difference.toString()).toBe('750');
      await voidRepairJournal(tx, doc.journalId);

      const { journalId } = await repair(tx, w, lines, { partyAdjust: true });
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId } })).toMatchObject({ sourceType: 'MANUAL' });
      expect((await manualPartyAdjustments(tx, 'AR', [w.customer.id])).get(w.customer.id)?.toString()).toBe('750');
      expect((await party(tx, w.customer.id)).outstandingAmount.toString()).toBe('750');
      await assertArApClean(tx, [w.customer.id]);

      expect(await voidRepairJournal(tx, journalId, cancelTrail(w.userId, 'undo uji'))).toBe(true);
      expect((await party(tx, w.customer.id)).receivableOutstanding.toString()).toBe('0');
      expect((await party(tx, w.customer.id)).outstandingAmount.toString()).toBe('0');
      expect(await balance(tx, receivable.id)).toBe('0');
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('refuses the undo when the journal or one of its ledger rows is in a closed year, and any other journal', async () => {
    await inWorld(async (tx, w) => {
      const { expense, capital } = w.accounts;
      const { journal } = await old(tx, w, [{ accountId: expense.id, debit: 5 }, { accountId: capital.id, credit: 5 }]);
      await refused(voidRepairJournal(tx, journal.id), REPAIR_JOURNAL_NOT_FOUND);

      const { journalId } = await repair(tx, w, [dr(expense.id, 5), cr(capital.id, 5)]);
      const closed = await createFiscalYear(tx, { year: Y - 1, isClosed: true });
      const row = await tx.accountingLedgerEntry.findFirstOrThrow({ where: { referenceId: journalId } });
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${closed.id} WHERE id = ${row.id}`;
      await refused(voidRepairJournal(tx, journalId), REPAIR_UNDO_PERIOD_CLOSED);
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${w.fy.id} WHERE id = ${row.id}`;
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      await refused(voidRepairJournal(tx, journalId), REPAIR_UNDO_PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId } })).toMatchObject({ status: 'Submitted' });
    });
  });
});

d('impact on parties and registers', () => {
  it('an old overpayment on receivable: the reclass to a deposit takes the difference to 0', async () => {
    await inWorld(async (tx, w) => {
      const { cash, receivable } = w.accounts;
      const customerId = w.customer.id;
      const si = await submitSalesInvoiceInTx(tx, {
        date: day('02-01'), partyId: customerId, items: [{ itemName: 'IT jasa', itemType: 'service', quantity: 1, rate: 10 * JT }],
      }, w.userId);
      // The old Receive put all 12 jt on receivable; the invoice only had 10 jt to settle.
      await old(tx, w, [{ accountId: cash.id, debit: 12 * JT }, { accountId: receivable.id, credit: 12 * JT, partyId: customerId }]);
      await tx.$executeRaw`UPDATE sales_invoices SET outstanding = 0, status = 'Paid' WHERE id = ${si.id}`;
      expect((await findArSubledgerDiffs(tx, { partyIds: [customerId] }))[0].difference.toString()).toBe(String(-2 * JT));

      const lines = [dr(receivable.id, 2 * JT, { partyId: customerId }), cr(w.customerDeposit.id, 2 * JT, { partyId: customerId })];
      const documents = [{ role: 'CUSTOMER_DEPOSIT' as const, partyId: customerId, delta: 2 * JT }];
      const impact = await partyImpact(tx, { lines, documents });
      expect(figures(impact)).toEqual([['AR', customerId, '-2000000.00', '0.00'], ['CUSTOMER_DEPOSIT', customerId, '0.00', '0.00']]);
      expect(worsens(impact)).toBe(false);
      // Without the deposit document, or past the overpayment, a side ends further away.
      expect(worsens(await partyImpact(tx, { lines }))).toBe(true);
      expect(worsens(await partyImpact(tx, { lines: [dr(receivable.id, 5 * JT, { partyId: customerId })] }))).toBe(true);

      await repair(tx, w, lines);
      await tx.payment.create({ data: {
        paymentNumber: `IT-CR-${tag()}`, date: new Date(`${TODAY}T00:00:00.000Z`), paymentType: 'CustomerDeposit', partyId: customerId,
        accountId: w.customerDeposit.id, amount: 2 * JT, status: 'Submitted', createdBy: w.userId, fiscalYearId: w.fy.id,
      } });
      await tx.party.update({ where: { id: customerId }, data: { customerDepositBalance: 2 * JT } });
      await assertArApClean(tx, [customerId]);
    });
  });

  it('the rows without a party are a side of their own', async () => {
    await inWorld(async (tx, w) => {
      const { receivable, capital } = w.accounts;
      await old(tx, w, [{ accountId: receivable.id, debit: 100 }, { accountId: capital.id, credit: 100 }]);
      const lines = [cr(receivable.id, 100), dr(receivable.id, 100, { partyId: w.customer.id })];
      expect(figures(await partyImpact(tx, { lines, partyAdjust: true })))
        .toEqual([['AR', 'none', '100.00', '0.00'], ['AR', w.customer.id, '0.00', '0.00']]);
    });
  });

  it('keeps Hutang Belum Ditagih per Supplier, although it is no party role', async () => {
    await inWorld(async (tx, w) => {
      const { payable, capital } = w.accounts;
      const accrued = await leaf(tx, 'BELUM-TAGIH', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING');
      await mapRegisterRole(tx, 'ACCRUED_PAYABLE', accrued.id);
      const partyId = w.supplier.id;
      const accruedOf = async () => (await findAccruedPayableDiffs(tx, { partyIds: [partyId] })).map((r) => r.difference.toNumber());
      // An old payment split debited the accrual instead of the payable; 40 more has no Supplier.
      await old(tx, w, [{ accountId: accrued.id, debit: 5 * JT, partyId }, { accountId: accrued.id, credit: 40 }, { accountId: capital.id, credit: 5 * JT - 40 }]);
      expect(await accruedOf()).toEqual([-5 * JT]);

      const lines = [dr(payable.id, 5 * JT, { partyId }), cr(accrued.id, 5 * JT, { partyId })];
      expect(figures(await partyImpact(tx, { lines }))).toEqual([['AP', partyId, '0.00', '-5000000.00'], ['ACCRUED_PAYABLE', partyId, '-5000000.00', '0.00']]);
      const wrongWay = [dr(accrued.id, 5, { partyId }), cr(capital.id, 5)];
      expect(worsens(await partyImpact(tx, { lines: wrongWay }))).toBe(true);
      await refused(repair(tx, w, [lines[0], cr(accrued.id, 5 * JT)]), REPAIR_PARTY_REQUIRED);
      await refused(repair(tx, w, [dr(capital.id, 5), cr(accrued.id, 5, { partyId: w.customer.id })]), PARTY_TYPE_MISMATCH);
      await refused(repair(tx, w, [dr(capital.id, 5, { partyId }), cr(accrued.id, 5, { partyId })]), PARTY_NOT_ALLOWED);
      await refused(repair(tx, w, [dr(accrued.id, 41, { from: true }), cr(accrued.id, 41, { partyId })]), REPAIR_FROM_EXCEEDS_BALANCE);

      const { journalId } = await repair(tx, w, lines);
      expect(await accruedOf()).toEqual([]);
      expect(await tx.accountingLedgerEntry.count({ where: { referenceId: journalId, accountId: accrued.id, partyId } })).toBe(1);
      await repair(tx, w, [dr(accrued.id, 40, { from: true }), cr(capital.id, 40)]);
      expect(await balance(tx, accrued.id)).toBe('0');
    });
  });

  it('refuses every register account without allowRegister, also one only an asset uses', async () => {
    await inWorld(async (tx, w) => {
      const own = await createAssetAccounts(tx);
      await tx.systemAccountMapping.deleteMany({ where: { accountId: { in: [own.asset.id, own.accum.id] } } });
      await createAsset(tx, w, own, { acquired: day('01-05'), cost: 0 });
      const { fixedAsset, accumulated, guarantee, employeeAdvance, reimbursePayable } = w.registers;
      for (const { id } of [fixedAsset, accumulated, guarantee, employeeAdvance, reimbursePayable, own.asset, own.accum]) {
        await refused(repair(tx, w, [dr(id, 5), cr(w.accounts.capital.id, 5)]), REPAIR_REGISTER_ACCOUNT);
      }
    });
  });

  it('registerImpact is what the register finders say after the posting', async () => {
    await inWorld(async (tx, w) => {
      const { capital } = w.accounts;
      const registers = ['assets', 'guarantees', 'advances', 'reimbursements'] as const;
      const clean = await registerDifferences(tx, TODAY, registers);
      await depositGuarantee(w, { day: day('02-05'), amount: 500 });
      // 80 on the guarantee account and 40 on the asset account that no register knows.
      await old(tx, w, [{ accountId: w.registers.guarantee.id, debit: 80 }, { accountId: w.registers.fixedAsset.id, debit: 40 }, { accountId: capital.id, credit: 120 }]);
      const lines = [cr(w.registers.guarantee.id, 80), cr(w.registers.fixedAsset.id, 30), cr(w.registers.reimbursePayable.id, 10), dr(capital.id, 120)];
      const impact = await registerImpact(tx, { lines });
      expect(figures(impact)).toEqual([
        ['PROJECT_GUARANTEE', w.registers.guarantee.id, '80.00', '0.00'],
        ['FIXED_ASSET', w.registers.fixedAsset.id, '40.00', '10.00'],
        ['EMPLOYEE_REIMBURSE_PAYABLE', w.registers.reimbursePayable.id, '0.00', '10.00'],
      ]);
      expect(worsens(impact)).toBe(true);
      expect(worsens(impact.slice(0, 2))).toBe(false);
      const withRegister = await registerImpact(tx, { lines, registers: [{ role: 'EMPLOYEE_REIMBURSE_PAYABLE', accountId: w.registers.reimbursePayable.id, delta: 10 }] });
      expect(worsens(withRegister)).toBe(false);

      await repair(tx, w, lines, { allowRegister: true });
      const guarantee = (await findGuaranteeRegisterDiffs(tx, { asOf: TODAY })).find((r) => r.accountId === w.registers.guarantee.id);
      const asset = (await findFixedAssetRegisterDiffs(tx, { asOf: TODAY })).find((r) => r.accountId === w.registers.fixedAsset.id);
      expect([guarantee, asset?.difference.toFixed(2)]).toEqual([undefined, '10.00']);

      await repair(tx, w, [cr(w.registers.fixedAsset.id, 10), dr(w.registers.reimbursePayable.id, 10)], { allowRegister: true });
      await assertRegistersMatchGl(tx, TODAY, { registers, before: clean });
    });
  });

  it('reads in a READ ONLY transaction, as the dry-run does', async () => {
    await inWorld(async (tx, w) => {
      await tx.$executeRaw`SAVEPOINT dry_run`;
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await partyImpact(tx, { lines: [dr(w.accounts.receivable.id, 5), dr(w.accounts.payable.id, 5, { partyId: w.supplier.id })] });
      await registerImpact(tx, { lines: Object.values(w.registers).map(({ id }) => dr(id, 5)) });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT dry_run`;
    });
  });
});

/** An item on its own inventory leaf with `qty` at `avg`, on the ledger as well (DR inventory / CR capital). */
async function stockItem(tx: Tx, w: World, qty: number, avg: number) {
  const account = await leaf(tx, 'SEDIAAN', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
  const warehouse = await tx.warehouse.create({ data: { code: `IT-R-${tag()}`, name: 'IT Repair' } });
  const item = await tx.inventoryItem.create({ data: { code: `IT-R-${tag()}`, name: 'Beras IT-R', unit: 'kg', isActive: true, accountId: account.id } });
  if (qty > 0) {
    await seedStock(tx, { itemId: item.id, warehouseId: warehouse.id, qty, avg, date: day('01-10'), fiscalYearId: w.fy.id, userId: w.userId });
    await old(tx, w, [{ accountId: account.id, debit: qty * avg }, { accountId: w.accounts.capital.id, credit: qty * avg }]);
  }
  return { itemId: item.id, accountId: account.id };
}

d('repairRevaluation', () => {
  const revalue = (tx: Tx, w: World, itemId: string, delta: number, over: Partial<Parameters<typeof repairRevaluation>[2]> = {}) => {
    seq += 1;
    return repairRevaluation(tx, CTX, {
      kind: 'item-value', id: `I-${seq}`, itemId, delta, counter: { accountId: w.accounts.capital.id }, narration: 'nilai item', createdBy: w.userId, ...over,
    });
  };
  const book = async (tx: Tx, accountId: string) => {
    const { accounts: [row] } = await findInventoryGlDiffs(tx, { accountIds: [accountId] });
    return { gl: row.gl.toNumber(), book: row.bookValue.toNumber(), difference: row.difference.toNumber() };
  };

  it('10.000 kg at 10.000 down by 5 jt: average 9.500, one linked journal, book = GL, and an undo of both', async () => {
    await inWorld(async (tx, w) => {
      const { itemId, accountId } = await stockItem(tx, w, 10_000, 10_000);
      const posted = await revalue(tx, w, itemId, -5 * JT, { id: 'I-A', counter: { accountId: w.accounts.payable.id, partyId: w.supplier.id } });
      expect(await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId } }).then((i) => i.averageCost.toNumber())).toBe(9_500);
      expect(await tx.stockMovement.findUniqueOrThrow({ where: { id: posted.movementId } })).toMatchObject({
        movementType: 'Revaluation', referenceType: REPAIR_REVALUATION_REFERENCE, referenceId: 'run-it-1', referenceNumber: 'e11-it-repair', journalEntryId: posted.journalId,
      });
      const items = await tx.journalItem.findMany({ where: { journalEntryId: posted.journalId } });
      expect(items.map((i) => [i.accountId, i.partyId, i.debit.toNumber(), i.credit.toNumber()]).sort()).toEqual([
        [w.accounts.payable.id, w.supplier.id, 5 * JT, 0], [accountId, null, 0, 5 * JT],
      ].sort());
      expect(await book(tx, accountId)).toEqual({ gl: 95 * JT, book: 95 * JT, difference: 0 });
      await assertLedgerInvariant(tx, [itemId]);

      const again = await revalue(tx, w, itemId, -5 * JT, { id: 'I-A', counter: { accountId: w.accounts.payable.id, partyId: w.supplier.id } });
      expect(again).toMatchObject({ journalId: posted.journalId, movementId: posted.movementId, created: false });
      expect([again.toInventory.toNumber(), again.toCogs.toNumber()]).toEqual([-5 * JT, 0]);
      // The row says something else now: not the posting that is there.
      const same = { id: 'I-A', counter: { accountId: w.accounts.payable.id, partyId: w.supplier.id } };
      await refused(revalue(tx, w, itemId, -3 * JT, same), REPAIR_REVALUATION_CHANGED);
      await refused(revalue(tx, w, itemId, -5 * JT, { id: 'I-A' }), REPAIR_REVALUATION_CHANGED);
      await refused(revalue(tx, w, (await stockItem(tx, w, 0, 0)).itemId, -5 * JT, same), REPAIR_REVALUATION_CHANGED);
      expect(await book(tx, accountId)).toEqual({ gl: 95 * JT, book: 95 * JT, difference: 0 });

      await reverseMovement(tx, posted.movementId, { userId: w.userId });
      await voidRepairJournal(tx, posted.journalId);
      expect(await book(tx, accountId)).toEqual({ gl: 100 * JT, book: 100 * JT, difference: 0 });
      await assertLedgerInvariant(tx, [itemId]);
    });
  });

  it('the dry-run shows the lines of the apply, and which part of an old error stock cannot take', async () => {
    await inWorld(async (tx, w) => {
      const { itemId, accountId } = await stockItem(tx, w, 10, 100);
      const retained = (await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'RETAINED_EARNINGS' } })).accountId;
      const prior = await priorYear(tx);
      await prior.close();
      // The row still says the origin is open; the year is not.
      const input = { itemId, delta: -1_500, counter: { accountId: retained }, origin: { fiscalYearId: prior.id, closed: false } };
      await tx.$executeRaw`SAVEPOINT dry_run`;
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const plan = await planRepairRevaluation(tx, input);
      expect(await checkRepairJournal(tx, { lines: plan.lines, origin: input.origin, allowInventory: 'value-book' })).toBeNull();
      expect(await checkRepairJournal(tx, { lines: plan.lines, origin: input.origin })).toMatchObject({ code: REPAIR_INVENTORY_ACCOUNT });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT dry_run`;

      const posted = await revalue(tx, w, itemId, input.delta, { ...input, id: 'I-B' });
      const items = await tx.journalItem.findMany({ where: { journalEntryId: posted.journalId } });
      const net = (rows: { accountId: string; debit?: unknown; credit?: unknown }[]) => rows.map((l) => `${l.accountId} ${Number(l.debit ?? 0) - Number(l.credit ?? 0)}`).sort();
      expect(net(items)).toEqual(net(plan.lines));
      // The counter keeps the whole delta, also on the account that takes the rest.
      expect(net(items)).toEqual([`${accountId} -1000`, `${retained} -500`, `${retained} 1500`].sort());
      expect(await revalue(tx, w, itemId, input.delta, { ...input, id: 'I-B' })).toEqual({ ...posted, created: false });
      expect([posted.toInventory.toNumber(), posted.toCogs.toNumber()]).toEqual([-1_000, -500]);
      expect(await book(tx, accountId)).toEqual({ gl: 0, book: 0, difference: 0 });
    });
  });

  it('what stock cannot take goes to COGS, or to retained earnings for a closed year; at stock 0 all of it', async () => {
    await inWorld(async (tx, w) => {
      const { itemId, accountId } = await stockItem(tx, w, 10, 100);
      const gone = await stockItem(tx, w, 0, 0);
      const linesOf = async (journalId: string) => (await tx.journalItem.findMany({ where: { journalEntryId: journalId } }))
        .map((i) => [i.accountId, i.debit.minus(i.credit).toNumber()]).sort();
      const retained = (await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'RETAINED_EARNINGS' } })).accountId;
      const capital = w.accounts.capital.id;

      const part = await revalue(tx, w, itemId, -1_500);
      expect(await linesOf(part.journalId)).toEqual([[accountId, -1_000], [w.accounts.cogs.id, -500], [capital, 1_500]].sort());
      expect(await book(tx, accountId)).toEqual({ gl: 0, book: 0, difference: 0 });

      const origin = { fiscalYearId: w.fy.id, closed: true };
      const none = await revalue(tx, w, gone.itemId, 700, { origin });
      expect(await linesOf(none.journalId)).toEqual([[retained, 700], [capital, -700]].sort());
      expect([none.toInventory.toNumber(), none.toCogs.toNumber()]).toEqual([0, 700]);
      expect(await book(tx, gone.accountId)).toEqual({ gl: 0, book: 0, difference: 0 });
      await assertLedgerInvariant(tx, [itemId, gone.itemId]);

      await refused(revalue(tx, w, gone.itemId, 700, { origin, counter: { accountId: retained } }), REPAIR_REVALUATION_NO_EFFECT);
      await refused(revalue(tx, w, itemId, 700, { counter: { accountId: gone.accountId } }), REPAIR_INVENTORY_ACCOUNT);
    });
  });
});
