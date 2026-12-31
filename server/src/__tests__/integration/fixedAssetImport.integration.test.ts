/**
 * E8-R4 import (PR-10.A4d, plan step 10 §2.4, question #4), fixture year 2449: POST /fixed-assets/import.
 * - Every row under the rules of POST /fixed-assets, with one acquisition source for the file; the register
 *   equals the GL afterwards.
 * - One bad row: nothing is stored, and the error names it.
 * - alreadyInGl: the sum of the file per account equals the unregistered balance; not in the ledger yet: it equals
 *   the control totals. The preview answers the same and stores nothing (step 12, number 35).
 * - An asset disposed of without a journal counts as held by the ledger until that is settled; arrears of the opening day do not.
 * - One linked journal for several assets; closed months are decided per row, only a super-admin imports (UI/UX 30).
 * - 200 rows within the time limit of a request.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ACCOUNT_ROLE_REQUIRED } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { ACQUISITION_EXCEEDS_JOURNAL } from '../../services/assets/fixedAssetAcquisition';
import { IMPORT_BOOK_VALUE_MISMATCH, IMPORT_REMAINING_MONTHS_REQUIRED } from '../../services/assets/fixedAssetImport';
import { IMPORT_CONTROL_TOTALS_INVALID, IMPORT_CONTROL_TOTALS_REQUIRED, IMPORT_TOTAL_MISMATCH } from '../../services/assets/fixedAssetImportCheck';
import { OPENING_ACCUMULATED_TOO_HIGH } from '../../services/assets/fixedAssetCreate';
import {
  CLOSED_MONTHS_UNDECIDED, OPENING_AFTER_CUTOVER, OPENING_EXCEEDS_LEDGER, OPENING_MAY_DUPLICATE,
} from '../../services/assets/fixedAssetOpening';
import { fixedAssetRegisterScript } from '../../scripts/repair/e11-fixed-asset-register';
import { disposeFixedAssetInTx } from '../../services/assets/fixedAssetDisposal';
import { ANSWER_COLUMNS, type AssetAnswers } from '../../services/repair/fixedAssetAnswers';
import { translateMessage } from '../../i18n/translateMessage';
import { createFiscalYear } from '../helpers/periodFixture';
import { runRepairInTx } from '../helpers/repairRun';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createAsset, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterSnapshot, type RegisterWorld, depreciateFromNextMonth,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2449;
const JT = 1_000_000;
const CUTOVER = `${Y}-01-01`;
const YEAR_END = `${Y}-12-31`;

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

interface World extends RegisterWorld { equity: string; actor: { userId: string; role: string } }

/** Runs `fn` on 15 November 2449 in a rolled back world; afterwards the reports agree and the asset register equals the GL. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>, cutover = CUTOVER) {
  const reset = () => {
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${Y}-11-15T03:00:00Z`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      reset();
      const base = await createRegisterWorld(tx, Y);
      const equity = (await leaf(tx, 'EKUITAS-AWAL', 'EQUITY', 'EQUITY', 'FINANCING')).id;
      await mapRegisterRole(tx, 'OPENING_EQUITY', equity);
      await setCutoverDay(tx, cutover);
      const before = new Map<string, RegisterSnapshot>();
      for (const day of [CUTOVER, YEAR_END]) before.set(day, await registerDifferences(tx, day, ['assets']));
      await fn(tx, { ...base, equity, actor: await createCapUser(tx, [], { superAdmin: true }) });
      for (const [day, was] of before) await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: was });
      await assertReportsAgree(tx, { day: YEAR_END, fyStart: CUTOVER });
      throw new RollbackSentinel();
    }, { timeout: 300_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    reset();
    vi.useRealTimers();
  }
}

type Row = Record<string, unknown>;

/** A machine of 60 jt bought in 2447, 24 jt depreciated before the cut-over and 36 months left. */
const machine = (w: World, name: string, over: Row = {}): Row => ({
  name, category: 'IT-A4D', acquisitionDate: `${Y - 2}-01-10`, acquisitionCost: 60 * JT, usefulLifeMonths: 60, openingAccumulated: 24 * JT,
  remainingMonths: 36, assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id,
  accumulatedDepAccountId: w.registers.accumulated.id, ...over,
});
/** A machine of 60 jt over 60 months without a past, bought on `day`. */
const bought = (w: World, name: string, day: string, over: Row = {}): Row =>
  machine(w, name, { acquisitionDate: day, openingAccumulated: undefined, remainingMonths: undefined, ...over });

/** The control totals an accountant would type for exactly these rows. */
function controlTotalsOf(assets: Row[]): Array<{ accountId: string; amount: number }> {
  const parts = assets.flatMap((a) => [
    [String(a.assetAccountId), Number(a.acquisitionCost)] as const,
    ...(a.accumulatedDepAccountId ? [[String(a.accumulatedDepAccountId), Number(a.openingAccumulated ?? 0)] as const] : []),
  ]);
  return [...new Set(parts.map(([id]) => id))].map((accountId) => ({ accountId, amount: parts.reduce((sum, [id, n]) => sum + (id === accountId ? n : 0), 0) }));
}
const send = (path: string) => (w: World, file: Row, assets: Row[], actor = w.actor): Promise<RouteResult> => callRoute(fixedAssetsRouter, 'post', path, {
  ...actor,
  body: { ...(file.acquisitionSource === 'OPENING' && !file.alreadyInGl ? { controlTotals: controlTotalsOf(assets) } : {}), ...file, assets },
});
const importFile = send('/import');
const checkFile = send('/import/check');
const OPENING = { acquisitionSource: 'OPENING' };
const IN_GL = { ...OPENING, alreadyInGl: true };

/** Opening figures someone imported: DR the asset account / CR accumulated depreciation and capital. */
const imported = (tx: Tx, w: World, cost: number, accumulated: number, at = CUTOVER) => postReportJournal(tx, w, { at, lines: [
  { accountId: w.registers.fixedAsset.id, debit: cost },
  { accountId: w.registers.accumulated.id, credit: accumulated },
  { accountId: w.accounts.capital.id, credit: cost - accumulated },
] });
const purchase = async (tx: Tx, w: World, at: string, cost: number) => (await postReportJournal(tx, w, {
  at, sourceType: 'MANUAL', lines: [{ accountId: w.registers.fixedAsset.id, debit: cost }, { accountId: w.accounts.cash.id, credit: cost }],
})).journal;

const stored = (tx: Tx) => tx.fixedAsset.findMany({
  where: { category: 'IT-A4D' }, orderBy: { assetNumber: 'asc' }, include: { depreciationEntries: { orderBy: { seq: 'asc' } }, acquisitionJournalEntry: true },
});
const journals = (tx: Tx, w: World) => tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } });
const glOf = async (tx: Tx, accountId: string) =>
  Number((await accountBalancesAsOf(tx, YEAR_END, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

const refused = (code: string, status = 400) => ({ status, body: { code } });
function expectImported(r: RouteResult, count: number): RouteResult {
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body).toMatchObject({ success: true, count });
  return r;
}

d('a file of opening balances', () => {
  it('posts one opening journal per asset on the cut-over day, with schedules from the cut-over month', async () => {
    await inWorld(async (tx, w) => {
      const land = {
        depreciationMethod: 'none', acquisitionCost: 200 * JT, usefulLifeMonths: undefined, openingAccumulated: undefined, remainingMonths: undefined,
        depreciationAccountId: null, accumulatedDepAccountId: null,
      };
      const { body } = expectImported(await importFile(w, OPENING, [
        machine(w, 'Mesin 1'), machine(w, 'Tanah', land), machine(w, 'Mesin 2', { salvageValue: 6 * JT, openingAccumulated: 54 * JT, remainingMonths: 0 }),
      ]), 3);
      expect(body.scheduleEntries).toBe(36);
      const assets = await stored(tx);
      expect(body.created).toEqual(assets.map((a) => ({ id: a.id, assetNumber: a.assetNumber, name: a.name, journalEntryId: a.acquisitionJournalEntryId })));
      expect(assets.map((a) => [a.assetNumber, a.name])).toEqual([
        [`FA-${Y}11-0001`, 'Mesin 1'], [`FA-${Y}11-0002`, 'Tanah'], [`FA-${Y}11-0003`, 'Mesin 2'],
      ]);
      for (const a of assets) {
        expect(a).toMatchObject({ acquisitionSource: 'OPENING', fiscalYearId: w.fy.id });
        expect(a.acquisitionJournalEntry).toMatchObject({ sourceType: 'OPENING', sourceKey: `ASSET_ACQUISITION:${a.id}` });
        expect(a.acquisitionJournalEntry!.date.toISOString().slice(0, 10)).toBe(CUTOVER);
      }
      expect(new Set(assets.map((a) => a.acquisitionJournalEntry!.entryNumber)).size).toBe(3);
      expect([assets[0].depreciationEntries.length, assets[0].depreciationEntries[0].periodDate.toISOString().slice(0, 7)]).toEqual([36, `${Y}-01`]);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(320 * JT);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-78 * JT);
      expect(await glOf(tx, w.equity)).toBe(242 * JT);
    });
  });

  it('3 rows with one wrong: nothing is stored and the error names the row', async () => {
    await inWorld(async (tx, w) => {
      const held = await journals(tx, w);
      const withBad = (over: Row, file: Row = OPENING) => importFile(w, file, [machine(w, 'Benar 1'), machine(w, 'Benar 2'), machine(w, 'Salah', over)]);
      const cases: Array<[Row, string | undefined]> = [
        [{ openingAccumulated: 61 * JT }, OPENING_ACCUMULATED_TOO_HIGH],
        [{ acquisitionDate: CUTOVER }, OPENING_AFTER_CUTOVER],
        [{ assetAccountId: w.registers.depreciationExpense.id }, ACCOUNT_ROLE_REQUIRED],
        [{ openingAccumulated: null }, undefined],
        [{ acquisitionDate: `10/01/${Y - 2}` }, undefined],
        [{ depreciationAccountId: null }, undefined],
      ];
      for (const [over, code] of cases) {
        const r = await withBad(over);
        expect(r.status, JSON.stringify(over)).toBe(400);
        expect(r.body.code, JSON.stringify(over)).toBe(code);
        expect(r.body.error, JSON.stringify(over)).toMatch(/^Aset ke-3 \(Salah\): /);
      }
      expect((await withBad({ acquisitionCost: 0 })).body).toEqual({ error: 'Aset ke-3 (Salah) kolom acquisitionCost: Harga perolehan harus lebih dari 0.' });
      expect((await withBad({ name: '' })).body).toEqual({ error: 'Aset ke-3 (-) kolom name: Nama aset wajib diisi.' });
      expect((await withBad({}, {})).body.error).toMatch(/^Sumber perolehan wajib dipilih/);
      expect((await importFile(w, OPENING, [])).status).toBe(400);
      expect(await stored(tx)).toEqual([]);
      expect(await journals(tx, w)).toBe(held);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);
    });
  });

  it('a balance the ledger may hold already waits for one confirmation of the file (409)', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 100 * JT, 48 * JT);
      // 'Besar' costs more than the balance, so only 'Kecil' can be part of it.
      const rows = [machine(w, 'Besar', { acquisitionCost: 101 * JT }), machine(w, 'Kecil')];
      const asked = await importFile(w, OPENING, rows);
      expect(asked).toMatchObject(refused(OPENING_MAY_DUPLICATE, 409));
      expect(asked.body.error).toMatch(/^Aset ke-2 \(Kecil\): /);
      expect(await stored(tx)).toEqual([]);
      expectImported(await importFile(w, { ...OPENING, confirmNotInGl: true }, rows), 2);
      // The imported balance is still there for its own assets.
      expectImported(await importFile(w, IN_GL, [machine(w, 'Lama', { acquisitionCost: 100 * JT, openingAccumulated: 48 * JT })]), 1);
    });
  });

  it('the confirmation of the file is asked for every asset it covers, on every account', async () => {
    await inWorld(async (tx, w) => {
      const vehicles = await leaf(tx, 'KENDARAAN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      await tx.systemAccountMapping.create({ data: { role: 'FIXED_ASSET', accountId: vehicles.id, sortOrder: 901 } });
      systemAccounts.invalidateCache();
      await imported(tx, w, 100 * JT, 48 * JT);
      await postReportJournal(tx, w, { at: CUTOVER, lines: [{ accountId: vehicles.id, debit: 60 * JT }, { accountId: w.accounts.capital.id, credit: 60 * JT }] });
      const titleOf = async (id: string) => {
        const a = await tx.account.findUniqueOrThrow({ where: { id } });
        return `${a.accountNumber} ${a.name}`;
      };
      const [machines, cars] = [await titleOf(w.registers.fixedAsset.id), await titleOf(vehicles.id)];
      const laptop = machine(w, 'Laptop', { acquisitionCost: 10 * JT, openingAccumulated: 0 });
      const press = machine(w, 'Mesin', { acquisitionCost: 100 * JT, openingAccumulated: 48 * JT });
      const car = machine(w, 'Mobil', { assetAccountId: vehicles.id, openingAccumulated: 0 });

      const asked = await importFile(w, OPENING, [laptop, machine(w, 'Besar', { acquisitionCost: 101 * JT }), press, car]);
      expect(asked).toMatchObject(refused(OPENING_MAY_DUPLICATE, 409));
      const listed = `${machines} (Rp 100.000.000): #3 Mesin, #1 Laptop; ${cars} (Rp 60.000.000): #4 Mobil.`;
      expect(asked.body.error).toMatch(/^3 aset mungkin sudah ada di buku besar/);
      expect(asked.body.error).toContain(listed);
      expect(asked.body.error).toContain('Konfirmasi berlaku untuk semua aset di berkas ini');
      const english = translateMessage(asked.body.error, 'en');
      expect(english).toMatch(/^3 assets may be in the ledger already/);
      expect(english).toContain(listed);

      // Past 20 names the rest is counted; the most expensive asset is named wherever it stands in the file.
      const many = await importFile(w, OPENING, [...Array.from({ length: 24 }, () => laptop), press]);
      expect(many.body.error).toMatch(/^25 aset .*: #25 Mesin, #1 Laptop, .*#19 Laptop, \+5\. Aset yang/);
      expect(await stored(tx)).toEqual([]);

      // The way out: the assets the ledger holds in a file of their own, then the rest without a question.
      expectImported(await importFile(w, IN_GL, [press, car]), 2);
      expectImported(await importFile(w, OPENING, [laptop]), 1);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(110 * JT);
    });
  });
});

d('a file already in the ledger', () => {
  it('is stored only when the sum per account equals the unregistered balance, to the rupiah on both sides; posts nothing', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 120 * JT, 48 * JT);
      const held = await journals(tx, w);
      const { fixedAsset, accumulated } = w.registers;
      const nameOf = async (id: string) => {
        const a = await tx.account.findUniqueOrThrow({ where: { id } });
        return `${a.accountNumber} ${a.name}`;
      };

      const counts = async () => [await tx.fixedAsset.count(), await tx.depreciationEntry.count(), await tx.journalEntry.count(), await tx.accountingLedgerEntry.count()];
      const before = await counts();
      const cases: Array<[Row, string, string]> = [
        [{ acquisitionCost: 60 * JT + 1 }, fixedAsset.id, 'Rp 120.000.000 / Rp 120.000.001 / Rp -1'],
        [{ acquisitionCost: 60 * JT - 1 }, fixedAsset.id, 'Rp 120.000.000 / Rp 119.999.999 / Rp 1'],
        [{ openingAccumulated: 24 * JT + 1 }, accumulated.id, 'Rp 48.000.000 / Rp 48.000.001 / Rp -1'],
        [{ openingAccumulated: 24 * JT - 1 }, accumulated.id, 'Rp 48.000.000 / Rp 47.999.999 / Rp 1'],
      ];
      for (const [over, accountId, figures] of cases) {
        const rows = [machine(w, 'A'), machine(w, 'B', over)];
        const r = await importFile(w, IN_GL, rows);
        expect(r, figures).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
        expect(r.body.error).toContain(`selisih): ${await nameOf(accountId)} (${figures}). Perbaiki`);
        expect(translateMessage(r.body.error, 'en')).toContain(`difference): ${await nameOf(accountId)} (${figures}).`);
        const { body } = await checkFile(w, IN_GL, rows);
        expect(body).toMatchObject({ ready: false, openingDay: CUTOVER });
        expect(body.accounts.filter((x: { difference: number }) => x.difference !== 0)).toEqual([expect.objectContaining({ accountId, difference: Number(figures.split('Rp ').at(-1)) })]);
      }
      // One asset too few is a difference too.
      expect(await importFile(w, IN_GL, [machine(w, 'A')])).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
      expect(await counts()).toEqual(before);

      const { body } = expectImported(await importFile(w, IN_GL, [machine(w, 'A'), machine(w, 'B')]), 2);
      expect(body.created.map((a: { journalEntryId: string | null }) => a.journalEntryId)).toEqual([null, null]);
      expect(await importFile(w, IN_GL, [machine(w, 'C', { acquisitionCost: 1, openingAccumulated: 0 })])).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
      expect(await journals(tx, w)).toBe(held);
    });
  });

  it('a balance that arose after the cut-over does not count for the sum', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 60 * JT, 48 * JT);
      const may = await purchase(tx, w, `${Y}-05-10`, 60 * JT);
      const r = await importFile(w, IN_GL, [machine(w, 'A'), machine(w, 'B')]);
      expect(r).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
      expectImported(await importFile(w, IN_GL, [machine(w, 'A', { openingAccumulated: 48 * JT })]), 1);
      expectImported(await importFile(w, { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: may.id }, [bought(w, 'Mei', `${Y}-05-10`)]), 1);
    });
  });
});

d('the totals and the preview (step 12, number 35)', () => {
  /** J6: bought 10 August 2 years before the cut-over, 240 jt over 96 months, 2.5 jt a month. */
  const truck = (w: World, accumulated: number, over: Row = {}): Row => machine(w, 'Truk', {
    acquisitionDate: `${Y - 2}-08-10`, acquisitionCost: 240 * JT, usefulLifeMonths: 96, openingAccumulated: accumulated, remainingMonths: undefined, ...over,
  });

  it('J6: the months left follow from the accumulated depreciation, whichever month the old books started in', async () => {
    await inWorld(async (tx, w) => {
      for (const [accumulated, months] of [[40 * JT, 80], [42.5 * JT, 79]]) {
        await tx.$executeRaw`SAVEPOINT truck`;
        const { body } = await checkFile(w, OPENING, [truck(w, accumulated)]);
        expect(body).toMatchObject({ ready: true, count: 1, derivedMonths: [{ row: 1, name: 'Truk', remainingMonths: months }] });
        expectImported(await importFile(w, OPENING, [truck(w, accumulated)]), 1);
        const [asset] = await stored(tx);
        expect([asset.depreciationEntries.length, Number(asset.depreciationEntries[0].amount), asset.depreciationEntries[0].periodDate.toISOString().slice(0, 7)]).toEqual([months, 2.5 * JT, `${Y}-01`]);
        expect([await glOf(tx, w.registers.fixedAsset.id), await glOf(tx, w.registers.accumulated.id), await glOf(tx, w.equity)]).toEqual([240 * JT, -accumulated, 240 * JT - accumulated]);
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT truck`;
      }
      const odd = await importFile(w, OPENING, [truck(w, 41 * JT)]);
      expect(odd).toMatchObject(refused(IMPORT_REMAINING_MONTHS_REQUIRED));
      expect(odd.body.error).toMatch(/^Aset ke-1 \(Truk\): .*remaining_months/);
      expect((await checkFile(w, OPENING, [truck(w, 41 * JT, { remainingMonths: 80 })])).body).toMatchObject({ ready: true, derivedMonths: [] });
      expect(await importFile(w, OPENING, [truck(w, 40 * JT, { bookValue: 200 * JT + 1 })])).toMatchObject(refused(IMPORT_BOOK_VALUE_MISMATCH));
      expect((await checkFile(w, OPENING, [truck(w, 40 * JT, { bookValue: 200 * JT })])).body.ready).toBe(true);
    });
  });

  it('not in the ledger yet: the control totals are required and equal the file on every account', async () => {
    await inWorld(async (tx, w) => {
      const rows = [truck(w, 40 * JT)];
      const { fixedAsset, accumulated } = w.registers;
      const totals = (cost: number, charged?: number) => ({
        ...OPENING, controlTotals: [{ accountId: fixedAsset.id, amount: cost }, ...(charged === undefined ? [] : [{ accountId: accumulated.id, amount: charged }])],
      });
      expect(await importFile(w, totals(240 * JT), rows)).toMatchObject(refused(IMPORT_CONTROL_TOTALS_REQUIRED));
      expect((await checkFile(w, totals(240 * JT), rows)).body.accounts).toEqual(expect.arrayContaining([
        expect.objectContaining({ accountId: fixedAsset.id, difference: 0 }), expect.objectContaining({ accountId: accumulated.id, controlTotal: null, difference: null }),
      ]));
      for (const [cost, charged] of [[240 * JT + 1, 40 * JT], [240 * JT - 1, 40 * JT], [240 * JT, 40 * JT + 1], [240 * JT, 40 * JT - 1]]) {
        expect(await importFile(w, totals(cost, charged), rows)).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
      }
      expect(await importFile(w, { ...totals(240 * JT, 40 * JT), alreadyInGl: true }, rows)).toMatchObject(refused(IMPORT_CONTROL_TOTALS_INVALID));
      expect(await importFile(w, { ...OPENING, controlTotals: [{ accountId: w.accounts.cash.id, amount: 1 }] }, rows)).toMatchObject(refused(IMPORT_CONTROL_TOTALS_INVALID));
      expect(await stored(tx)).toEqual([]);
      expectImported(await importFile(w, totals(240 * JT, 40 * JT), rows), 1);
    });
  });

  it('the preview stores nothing, names other accounts and look-alikes, and refuses a bad row; only a super-admin sees it', async () => {
    await inWorld(async (tx, w) => {
      const vehicles = await leaf(tx, 'KENDARAAN', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      await tx.systemAccountMapping.create({ data: { role: 'FIXED_ASSET', accountId: vehicles.id, sortOrder: 901 } });
      systemAccounts.invalidateCache();
      await imported(tx, w, 180 * JT, 72 * JT);
      await postReportJournal(tx, w, { at: CUTOVER, lines: [{ accountId: vehicles.id, debit: 7 * JT }, { accountId: w.accounts.capital.id, credit: 7 * JT }] });
      const single = (over: Row) => callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: { ...IN_GL, ...machine(w, 'Sudah', over) } });
      const first = await single({});
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const old = await tx.fixedAsset.update({ where: { id: (await single({ acquisitionDate: `${Y - 3}-02-02` })).body.id }, data: { acquisitionSource: 'LEGACY', openingAsOf: null } });

      const counts = async () => [
        await tx.fixedAsset.count(), await tx.depreciationEntry.count(), await tx.journalEntry.count(), await tx.accountingLedgerEntry.count(),
        JSON.stringify(await tx.companySettings.findMany()),
      ];
      const before = await counts();
      const rows = [machine(w, 'Baru'), machine(w, 'Lama', { acquisitionDate: `${Y - 3}-02-02` })];
      const { status, body } = await checkFile(w, IN_GL, rows);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.ready).toBe(false);
      expect(body.accounts.find((a: { accountId: string }) => a.accountId === w.registers.fixedAsset.id)).toMatchObject({ kind: 'COST', ledger: 180 * JT, registered: 120 * JT, disposedWithoutJournal: 0, inFile: 120 * JT, difference: -60 * JT });
      expect(body.notInFile).toEqual(expect.arrayContaining([expect.objectContaining({ accountId: vehicles.id, ledger: 7 * JT, inFile: 0 })]));
      expect(body.warnings).toEqual([
        expect.objectContaining({ row: 1, assetNumber: first.body.assetNumber, isLegacy: false }), expect.objectContaining({ row: 2, assetNumber: old.assetNumber, isLegacy: true }),
      ]);
      expect(translateMessage(body.warnings[1].message, 'en')).toMatch(/Confirm old asset/);
      expect(await checkFile(w, IN_GL, [machine(w, 'Baru', { acquisitionDate: CUTOVER })])).toMatchObject(refused(OPENING_AFTER_CUTOVER));
      const clerk = await createCapUser(tx, ['journal.control'], { perms: { fixed_assets: 'edit' } });
      expect(await checkFile(w, IN_GL, rows, clerk)).toMatchObject(refused('IMPORT_SUPER_ADMIN_ONLY', 403));
      expect((await checkFile(w, { acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id }, [bought(w, 'Juni', `${Y}-06-10`)])).body).toMatchObject({ ready: true, openingDay: null, accounts: [] });
      expect(await counts()).toEqual(before);
      // The ledger holds more than the register here, so the closing check does not apply.
      throw new RollbackSentinel();
    });
  });

  it('counts an asset disposed of without a journal, and leaves out other journals of the opening day', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 120 * JT, 48 * JT);
      const old = (await callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: { ...IN_GL, ...machine(w, 'Terjual') } })).body;
      await tx.fixedAsset.update({ where: { id: old.id }, data: { status: 'Disposed', disposalDate: new Date(`${Y - 1}-06-01`), category: 'IT-A4D-OLD' } });
      // January's depreciation, charged by hand on the opening day itself, and a purchase of that day.
      await postReportJournal(tx, w, { at: CUTOVER, lines: [{ accountId: w.registers.depreciationExpense.id, debit: JT }, { accountId: w.registers.accumulated.id, credit: JT }] });
      await purchase(tx, w, CUTOVER, 5 * JT);
      const { body } = await checkFile(w, IN_GL, [machine(w, 'A')]);
      expect(body.ready, JSON.stringify(body.accounts)).toBe(true);
      expect(body.accounts.map((a: { disposedWithoutJournal: number }) => a.disposedWithoutJournal).sort()).toEqual([24 * JT, 60 * JT]);
      // The register is off the ledger by the asset without a disposal journal, so the closing check does not apply.
      throw new RollbackSentinel();
    });
  });
});

d('assets disposed of before disposals had a journal (step 12, numbers 35 and 36)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'import-e11-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const NOW = new Date(`${Y}-11-15T03:00:00Z`);

  /** A v4.2.5 asset of 100 jt, disposed of on `day` without a journal. */
  const oldDisposal = async (tx: Tx, w: World, day: string) => {
    const { fixedAsset, accumulated, depreciationExpense } = w.registers;
    const asset = await createAsset(tx, w, { asset: fixedAsset, accum: accumulated, expense: depreciationExpense }, { acquired: `${Y - 3}-01-15`, cost: 100 * JT });
    return tx.fixedAsset.update({ where: { id: asset.id }, data: { status: 'Disposed', disposalDate: new Date(day), disposalAmount: 0 } });
  };
  const scriptOf = (w: World) => fixedAssetRegisterScript({ accountIds: [w.registers.fixedAsset.id, w.registers.accumulated.id] });
  const planned = (tx: Tx, w: World, answers: Record<string, Partial<AssetAnswers>>, decisions?: Record<string, string>) => {
    const file = path.join(dir, 'answers.csv');
    const rows = Object.entries(answers).map(([id, a]) => [`ASSET-${id}`, ...ANSWER_COLUMNS.map((c) => a[c] ?? '')].join(','));
    writeFileSync(file, [['key', ...ANSWER_COLUMNS].join(','), ...rows].join('\n'));
    return runRepairInTx(scriptOf(w), { mode: 'dry-run', now: NOW, options: { answers: file }, decisions }, tx);
  };
  const rowOf = async (tx: Tx, w: World, id: string, answers: Partial<AssetAnswers> = {}) =>
    (await planned(tx, w, { [id]: answers })).plan.rows.find((r) => r.key === `ASSET-${id}`)!;
  const accept = async (tx: Tx, w: World, answers: Record<string, Partial<AssetAnswers>>) => {
    const decisions = Object.fromEntries(Object.keys(answers).map((id) => [`ASSET-${id}`, 'accept']));
    return runRepairInTx(scriptOf(w), { mode: 'apply', now: NOW, approved: await planned(tx, w, answers, decisions) }, tx);
  };
  const differences = async (w: World, assets: Row[]) => (await checkFile(w, IN_GL, assets)).body.accounts.map((a: { difference: number }) => a.difference / JT);

  it('sold before the cut-over and never in the opening balance: named by the check, and out of it once that is decided', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 60 * JT, 24 * JT);
      const old = await oldDisposal(tx, w, `${Y - 1}-06-10`);
      const { body } = await checkFile(w, IN_GL, [machine(w, 'A')]);
      expect(body.ready).toBe(false);
      expect(body.accounts.find((a: { kind: string }) => a.kind === 'COST')).toMatchObject({ ledger: 60 * JT, disposedWithoutJournal: 100 * JT, difference: -100 * JT });
      expect(body.openDisposals).toEqual([{ assetId: old.id, assetNumber: old.assetNumber, name: old.name, disposedOn: `${Y - 1}-06-10`, cost: 100 * JT, accumulated: 0 }]);
      const stopped = await importFile(w, IN_GL, [machine(w, 'A')]);
      expect(stopped).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
      expect(stopped.body.error).toContain(`masih di buku besar: ${old.assetNumber}. Minta operator`);
      expect(translateMessage(stopped.body.error, 'en')).toMatch(/taken to be in the ledger still/);

      expect(await rowOf(tx, w, old.id)).toMatchObject({ cls: 'review', cause: 'not-in-ledger', choices: ['skip', 'accept'] });
      const held = await journals(tx, w);
      const { runId, outcomes } = await accept(tx, w, { [old.id]: {} });
      expect(outcomes).toEqual([{ key: `ASSET-${old.id}`, status: 'applied' }]);
      expect(await rowOf(tx, w, old.id)).toMatchObject({ cls: 'handled-elsewhere', cause: 'not-in-ledger' });
      expect((await checkFile(w, IN_GL, [machine(w, 'A')])).body).toMatchObject({ ready: true, openDisposals: [] });
      // Taken back, the asset counts again; decided once more, the file can be stored.
      await runRepairInTx(scriptOf(w), { mode: 'undo', now: NOW, runId }, tx);
      expect((await checkFile(w, IN_GL, [machine(w, 'A')])).body.ready).toBe(false);
      await accept(tx, w, { [old.id]: {} });
      expectImported(await importFile(w, IN_GL, [machine(w, 'A')]), 1);
      expect(await journals(tx, w)).toBe(held);
    });
  });

  it('next to a balance large enough to hold it, the accountant says it was never there; not for one sold after the cut-over', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 120 * JT, 48 * JT);
      const old = await oldDisposal(tx, w, `${Y - 1}-06-10`);
      const late = await oldDisposal(tx, w, `${Y}-02-10`);
      expect(await rowOf(tx, w, old.id)).toMatchObject({ cls: 'review', cause: 'answers-needed' });
      const never = { kind: 'NOT_IN_LEDGER' } as const;
      expect(await rowOf(tx, w, late.id, never)).toMatchObject({ cls: 'review', cause: 'answers-invalid' });
      expect((await rowOf(tx, w, late.id, never)).choices).toBeUndefined();
      await tx.fixedAsset.delete({ where: { id: late.id } });
      expect((await rowOf(tx, w, old.id, never)).choices).toEqual(['skip', 'accept']);
      await accept(tx, w, { [old.id]: never });
      expectImported(await importFile(w, IN_GL, [machine(w, 'A'), machine(w, 'B')]), 2);
    });
  });

  it('taken off by a manual journal after the opening day: it counts until that journal and not after it', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 160 * JT, 84 * JT);
      const old = await oldDisposal(tx, w, `${Y}-03-01`);
      const byHand = async (cost: number, accumulated: number) => (await postReportJournal(tx, w, { at: `${Y}-03-01`, sourceType: 'MANUAL', lines: [
        { accountId: w.registers.accumulated.id, debit: accumulated }, { accountId: w.accounts.expense.id, debit: cost - accumulated }, { accountId: w.registers.fixedAsset.id, credit: cost },
      ] })).journal;
      const journal = await byHand(100 * JT, 60 * JT);
      const file = [machine(w, 'A')];
      // Nobody knows the 60 jt of the old asset yet.
      expect((await differences(w, file)).sort()).toEqual([0, 60]);

      const answers = { kind: 'JOURNALLED', journal: journal.entryNumber, opening_accumulated: '60000000' } as const;
      const undecided = [{ kind: 'JOURNALLED' }, { ...answers, opening_accumulated: '' }] as const;
      for (const given of undecided) {
        const row = await rowOf(tx, w, old.id, given);
        expect([row.cls, row.cause, row.choices]).toEqual(['handled-elsewhere', 'journalled-by-hand', undefined]);
      }
      const invalid = [{ ...answers, journal: 'JV-TIDAK-ADA' }, { ...answers, opening_accumulated: '60000001' }, { ...answers, journal: (await purchase(tx, w, `${Y}-04-01`, JT)).entryNumber }];
      for (const given of invalid) expect(await rowOf(tx, w, old.id, given)).toMatchObject({ cls: 'review', cause: 'answers-invalid' });
      // One journal does not take two assets of this cost off.
      const twin = await oldDisposal(tx, w, `${Y}-03-01`);
      const both = (await planned(tx, w, { [old.id]: answers, [twin.id]: answers })).plan.rows.filter((r) => r.key.startsWith('ASSET-'));
      expect(both.map((r) => r.cause)).toEqual(['answers-invalid', 'answers-invalid']);

      await accept(tx, w, { [old.id]: answers });
      expect(await rowOf(tx, w, twin.id, answers)).toMatchObject({ cls: 'review', cause: 'answers-invalid' });
      await tx.fixedAsset.delete({ where: { id: twin.id } });
      expect(await differences(w, file)).toEqual([0, 0]);
      expectImported(await importFile(w, IN_GL, file), 1);

      // The journal is gone: so is what the decision rests on.
      await tx.journalEntry.update({ where: { id: journal.id }, data: { status: 'Cancelled' } });
      expect((await rowOf(tx, w, old.id)).cls).toBe('review');
      // The register knows no accumulated depreciation of the old asset before March, so the closing check does not apply.
      throw new RollbackSentinel();
    });
  });
});

d('a cut-over year that is closed', () => {
  it('arrears of an asset and a disposal of the closed year, both against retained earnings on the opening day, belong to the register', async () => {
    await inWorld(async (tx, w) => {
      const { id: fyId } = await createFiscalYear(tx, { year: Y - 1 });
      const last = { ...w, fy: { ...w.fy, id: fyId } };
      const retained = (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id;
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', retained);
      await imported(tx, last, 150 * JT, 80 * JT, `${Y - 1}-01-01`);
      const journal = await purchase(tx, last, `${Y - 1}-05-10`, 60 * JT);
      await tx.fiscalYear.update({ where: { id: fyId }, data: { isClosed: true, closedAt: new Date() } });
      const file = [machine(w, 'Lama', { acquisitionDate: `${Y - 3}-01-10`, acquisitionCost: 100 * JT, openingAccumulated: 60 * JT, remainingMonths: 24 })];

      // 1 jt a month from June: 7 closed months, caught up on 1 January.
      const linked = await callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: {
        ...bought(w, 'Mei', `${Y - 1}-05-10`), acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id, closedMonths: 'ARREARS',
      } });
      expect(linked.status, JSON.stringify(linked.body)).toBe(201);
      expect(await glOf(tx, retained)).toBe(-7 * JT);

      const { fixedAsset, accumulated, depreciationExpense } = w.registers;
      const sold = await createAsset(tx, w, { asset: fixedAsset, accum: accumulated, expense: depreciationExpense }, {
        acquired: `${Y - 3}-01-15`, cost: 50 * JT, source: 'OPENING', opening: { accumulated: 20 * JT, asOf: CUTOVER },
      });
      await tx.fixedAsset.update({ where: { id: sold.id }, data: { status: 'Disposed', disposalDate: new Date(`${Y - 1}-11-10`), disposalAmount: 0 } });
      await disposeFixedAssetInTx(tx, {
        assetId: sold.id, disposalDate: `${Y - 1}-11-10`, kind: 'SCRAP', proceeds: 0, notes: 'uji', actorId: w.userId, now: new Date(),
        catchUp: { journalDate: CUTOVER, gainLossAccountId: retained },
      });

      const { body } = await checkFile(w, IN_GL, file);
      expect(body.openingDay).toBe(CUTOVER);
      expect(body.accounts.map((a: { ledger: number; registered: number; difference: number }) => [a.ledger / JT, a.registered / JT, a.difference])).toEqual(
        expect.arrayContaining([[210, 110, 0], [80, 20, 0]]),
      );
      const tooHigh = [machine(w, 'Lama', { ...file[0], openingAccumulated: 67 * JT })];
      expect(await importFile(w, IN_GL, tooHigh)).toMatchObject(refused(IMPORT_TOTAL_MISMATCH));
      expectImported(await importFile(w, IN_GL, file), 1);
    }, `${Y - 1}-01-01`);
  });
});

d('a file with its purchase journals', () => {
  it('NEW_JOURNAL: each asset on its own day, against the counter account of the file', async () => {
    await inWorld(async (tx, w) => {
      const file = { acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id };
      const rows = [bought(w, 'Juni', `${Y}-06-10`), bought(w, 'Maret', `${Y}-03-31`), bought(w, 'Juni 2', `${Y}-06-20`)];
      expect((await importFile(w, { acquisitionSource: 'NEW_JOURNAL' }, rows)).body.error).toMatch(/^Aset ke-1 \(Juni\): Akun lawan/);
      expectImported(await importFile(w, file, rows), 3);
      const numbers = (await stored(tx)).map((a) => a.acquisitionJournalEntry!.entryNumber);
      expect(numbers.map((n) => n.slice(0, 9))).toEqual([`JV-${Y}06`, `JV-${Y}03`, `JV-${Y}06`]);
      expect(new Set(numbers).size).toBe(3);
      expect(await glOf(tx, w.accounts.cash.id)).toBe(-180 * JT);
    });
  });

  it('LINK_JOURNAL: one journal for the file, never for more than it debits', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w, CUTOVER, 120 * JT);
      const held = await journals(tx, w);
      const file = { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id };
      const two = [bought(w, 'A', CUTOVER), bought(w, 'B', CUTOVER)];
      const over = await importFile(w, file, [...two, bought(w, 'C', CUTOVER, { acquisitionCost: 1 })]);
      expect(over).toMatchObject(refused(ACQUISITION_EXCEEDS_JOURNAL));
      expect(over.body.error).toMatch(/^Aset ke-3 \(C\): .*tinggal Rp 0, kurang/);
      // An alreadyInGl asset took half of the debit: the file no longer fits, one row of it does.
      await tx.$executeRaw`SAVEPOINT taken`;
      const { usefulLifeMonths: life, ...awal } = machine(w, 'Awal', { openingAccumulated: 0 });
      expect((await callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: { ...IN_GL, ...awal, usefulLifeMonths: life } })).status).toBe(201);
      const taken = await importFile(w, file, two);
      expect(taken).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(taken.body.error).toMatch(/^Jumlah 2 aset di akun .*tinggal Rp 60\.000\.000/);
      expectImported(await importFile(w, file, two.slice(1)), 1);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT taken`;

      expectImported(await importFile(w, file, two), 2);
      expect((await stored(tx)).map((a) => a.acquisitionJournalEntryId)).toEqual([journal.id, journal.id]);
      expect(await journals(tx, w)).toBe(held);
    });
  });

  it('months before the cut-over are decided per row; only a super-admin imports', async () => {
    await inWorld(async (tx, w) => {
      // 1 jt a month from April; the cut-over is 1 July and April to June of asset A were charged by hand.
      const journal = await purchase(tx, w, `${Y}-03-10`, 180 * JT);
      await postReportJournal(tx, w, { at: `${Y}-06-30`, lines: [
        { accountId: w.registers.depreciationExpense.id, debit: 3 * JT }, { accountId: w.registers.accumulated.id, credit: 3 * JT },
      ] });
      const file = { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id };
      const day = `${Y}-03-10`;
      const undecided = await importFile(w, file, [bought(w, 'A', day, { closedMonths: 'IN_OPENING' }), bought(w, 'B', day)]);
      expect(undecided).toMatchObject(refused(CLOSED_MONTHS_UNDECIDED, 409));
      expect(undecided.body.error).toMatch(/^Aset ke-2 \(B\): 3 bulan/);
      // Both claim the 3 jt.
      const both = ['A', 'B'].map((name) => bought(w, name, day, { closedMonths: 'IN_OPENING' }));
      expect(await importFile(w, file, both)).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));

      const rows = [
        bought(w, 'A', day, { closedMonths: 'IN_OPENING' }), bought(w, 'B', day, { closedMonths: 'ARREARS' }), bought(w, 'C', day, { closedMonths: 'ARREARS' }),
      ];
      const clerk = await createCapUser(tx, ['journal.control'], { perms: { fixed_assets: 'edit' } });
      expect(await importFile(w, file, rows, clerk)).toMatchObject(refused('IMPORT_SUPER_ADMIN_ONLY', 403));
      expect(await stored(tx)).toEqual([]);
      expectImported(await importFile(w, file, rows), 3);
      const assets = await stored(tx);
      expect(assets.map((a) => a.depreciationEntries.filter((e) => e.isPosted).length)).toEqual([0, 3, 3]);
      expect(assets.map((a) => Number(a.accumulatedDepreciation))).toEqual([3 * JT, 3 * JT, 3 * JT]);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-9 * JT);
    }, `${Y}-07-01`);
  });
});

d('a large file', () => {
  it('200 assets with their opening journals within 60 seconds', async () => {
    await inWorld(async (tx, w) => {
      const started = performance.now();
      const { body } = expectImported(await importFile(w, OPENING, Array.from({ length: 200 }, (_, i) => machine(w, `Massal ${i + 1}`))), 200);
      const seconds = (performance.now() - started) / 1000;
      expect(body.scheduleEntries).toBe(200 * 36);
      expect(new Set(body.created.map((a: { assetNumber: string }) => a.assetNumber)).size).toBe(200);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(200 * 60 * JT);
      expect(seconds).toBeLessThan(60);
    });
  }, 300_000);
});
