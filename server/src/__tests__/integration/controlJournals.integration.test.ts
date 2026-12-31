/**
 * Integration test: hand-made journals on control accounts (rule 40).
 *
 * - right x reason x account kind (AR, AP, stock, VAT, GRNI): 403 without journal.control, 400 without a reason, 201 with both; an
 *   account in the inventory group that no item and no mapping names counts as inventory.
 * - Closed to everybody: deposits, guarantee, employee advance and 1.2.6.
 * - A line on 3.2 names a closed year that can no longer be reopened (the example of the plan: Dr 3.2 / Cr 1.4.x).
 * - The cash book still takes a row on 3.2, so who posted one may cancel it; a manual journal there takes the right.
 * - Reason and year are kept on the journal and served by the list, the detail and the filter controlOnly.
 *
 * Fixture years 2535-2537 (unique to this file), rolled back; only the Date clock is moved.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import coaRouter from '../../routes/coa';
import journalsRouter from '../../routes/journals';
import { assertPostableAccounts, TEMPLATE_RULE } from '../../services/ledger/accountGuard';
import type { Row } from '../../services/exports/excelFile';
import { journalExport } from '../../services/exports/journalExport';
import { invalidatePermissionCache } from '../../services/permissionService';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2535;
const REASON = 'Penyesuaian GL ke nilai stok hasil opname Des';
type Actor = { userId: string; role: string };

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

interface World { tx: Tx; accountant: Actor; admin: Actor; years: Record<'old' | 'last' | 'now', { id: string; name: string }>; cash: string; idle: string; of: (role: string) => Promise<string> }
class Rollback extends Error {}

async function inWorld(fn: (w: World) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${Y + 2}-02-10T03:00:00Z`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      const of = async (role: string) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role }, orderBy: { sortOrder: 'asc' } })).accountId;
      const stock = await tx.account.findUniqueOrThrow({ where: { id: await of('INVENTORY') } });
      const account = (name: string, parentId: string | null) => tx.account.create({
        data: { name, accountNumber: `IT-CJ-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, accountType: 'ASSET', rootType: 'ASSET', parentId },
      });
      await fn({
        tx, of,
        accountant: await createCapUser(tx, ['doc.cancel']),
        admin: await createCapUser(tx, ['doc.cancel', 'journal.control']),
        years: { old: await createFiscalYear(tx, { year: Y, isClosed: true }), last: await createFiscalYear(tx, { year: Y + 1, isClosed: true }), now: await createFiscalYear(tx, { year: Y + 2 }) },
        cash: (await account('IT-CJ Kas', null)).id,
        idle: (await account('IT-CJ Persediaan belum dipakai', stock.parentId)).id,
      });
      throw new Rollback();
    }, { timeout: 120_000, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    state.tx = null;
    invalidatePermissionCache();
    vi.useRealTimers();
  }
}

const post = (w: World, accountId: string, actor: Actor, extra: Record<string, unknown> = {}) => callRoute(journalsRouter, 'post', '/', {
  body: {
    date: `${Y + 2}-02-01`, narration: 'IT-CJ', ...extra,
    items: [{ accountId, debit: '20000', credit: 0, partyId: extra.partyId ?? null }, { accountId: w.cash, debit: 0, credit: '20000' }],
  },
  ...actor,
});
const brief = (r: { status: number; body: any }) => [r.status, r.body.code ?? null];

d('hand-made journals on control accounts', () => {
  it('right x reason x account: 403, 400, 201; an unmapped account of the inventory group is inventory', async () => {
    await inWorld(async (w) => {
      const customer = await w.tx.party.create({ data: { name: 'IT-CJ Customer', partyType: 'Customer' } });
      const supplier = await w.tx.party.create({ data: { name: 'IT-CJ Supplier', partyType: 'Supplier' } });
      const cases: [string, string, string | null][] = [
        ['AR', await w.of('AR'), customer.id], ['AP', await w.of('AP'), supplier.id], ['stock', await w.of('INVENTORY'), null], ['idle stock', w.idle, null],
        ['VAT', await w.of('TAX_INPUT'), null], ['GRNI', await w.of('ACCRUED_PAYABLE'), null],
      ];
      const count = await w.tx.journalEntry.count();
      for (const [name, id, partyId] of cases) {
        expect(brief(await post(w, id, w.accountant, { partyId, controlReason: REASON })), name).toEqual([403, 'ACCOUNT_CONTROL']);
        expect(brief(await post(w, id, w.admin, { partyId })), name).toEqual([400, 'JOURNAL_CONTROL_REASON_REQUIRED']);
        expect(brief(await post(w, id, w.admin, { partyId, controlReason: '  pendek   ' })), name).toEqual([400, 'JOURNAL_CONTROL_REASON_REQUIRED']);
      }
      expect(await w.tx.journalEntry.count()).toBe(count);
      for (const [name, id, partyId] of cases) {
        const done = await post(w, id, w.admin, { partyId, controlReason: ` ${REASON} ` });
        expect(brief(done), name).toEqual([201, null]);
        expect(done.body).toMatchObject({ controlReason: REASON, originFiscalYear: null });
      }
      // An ordinary journal asks nothing and keeps nothing.
      const plain = await post(w, w.cash, w.accountant, { controlReason: REASON });
      expect([plain.status, plain.body.controlReason]).toEqual([201, null]);
    });
  }, 120_000);

  it('deposits, guarantee, employee advance and 1.2.6 stay closed with the right and a reason', async () => {
    await inWorld(async (w) => {
      for (const role of ['CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT', 'PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE', 'UNBILLED_RECEIVABLE']) {
        expect(brief(await post(w, await w.of(role), w.admin, { controlReason: REASON })), role).toEqual([400, 'ACCOUNT_CONTROL']);
      }
      // A template may use none of them, whoever makes it.
      for (const id of [w.idle, await w.of('RETAINED_EARNINGS')]) {
        await expect(assertPostableAccounts(w.tx, [id], TEMPLATE_RULE)).rejects.toMatchObject({ code: 'ACCOUNT_CONTROL' });
      }
    });
  }, 120_000);

  it('a line on 3.2 names a closed year past its deadline; one that can still be reopened is refused', async () => {
    await inWorld(async (w) => {
      const retained = await w.of('RETAINED_EARNINGS');
      const send = (originFiscalYearId?: string, actor = w.admin) => post(w, retained, actor, { controlReason: REASON, originFiscalYearId });
      expect(brief(await send(w.years.old.id, w.accountant))).toEqual([403, 'ACCOUNT_CONTROL']);
      expect(brief(await send())).toEqual([400, 'JOURNAL_ORIGIN_YEAR_REQUIRED']);
      const reopenable = await send(w.years.last.id);
      expect(brief(reopenable)).toEqual([400, 'JOURNAL_ORIGIN_YEAR_REOPENABLE']);
      expect(reopenable.body.error).toContain(`${Y + 2}-04-30`);
      expect(brief(await send(w.years.now.id))).toEqual([400, 'JOURNAL_ORIGIN_YEAR_REOPENABLE']);
      expect(brief(await post(w, w.idle, w.admin, { controlReason: REASON, originFiscalYearId: w.years.old.id }))).toEqual([400, 'JOURNAL_ORIGIN_YEAR_UNUSED']);
      const done = await send(w.years.old.id);
      expect(done.body).toMatchObject({ controlReason: REASON, originFiscalYear: { id: w.years.old.id, name: w.years.old.name } });
      // On 1 May the year before last cannot be reopened any more either.
      vi.setSystemTime(new Date(`${Y + 2}-04-30T17:00:00Z`));
      expect((await send(w.years.last.id)).status).toBe(201);
    });
  }, 120_000);

  it('a cash book row on 3.2 is cancelled by the user who posted it, without journal.control; a manual one is not', async () => {
    await inWorld(async (w) => {
      const retained = await w.of('RETAINED_EARNINGS');
      const balances = async () => (await w.tx.account.findMany({ where: { id: { in: [retained, w.cash] } }, orderBy: { id: 'asc' } })).map((a) => a.balance.toFixed(2));
      const before = await balances();
      await w.tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: w.cash, sortOrder: 99 } });
      const day = new Date(`${Y + 2}-02-01`);
      const draft = await w.tx.cashBookDraft.create({
        data: { draftNumber: `IT-CJ-${Date.now()}`, title: 'IT-CJ', entryDate: day, cashAccountId: w.cash, createdById: w.accountant.userId },
      });
      const row = await w.tx.cashBookDraftRow.create({ data: {
        draftId: draft.id, idx: 1, rowDate: day, description: 'IT-CJ dividen', amount: '5000000', direction: 'keluar', txnType: 'pengeluaran', accountId: retained,
      } });
      const posted = await callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...w.accountant, params: { id: draft.id }, body: {} });
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      const { journalEntryId } = await w.tx.cashBookDraftRow.findUniqueOrThrow({ where: { id: row.id } });
      expect(await balances()).not.toEqual(before);

      const cancel = (id: string) => callRoute(journalsRouter, 'patch', '/:id/cancel', { params: { id }, body: { reason: 'salah akun lawan' }, ...w.accountant });
      const undone = await cancel(journalEntryId!);
      expect(undone.status, JSON.stringify(undone.body)).toBe(200);
      expect(await balances()).toEqual(before);
      const manual = (await post(w, retained, w.admin, { controlReason: REASON, originFiscalYearId: w.years.old.id })).body;
      expect(brief(await cancel(manual.id))).toEqual([400, 'ACCOUNT_CONTROL']);
    });
  }, 120_000);

  it('list, detail and the filter tell reason and year; the form learns the control accounts; cancelling takes the right', async () => {
    await inWorld(async (w) => {
      const made = (await post(w, w.idle, w.admin, { controlReason: REASON })).body;
      const plain = (await post(w, w.cash, w.accountant)).body;
      const detail = await callRoute(journalsRouter, 'get', '/:id', { params: { id: made.id }, ...w.accountant });
      expect(detail.body).toMatchObject({ controlReason: REASON, originFiscalYear: null });
      const list = async (query: Record<string, string>) =>
        (await callRoute(journalsRouter, 'get', '/', { query: { search: 'IT-CJ', limit: '200', ...query }, ...w.accountant })).body.data.map((j: any) => j.id);
      expect(await list({})).toEqual(expect.arrayContaining([made.id, plain.id]));
      expect(await list({ controlOnly: 'true' })).toEqual([made.id]);

      const spec = journalExport({ id: made.id }, [{ entryNumber: 'asc' }], 'id');
      const rows: Row[] = [];
      for await (const page of spec.rows(w.tx)) rows.push(...page);
      const reasonColumn = spec.headers.indexOf('Alasan akun kontrol');
      expect(rows.map((r) => [r.length, r[reasonColumn], r[spec.headers.indexOf('Debit')]])).toEqual([[spec.headers.length, REASON, 20_000], [spec.headers.length, REASON, 0]]);

      const { data } = (await callRoute(journalsRouter, 'get', '/control-accounts', w.accountant)).body;
      expect(data).toEqual(expect.arrayContaining([{ accountId: w.idle, kind: 'INVENTORY' }, { accountId: await w.of('RETAINED_EARNINGS'), kind: 'RETAINED_EARNINGS' }]));
      expect(data.map((a: any) => a.accountId)).not.toContain(await w.of('CUSTOMER_DEPOSIT'));

      const offered = async (actor: Actor) => (await callRoute(coaRouter, 'get', '/flat', { query: { rule: 'manual_journal' }, ...actor })).body.map((a: any) => a.id);
      expect(await offered(w.accountant)).not.toContain(w.idle);
      expect(await offered(w.admin)).toContain(w.idle);

      const cancel = (actor: Actor) => callRoute(journalsRouter, 'patch', '/:id/cancel', { params: { id: made.id }, body: { reason: 'uji batal jurnal' }, ...actor });
      expect((await cancel(w.accountant)).body.code).toBe('ACCOUNT_CONTROL');
      expect((await cancel(w.admin)).status).toBe(200);
    });
  }, 120_000);
});
