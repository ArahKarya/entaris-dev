/**
 * Integration test: shrinking the year-close baseline (PR-11.X1; services/repair/baselinePrune.ts), fixture
 * year 2517, with reserve years 2525 (a later open year) and 2526 (a closed one).
 *
 * Rollback transactions; the other fiscal years are closed inside them, so 2517 is the earliest open year.
 * The baseline is the whole book's: every plan is limited to the rows the test wrote (`itemKeys`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import systemAccountsRouter from '../../routes/systemAccounts';
import { pruneScript } from '../../scripts/repair/e1-close-baseline';
import { assertBaselineCaptureAllowed, captureCloseBaseline, closeCheckYear, runCloseChecklist } from '../../services/fiscalYearClose';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { postRevaluation } from '../../services/inventory/inventoryLedger';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { roleAccountIds, type PartyRole } from '../../services/ledger/partyRules';
import { setPeriodLockInTx } from '../../services/periodLock';
import { assertNeverPruned, currentBaselineAmounts } from '../../services/repair/baselinePrune';
import { systemAccounts } from '../../services/systemAccounts';
import { startOfBusinessDay } from '../../utils/businessDate';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { closeFixtureYear, legacyJournal, legacyLedger, overpaidPayment, type LegacyBook } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions,
} from '../helpers/repairRun';
import { assertRegistersMatchGl, createRegisterWorld, registerDifferences, type RegisterName, type RegisterWorld } from '../helpers/registerFixture';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import { createSalesFlowWorld, receiveStock } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2517;
const LATER = 2525;
const CLOSED = 2526;
const NOW = new Date(`${Y}-06-15T03:00:00Z`);
const DAY = `${Y}-03-10`;
const REGISTERS: readonly RegisterName[] = ['assets', 'guarantees', 'advances'];
const account = (id: string) => `Account:${id}`;
const party = (id: string) => `Party:${id}`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class Rollback extends Error {}

/** Runs `fn` in a rolled-back transaction with every existing fiscal year closed and the clock in the fixture year. */
async function inBook(fn: (tx: Tx) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      await tx.fiscalYear.updateMany({ where: { isClosed: false }, data: { isClosed: true } });
      await fn(tx);
      throw new Rollback();
    }, { timeout: 180_000, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

interface World extends RegisterWorld {
  year: number;
  open: FiscalYear;
  book: LegacyBook;
}

async function world(tx: Tx): Promise<World> {
  const w = await createRegisterWorld(tx, Y);
  await setCutoverDay(tx, `${Y}-01-01`);
  await setPeriodLockInTx(tx, { lockDate: null, reason: 'Uji baseline', userId: w.userId, today: `${Y}-01-02` });
  const open = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
  return { ...w, open, book: { fyId: open.id, userId: w.userId } };
}

const inWorld = (fn: (tx: Tx, w: World) => Promise<void>) => inBook(async (tx) => fn(tx, await world(tx)));

/** Old party money no document knows of: positive adds to the balance of the role. */
async function strayParty(tx: Tx, w: World, role: PartyRole, partyId: string | null, amount: number, day = DAY, book = w.book) {
  const [accountId] = await roleAccountIds(tx, role);
  const debit = (role === 'AR') === amount > 0;
  const size = Math.abs(amount);
  await legacyJournal(tx, book, { day, lines: [
    { accountId: accountId!, partyId, ...(debit ? { debit: size } : { credit: size }) },
    { accountId: w.accounts.capital.id, ...(debit ? { credit: size } : { debit: size }) },
  ] });
}

/** Money on a register account its module does not know of. */
const strayAccount = (tx: Tx, w: World, accountId: string, amount: number) => postReportJournal(tx, w, {
  at: DAY, accountRule: DOCUMENT_RULE,
  lines: amount > 0 ? [{ accountId, debit: amount }, { accountId: w.accounts.capital.id, credit: amount }]
    : [{ accountId: w.accounts.capital.id, debit: -amount }, { accountId, credit: -amount }],
});

const newParty = async (tx: Tx, partyType: 'Customer' | 'Supplier') =>
  (await tx.party.create({ data: { name: `IT-X1 ${partyType} ${Math.random().toString(36).slice(2, 8)}`, partyType } })).id;

const baselineRow = (tx: Tx, checkId: string, itemKey: string, amount: number, extra: { fiscalYearId?: string; capturedAt?: Date } = {}) =>
  tx.closeCheckBaseline.create({ data: { checkId, itemKey, amount, ...extra } });

const stored = async (tx: Tx, itemKeys: readonly string[]) =>
  Object.fromEntries((await tx.closeCheckBaseline.findMany({ where: { itemKey: { in: [...itemKeys] } } })).map((r) => [r.itemKey, Number(r.amount)]));

const rowsOf = async (tx: Tx, itemKeys: readonly string[]) =>
  (await tx.closeCheckBaseline.findMany({ where: { itemKey: { in: [...itemKeys] } }, orderBy: { itemKey: 'asc' } })).map((r) => JSON.stringify(r));

async function prune(tx: Tx, itemKeys: readonly string[], { batchSize, decisions }: { batchSize?: number; decisions?: Decisions } = {}) {
  const script = pruneScript({ itemKeys });
  const approved = await runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions }, tx);
  return { script, approved, run: await runRepairInTx(script, { mode: 'apply', now: NOW, approved, batchSize }, tx) };
}

/** [key, class, action, cause] of the plan rows. */
async function planOf(tx: Tx, itemKeys: readonly string[]) {
  const { plan } = await runRepairInTx(pruneScript({ itemKeys }), { mode: 'dry-run', now: NOW }, tx);
  return Object.fromEntries(plan.rows.map((r) => [r.detail.document, [r.cls, r.action, r.cause ?? null]]));
}

/** RepairPlanRow.key of a baseline row. */
const planKey = (checkId: string, itemKey: string) => `${checkId}/${encodeURIComponent(itemKey)}`;

/** The items of a check on the given keys: amount, and whether the baseline covers it. */
async function itemsOn(tx: Tx, fy: FiscalYear, checkId: string, keys: readonly string[]) {
  const check = (await runCloseChecklist(tx, fy)).checks.find((c) => c.id === checkId);
  return check!.items.filter((i) => keys.includes(i.key)).map((i) => [Number(i.amount), !!i.baselined]);
}

d('parties', () => {
  it('lowers 10 to 4, removes 0, keeps a silent party, and a new difference of 5 blocks again', async () => {
    await inWorld(async (tx, w) => {
      const [less, gone, silent] = [await newParty(tx, 'Customer'), await newParty(tx, 'Supplier'), await newParty(tx, 'Customer')];
      const keys = [less, gone, silent].map(party);
      const old = await createFiscalYear(tx, { year: CLOSED });
      await strayParty(tx, w, 'AR', less, 10);
      await strayParty(tx, w, 'AP', gone, 3);
      await strayParty(tx, w, 'AR', silent, 7, `${CLOSED}-02-01`, { ...w.book, fyId: old.id });
      for (const fy of [w.open, old]) await captureCloseBaseline(tx, fy, true, ['ar-subledger', 'ap-subledger']);
      await closeFixtureYear(tx, old.id);
      expect(await stored(tx, keys)).toEqual({ [party(less)]: 10, [party(gone)]: 3, [party(silent)]: 7 });

      // Repaired since: the baseline still lets a new difference of 5 through.
      await strayParty(tx, w, 'AR', less, -6);
      await strayParty(tx, w, 'AP', gone, -3);
      expect(await itemsOn(tx, w.open, 'ar-subledger', keys)).toEqual([[4, true]]);
      const day = { day: `${Y}-12-31`, fyStart: `${Y}-01-01` };
      await assertReportsAgree(tx, day);

      const script = pruneScript({ itemKeys: keys });
      const dry = await assertDryRunWritesNothing(script, { now: NOW }, tx);
      expect(dry.plan.rows.map((r) => [r.detail.document, r.cls, r.action, r.detail.current, r.detail.covered_now]).sort()).toEqual([
        [party(gone), 'repair', 'remove', '0.00', null], [party(less), 'repair', 'lower', '4.00', 'yes'],
      ].sort());
      expect(await stored(tx, keys)).toEqual({ [party(less)]: 10, [party(gone)]: 3, [party(silent)]: 7 });

      await assertUndoRestores(script, { now: NOW }, tx, () => rowsOf(tx, keys));
      await assertImpactNotWorse(tx, { partyIds: [less, gone, silent] }, async () => {
        await runRepairInTx(script, { mode: 'apply', now: NOW, approved: await runRepairInTx(script, { mode: 'dry-run', now: NOW }, tx) }, tx);
      });
      expect(await stored(tx, keys)).toEqual({ [party(less)]: 4, [party(silent)]: 7 });
      await assertRepairIdempotent(script, { now: NOW }, tx);
      expect(await itemsOn(tx, w.open, 'ar-subledger', keys)).toEqual([[4, true]]);
      await assertReportsAgree(tx, day);

      await strayParty(tx, w, 'AR', less, 1);
      expect(await itemsOn(tx, w.open, 'ar-subledger', keys)).toEqual([[5, false]]);
      // The silent party trades again: its old difference is still covered.
      await strayParty(tx, w, 'AR', silent, 1);
      await strayParty(tx, w, 'AR', silent, -1);
      expect(await itemsOn(tx, w.open, 'ar-subledger', [party(silent)])).toEqual([[7, true]]);
    });
  }, 180_000);

  it('only reports a difference that grew, changed sign, or cannot be measured', async () => {
    await inWorld(async (tx, w) => {
      const [grew, turned, deposit] = [await newParty(tx, 'Customer'), await newParty(tx, 'Customer'), await newParty(tx, 'Customer')];
      const keys = [grew, turned, deposit].map(party);
      await strayParty(tx, w, 'AR', grew, 12);
      await strayParty(tx, w, 'AR', turned, -4);
      await baselineRow(tx, 'ar-subledger', party(grew), 10);
      await baselineRow(tx, 'ar-subledger', party(turned), 10);
      await baselineRow(tx, 'customer-deposit-subledger', party(deposit), 5);
      // Without the mapping the finder compares nothing; that is not a difference of 0.
      await tx.systemAccountMapping.deleteMany({ where: { role: 'CUSTOMER_DEPOSIT' } });
      expect(await planOf(tx, keys)).toEqual({
        [party(grew)]: ['review', 'keep', 'grew'], [party(turned)]: ['review', 'keep', 'sign-changed'], [party(deposit)]: ['review', 'keep', 'role-unmapped'],
      });
      const before = await rowsOf(tx, keys);
      await prune(tx, keys);
      expect(await rowsOf(tx, keys)).toEqual(before);
    });
  }, 180_000);

  it('leaves a row alone whose difference changed after the dry run, and refuses other decisions', async () => {
    await inWorld(async (tx, w) => {
      const [moved, same] = [await newParty(tx, 'Customer'), await newParty(tx, 'Customer')];
      const keys = [moved, same].map(party);
      for (const id of [moved, same]) {
        await strayParty(tx, w, 'AR', id, 4);
        await baselineRow(tx, 'ar-subledger', party(id), 10);
      }
      const script = pruneScript({ itemKeys: keys });
      const approved = await runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions: {} }, tx);
      const skip = { [approved.plan.rows[0]!.key]: 'skip' };
      await expect(runRepairInTx(script, { mode: 'apply', now: NOW, approved, decisions: skip }, tx)).rejects.toThrow('the decisions differ');

      await strayParty(tx, w, 'AR', moved, 2);
      const { matches } = await runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx);
      expect(matches.map((m) => m.status).sort()).toEqual(['apply', 'changed-since-plan']);
      expect(await stored(tx, keys)).toEqual({ [party(moved)]: 10, [party(same)]: 4 });

      // Changed between the plan of the apply and its batch.
      const racing = { ...script, step: { ...script.step, lock: async (t: Tx) => { await strayParty(t, w, 'AR', moved, 1); } } };
      const again = await runRepairInTx(racing, { mode: 'dry-run', now: NOW }, tx);
      const { outcomes } = await runRepairInTx(racing, { mode: 'apply', now: NOW, approved: again }, tx);
      expect(outcomes.map((o) => o.status)).toEqual(['changed-since-plan']);
      expect(await stored(tx, [party(moved)])).toEqual({ [party(moved)]: 10 });
    });
  }, 180_000);
});

d('registers', () => {
  it('shrinks the sum of accounts a role move links, newest row first, and the year can still close', async () => {
    await inWorld(async (tx, w) => {
      const from = w.registers.guarantee.id;
      const asset = w.registers.fixedAsset.id;
      await strayAccount(tx, w, from, 5);
      const to = (await leaf(tx, 'JAMINAN-BARU', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING')).id;
      const moved = await callRoute(systemAccountsRouter, 'put', '/', {
        userId: w.userId, role: 'Admin', body: { mappings: [{ role: 'PROJECT_GUARANTEE', accountId: to }], transferBalance: true, reason: 'Uji baseline' },
      });
      expect(moved.status, JSON.stringify(moved.body)).toBeLessThan(300);
      await baselineRow(tx, 'guarantee-register', account(from), 6, { capturedAt: new Date(`${Y}-01-05T00:00:00Z`) });
      await baselineRow(tx, 'guarantee-register', account(to), 4, { capturedAt: new Date(`${Y}-02-05T00:00:00Z`) });
      await baselineRow(tx, 'fixed-asset-register', account(asset), 9);
      // The asset check adds up no linked accounts: this one is measured alone, although a reclass went to it.
      await tx.systemAccountMapping.create({ data: { role: 'FIXED_ASSET', accountId: to, sortOrder: 901 } });
      await baselineRow(tx, 'fixed-asset-register', account(to), 8);
      const keys = [from, to, asset].map(account);
      const day = `${Y}-12-31`;
      const before = await registerDifferences(tx, day, REGISTERS);

      const script = pruneScript({ itemKeys: keys });
      await assertUndoRestores(script, { now: NOW }, tx, () => rowsOf(tx, keys));
      // One row per batch: the two rows of the group are one plan row, so a batch cannot split them.
      await prune(tx, keys, { batchSize: 1 });
      expect((await tx.closeCheckBaseline.findMany({ where: { itemKey: { in: keys } }, orderBy: { checkId: 'asc' } })).map((r) => [r.checkId, r.itemKey, Number(r.amount)]))
        .toEqual([['fixed-asset-register', account(to), 5], ['guarantee-register', account(from), 5]]);
      expect(await itemsOn(tx, w.open, 'guarantee-register', keys)).toEqual([[5, true]]);
      await assertRegistersMatchGl(tx, day, { registers: REGISTERS, before });

      await strayAccount(tx, w, to, 1);
      expect(await itemsOn(tx, w.open, 'guarantee-register', keys)).toEqual([[6, false]]);
    });
  }, 180_000);

  it('keeps what a later open year still needs', async () => {
    await inWorld(async (tx, w) => {
      const later = await createFiscalYear(tx, { year: LATER });
      const { guarantee, fixedAsset, employeeAdvance } = w.registers;
      const inLater = (accountId: string, amount: number) => legacyJournal(tx, { ...w.book, fyId: later.id }, { day: `${LATER}-02-01`, lines: [
        { accountId, [amount > 0 ? 'debit' : 'credit']: Math.abs(amount) }, { accountId: w.accounts.capital.id, [amount > 0 ? 'credit' : 'debit']: Math.abs(amount) },
      ] });
      // At the two year ends: guarantees 0 and 10, assets 4 and 10, advances 0 and 10.
      await strayAccount(tx, w, fixedAsset.id, 4);
      await inLater(guarantee.id, 10);
      await inLater(fixedAsset.id, 6);
      await inLater(employeeAdvance.id, 10);
      const checks = ['guarantee-register', 'fixed-asset-register', 'employee-advance-register'];
      const keys = [guarantee.id, fixedAsset.id, employeeAdvance.id].map(account);
      const [g, a, e] = keys as [string, string, string];
      await captureCloseBaseline(tx, later, true, checks);
      expect(await stored(tx, keys)).toEqual({ [g]: 10, [a]: 10, [e]: 10 });
      const covered = async (fy: FiscalYear) => Promise.all(checks.map((check) => itemsOn(tx, fy, check, keys)));

      // Only the advances were repaired, in part.
      await inLater(employeeAdvance.id, -6);
      expect(await planOf(tx, keys)).toEqual({
        [g]: ['review', 'keep', 'later-year-larger'], [a]: ['review', 'keep', 'later-year-larger'], [e]: ['repair', 'lower', null],
      });
      await prune(tx, keys);
      expect(await stored(tx, keys)).toEqual({ [g]: 10, [a]: 10, [e]: 4 });
      expect(await covered(w.open)).toEqual([[], [[4, true]], []]);
      expect(await covered(later)).toEqual([[[10, true]], [[10, true]], [[4, true]]]);

      // Repaired in the later year as well: what the earlier one still needs is left.
      await inLater(guarantee.id, -10);
      await inLater(fixedAsset.id, -10);
      await prune(tx, keys);
      expect(await stored(tx, keys)).toEqual({ [a]: 4, [e]: 4 });
    });
  }, 180_000);

  it('lowers the reimbursement payable to what is left, and removes it once repaired', async () => {
    await inWorld(async (tx, w) => {
      const payable = w.registers.reimbursePayable.id;
      const owe = (amount: number) => legacyJournal(tx, w.book, { day: DAY, lines: [
        { accountId: payable, [amount > 0 ? 'credit' : 'debit']: Math.abs(amount) },
        { accountId: w.accounts.capital.id, [amount > 0 ? 'debit' : 'credit']: Math.abs(amount) },
      ] });
      const checks = ['reimbursement-payable-register'];
      const keys = [account(payable)];
      await owe(10);
      await captureCloseBaseline(tx, w.open, true, checks);
      expect(await stored(tx, keys)).toEqual({ [keys[0]!]: 10 });

      await owe(-6);
      expect(await planOf(tx, keys)).toEqual({ [keys[0]!]: ['repair', 'lower', null] });
      await prune(tx, keys);
      expect(await stored(tx, keys)).toEqual({ [keys[0]!]: 4 });
      expect(await itemsOn(tx, w.open, checks[0]!, keys)).toEqual([[4, true]]);

      // No difference left: the account is still compared, so this is 0 and not "unknown".
      await owe(-4);
      expect(await planOf(tx, keys)).toEqual({ [keys[0]!]: ['repair', 'remove', null] });
    });
  }, 180_000);

  it('does not take an account the check leaves out, or a year before the cut-over, for 0', async () => {
    await inWorld(async (tx, w) => {
      const unused = (await leaf(tx, 'BEKAS', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING')).id;
      const guarantee = w.registers.guarantee.id;
      await baselineRow(tx, 'guarantee-register', account(unused), 5);
      await baselineRow(tx, 'guarantee-register', account(guarantee), 5);
      await baselineRow(tx, 'guarantee-register', 'Account:unknown', 5);
      const keys = [account(unused), account(guarantee), 'Account:unknown'];
      expect(await planOf(tx, keys)).toEqual({
        [account(unused)]: ['review', 'keep', 'not-compared'], [account(guarantee)]: ['repair', 'remove', null], 'Account:unknown': ['review', 'keep', 'unknown-key'],
      });
      await setCutoverDay(tx, `${LATER}-01-01`);
      expect((await planOf(tx, keys))[account(guarantee)]).toEqual(['review', 'keep', 'before-cutover']);
      await closeFixtureYear(tx, w.open.id);
      expect((await planOf(tx, keys))[account(guarantee)]).toEqual(['review', 'keep', 'no-open-year']);
    });
  }, 180_000);
});

d('inventory', () => {
  it('lowers an account, and leaves the accounts to review once one of them moved after the year end', async () => {
    await inBook(async (tx) => {
      const w = await createSalesFlowWorld(tx, Y);
      const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
      const later = await createFiscalYear(tx, { year: LATER });
      const group = await tx.account.create({ data: { name: 'IT-X1 Persediaan', accountNumber: `IT-X1-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET', isGroup: true } });
      await tx.account.update({ where: { id: w.accounts.inventory.id }, data: { parentId: group.id } });
      const { id: pk } = await tx.account.create({ data: { name: 'IT-X1 PK', accountNumber: `${group.accountNumber}-PK`, accountType: 'ASSET', rootType: 'ASSET', parentId: group.id } });
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 10_000, day: DAY });
      const difference = async () => Number((await findInventoryGlDiffs(tx, { asOf: closeCheckYear(fy).lt })).total.difference);
      const sign = (await difference()) < 0 ? -1 : 1;
      const onto = (amount: number) => legacyJournal(tx, { fyId: fy.id, userId: w.userId }, { day: DAY, lines: [
        { accountId: pk, [amount > 0 ? 'debit' : 'credit']: Math.abs(amount) }, { accountId: w.accounts.receiptOffset.id, [amount > 0 ? 'credit' : 'debit']: Math.abs(amount) },
      ] });
      await onto(sign * 4);
      const [total, stock] = [`Total:${fy.id}`, account(w.accounts.inventory.id)];
      const keys = [account(pk), stock, total];
      await baselineRow(tx, 'inventory-vs-gl', account(pk), sign * 10);
      await tx.$executeRawUnsafe('SAVEPOINT later_year');
      await legacyJournal(tx, { fyId: later.id, userId: w.userId }, { day: `${LATER}-02-01`, lines: [
        { accountId: pk, [sign > 0 ? 'debit' : 'credit']: 6 }, { accountId: w.accounts.receiptOffset.id, [sign > 0 ? 'credit' : 'debit']: 6 },
      ] });
      expect(await planOf(tx, [account(pk)])).toEqual({ [account(pk)]: ['review', 'keep', 'later-year-larger'] });
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT later_year');
      const script = pruneScript({ itemKeys: keys });
      await assertUndoRestores(script, { now: NOW }, tx, () => rowsOf(tx, keys));
      await prune(tx, keys);
      expect(await stored(tx, keys)).toEqual({ [account(pk)]: sign * 4 });
      expect(await itemsOn(tx, fy, 'inventory-vs-gl', keys)).toEqual([[sign * 4, true]]);

      // The value book of the stock item starts after the year end: its own account has no value there.
      await baselineRow(tx, 'inventory-vs-gl', stock, 3);
      expect(await planOf(tx, [stock])).toEqual({ [stock]: ['repair', 'remove', null] });
      await tx.$executeRawUnsafe('SAVEPOINT value_book');
      await postRevaluation(tx, {
        itemId: w.item.id, date: startOfBusinessDay(`${LATER}-01-01`), fiscalYearId: later.id, createdById: w.userId,
        delta: 1000, referenceType: 'ValuationBaseline', wholeToInventory: true, notes: 'Nilai awal (uji)',
      });
      expect(await planOf(tx, [stock, account(pk)])).toEqual({ [stock]: ['review', 'keep', 'value-book-later'] });
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT value_book');

      // The item moved to another account in the next year: the amounts per account now only cover the total.
      await onto(-sign * 2);
      await baselineRow(tx, 'inventory-vs-gl', total, (await difference()) + sign * 5);
      await tx.auditLog.create({ data: {
        userId: w.userId, action: 'UPDATE', entityType: 'inventory', entityId: w.item.id, createdAt: new Date(`${LATER}-01-15T03:00:00Z`),
        oldValues: { accountId: pk }, newValues: { accountId: w.accounts.inventory.id },
      } });
      expect(await planOf(tx, keys)).toEqual({
        [account(pk)]: ['review', 'keep', 'accounts-moved'], [stock]: ['review', 'keep', 'accounts-moved'], [total]: ['repair', 'lower', null],
      });
      await prune(tx, keys);
      expect(await stored(tx, keys)).toEqual({ [account(pk)]: sign * 4, [stock]: 3, [total]: await difference() });
      await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
    });
  }, 180_000);
});

d('rows of a fiscal year', () => {
  it('judges each against its own year and never touches those of a closed one', async () => {
    await inWorld(async (tx, w) => {
      const closed = await createFiscalYear(tx, { year: CLOSED });
      const [cash, capital] = [w.accounts.cash.id, w.accounts.capital.id];
      const lines = [{ accountId: cash, debit: 10 }, { accountId: capital, credit: 10 }];
      // An open-year journal with one ledger row stamped with the closed year.
      const mixed = await legacyJournal(tx, w.book, { day: DAY, lines, ledgerFyIds: [w.open.id, closed.id] });
      const half = await legacyJournal(tx, w.book, { day: DAY, lines, ledgerLines: [{ accountId: cash, debit: 10 }, { accountId: capital, credit: 6 }] });
      const sound = await legacyJournal(tx, w.book, { day: DAY, lines });
      const key = (id: string, fy: { id: string }) => `JournalEntry:${id}@${fy.id}`;
      const mismatch = `${sound.id}@${w.open.id}`;
      const noParty = `Party:none:${w.open.id}`;
      await strayParty(tx, w, 'AP', null, 2);
      const ofClosed: [string, string][] = [
        ['ledger-balanced', key(mixed.id, closed)], ['ap-subledger', `Party:none:${closed.id}`], ['inventory-vs-gl', `Total:${closed.id}`],
      ];
      for (const [check, itemKey] of ofClosed) await baselineRow(tx, check, itemKey, 50, { fiscalYearId: closed.id });
      await baselineRow(tx, 'ledger-balanced', key(mixed.id, w.open), 10);
      await baselineRow(tx, 'ledger-balanced', key(half.id, w.open), 9);
      await baselineRow(tx, 'ale-vs-journal', mismatch, 10);
      await baselineRow(tx, 'ap-subledger', noParty, 5);
      await baselineRow(tx, 'ap-subledger', 'Party:none:tidak-ada', 5);
      await baselineRow(tx, 'cek-lain', 'Account:cek-lain-uji', 5);
      await closeFixtureYear(tx, closed.id);

      const closedKeys = ofClosed.map(([, itemKey]) => itemKey);
      const odd = ['Party:none:tidak-ada', 'Account:cek-lain-uji'];
      const keys = [...closedKeys, key(mixed.id, w.open), key(half.id, w.open), mismatch, noParty, ...odd];
      expect(await planOf(tx, keys)).toEqual({
        ...Object.fromEntries(closedKeys.map((k) => [k, ['closed-year', 'keep', 'closed-year']])),
        [key(half.id, w.open)]: ['repair', 'lower', null], [mismatch]: ['repair', 'remove', null], [noParty]: ['repair', 'lower', null],
        [odd[0]!]: ['review', 'keep', 'year-gone'], [odd[1]!]: ['review', 'keep', 'unknown-check'],
      });
      // This check wants the exact amount: 4 blocks until the baseline says 4.
      expect(await itemsOn(tx, w.open, 'ledger-balanced', [key(half.id, w.open)])).toEqual([[4, false]]);
      const before = await rowsOf(tx, [...closedKeys, ...odd]);
      // Lowering it would accept an item that blocks today: it takes a decision of its own, and the default writes nothing.
      const halfPlan = planKey('ledger-balanced', key(half.id, w.open));
      await expect(prune(tx, [key(half.id, w.open)])).rejects.toThrow('run the dry run again with --decisions');
      const undecided = await prune(tx, [key(half.id, w.open)], { decisions: {} });
      expect(undecided.run.matches.map((m) => [m.key, m.status, m.decision])).toEqual([[halfPlan, 'skipped-by-decision', 'skip']]);
      expect(await stored(tx, [key(half.id, w.open)])).toEqual({ [key(half.id, w.open)]: 9 });
      const decided = await runRepairInTx(pruneScript({ itemKeys: keys }), { mode: 'dry-run', now: NOW, decisions: { [halfPlan]: 'skip' } }, tx);
      expect(decided.plan.rows.filter((r) => r.choices).map((r) => r.key)).toEqual([halfPlan]);
      await expect(runRepairInTx(pruneScript({ itemKeys: keys }), { mode: 'apply', now: NOW, approved: decided, decisions: { [halfPlan]: 'apply' } }, tx))
        .rejects.toThrow('the decisions differ');

      const { script, run } = await assertClosedYearUntouched(tx, [closed.id], () => prune(tx, keys, { decisions: { [halfPlan]: 'apply' } }));
      expect(await rowsOf(tx, [...closedKeys, ...odd])).toEqual(before);
      expect(await stored(tx, [key(mixed.id, w.open), key(half.id, w.open), mismatch, noParty])).toEqual({
        [key(mixed.id, w.open)]: 10, [key(half.id, w.open)]: 4, [noParty]: 2,
      });
      expect(await itemsOn(tx, w.open, 'ledger-balanced', [key(half.id, w.open)])).toEqual([[4, true]]);

      await closeFixtureYear(tx, w.open.id);
      await expect(runRepairInTx(script, { mode: 'undo', now: NOW, runId: run.runId }, tx)).rejects.toThrow('the baseline of a closed year is not changed');
      expect(await stored(tx, [noParty, mismatch])).toEqual({ [noParty]: 2 });
    });
  }, 180_000);
});

d('a document the check lists with 0.00', () => {
  it('keeps the row that covers it until the document leaves the check', async () => {
    await inWorld(async (tx, w) => {
      const [cash, capital] = [w.accounts.cash.id, w.accounts.capital.id];
      const checks = ['ledger-balanced', 'non-journal-ale-duplicate'];
      // A payment with its journal, and only the credit side of its old document rows still active.
      const creditOnly = async () => {
        const { paymentId } = await overpaidPayment(tx, w.book, {
          type: 'Receive', partyId: await newParty(tx, 'Customer'), accountId: cash, controlAccountId: capital, day: DAY, amount: 100,
        });
        const ids = await legacyLedger(tx, w.book, { day: DAY, lines: [{ accountId: capital, credit: 100 }], referenceType: 'Payment', referenceId: paymentId });
        return { key: `Payment:${paymentId}@${w.open.id}`, ids };
      };
      const [accepted, shrunk] = [await creditOnly(), await creditOnly()];
      const items = (key: string) => Promise.all(checks.map((check) => itemsOn(tx, w.open, check, [key])));
      const amounts = async (itemKey: string) =>
        (await tx.closeCheckBaseline.findMany({ where: { itemKey }, orderBy: { checkId: 'asc' } })).map((r) => [r.checkId, Number(r.amount)]);
      await captureCloseBaseline(tx, w.open, true, checks);
      await tx.closeCheckBaseline.updateMany({ where: { checkId: checks[1], itemKey: shrunk.key }, data: { amount: 100 } });
      expect(await amounts(accepted.key)).toEqual([[checks[0], 100], [checks[1], 0]]);

      // Nothing changed: nothing to write, and both items stay covered.
      expect(await planOf(tx, [accepted.key])).toEqual({});
      // The debit side is gone since the capture: the row is lowered to 0.00, not removed.
      const lowered = planKey(checks[1]!, shrunk.key);
      const { approved } = await prune(tx, [accepted.key, shrunk.key], { decisions: { [lowered]: 'apply' } });
      expect(approved.plan.rows.map((r) => [r.key, r.cls, r.action, r.detail.current, r.detail.covered_now, r.choices]))
        .toEqual([[lowered, 'repair', 'lower', '0.00', 'no', ['skip', 'apply']]]);
      for (const { key } of [accepted, shrunk]) {
        expect(await amounts(key)).toEqual([[checks[0], 100], [checks[1], 0]]);
        expect(await items(key)).toEqual([[[100, true]], [[0, true]]]);
      }

      await tx.accountingLedgerEntry.updateMany({ where: { id: { in: accepted.ids } }, data: { isCancelled: true } });
      await prune(tx, [accepted.key]);
      expect(await amounts(accepted.key)).toEqual([]);
      expect(await items(accepted.key)).toEqual([[], []]);
    });
  }, 180_000);
});

d('around the prune', () => {
  it('a restored row that exists again, or a lowered one that changed, refuses the undo', async () => {
    await inWorld(async (tx, w) => {
      const [less, gone] = [await newParty(tx, 'Customer'), await newParty(tx, 'Customer')];
      const keys = [less, gone].map(party);
      await strayParty(tx, w, 'AR', less, 4);
      for (const key of keys) await baselineRow(tx, 'ar-subledger', key, 10);
      const { script, run } = await prune(tx, keys);
      const undo = () => runRepairInTx(script, { mode: 'undo', now: NOW, runId: run.runId }, tx);
      await tx.closeCheckBaseline.updateMany({ where: { itemKey: party(less) }, data: { amount: 3 } });
      await expect(undo()).rejects.toThrow('changed-since-repair');
      await tx.closeCheckBaseline.updateMany({ where: { itemKey: party(less) }, data: { amount: 4 } });
      await baselineRow(tx, 'ar-subledger', party(gone), 1);
      await expect(undo()).rejects.toThrow('changed-since-repair');
      expect(await stored(tx, keys)).toEqual({ [party(less)]: 4, [party(gone)]: 1 });
    });
  }, 180_000);

  it('a year close waits for a batch: the years it judged stay as they are', async () => {
    const { id } = await prisma.fiscalYear.findFirstOrThrow({ orderBy: { startDate: 'asc' } });
    const closeNow = () => prisma.$transaction((other) => other.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${id} FOR UPDATE NOWAIT`);
    await prisma.$transaction(async (tx) => {
      await pruneScript({ itemKeys: [] }).step.lock(tx, []);
      await expect(closeNow()).rejects.toThrow(/could not obtain lock/);
    });
    await closeNow();
  });

  it('the capture stays refused, also for a check whose last row was removed; the assessment writes nothing', async () => {
    await inWorld(async (tx) => {
      await tx.closeCheckBaseline.deleteMany({});
      const id = await newParty(tx, 'Customer');
      await baselineRow(tx, 'ar-subledger', party(id), 10);
      expect(await currentBaselineAmounts(tx, { itemKeys: [party(id)] })).toEqual([
        expect.objectContaining({ checkId: 'ar-subledger', current: new Prisma.Decimal(0), reason: null, year: null }),
      ]);
      const only = { checkIds: ['ar-subledger'], allowExisting: true };
      await expect(assertBaselineCaptureAllowed(tx, only)).rejects.toThrow('a check is captured once');
      await assertNeverPruned(tx, ['ar-subledger', 'ap-subledger']);
      await prune(tx, [party(id)]);
      await assertBaselineCaptureAllowed(tx, only);
      await expect(assertNeverPruned(tx, ['ap-subledger', 'ar-subledger'])).rejects.toThrow('The baseline of ar-subledger was captured before');
      await assertNeverPruned(tx, ['ap-subledger']);
    });
  }, 180_000);
});
