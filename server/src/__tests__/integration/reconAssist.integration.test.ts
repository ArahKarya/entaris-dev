/**
 * Reconciliation help (plan step 13 PR-13.B5, fixture year 2629): correcting or deleting one statement
 * line, and match suggestions that write nothing.
 *
 * Rollback transactions for all but the races, which commit their own rows on separate connections
 * and delete them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import reconciliationRouter from '../../routes/reconciliation';
import {
  draftFigures, RECON_ITEM_MATCHED, RECON_ITEM_NOT_FOUND, RECON_NOT_BALANCED, RECON_STATEMENT_DATE_INVALID,
} from '../../services/bankReconciliation';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { postJournal } from '../../services/ledger/postJournal';
import { suggestForReconciliation, type LineSuggestion } from '../../services/reconciliationSuggest';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { McpHarness, airaAccountant, inRollback, mcpToken } from '../helpers/mcpHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree, bankStatement, createReportWorld, mapWorldCash, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2629;
const JT = 1_000_000;
const TIMEOUT = 180_000;
const day = (md: string) => `${Y}-${md}`;
const mcp = new McpHarness();

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });

/** A rolled back report world whose cash leaf is a bank account; its reports must agree at the end. */
const inWorld = (fn: (tx: Tx, w: ReportWorld) => Promise<void>) => inRollback(state, async (tx) => {
  const w = await createReportWorld(tx, Y);
  await mapWorldCash(tx, w);
  await fn(tx, w);
  await assertReportsAgree(tx, { day: day('12-31'), fyStart: w.fy.startDay });
});

/** A cash movement of `amount` (+ in, - out) against capital. */
async function cashEntry(tx: Tx, w: ReportWorld, at: string, amount: number, narration = `IT-13B5 ${at}`) {
  const { cash, capital } = w.accounts;
  const [debit, credit] = amount >= 0 ? [cash, capital] : [capital, cash];
  const size = Math.abs(amount);
  const { journal } = await postReportJournal(tx, w, { at: day(at), lines: [{ accountId: debit.id, debit: size }, { accountId: credit.id, credit: size }], narration });
  const { id } = await tx.accountingLedgerEntry.findFirstOrThrow({ where: { referenceType: 'JournalEntry', referenceId: journal.id, accountId: cash.id }, select: { id: true } });
  return { id, journalId: journal.id };
}

const statement = (w: ReportWorld, md: string, lines: Array<{ amount: number; desc?: string }>) => bankStatement(w, { day: day(md), balance: 0, lines });
const suggest = (id: string, query: Record<string, string> = {}) => callRoute(reconciliationRouter, 'get', '/:id/suggestions', { params: { id }, query });
const editLine = (id: string, itemId: string, body: unknown) => callRoute(reconciliationRouter, 'patch', '/:id/items/:itemId', { params: { id, itemId }, body });
const dropLine = (id: string, itemId: string) => callRoute(reconciliationRouter, 'delete', '/:id/items/:itemId', { params: { id, itemId } });
const match = (id: string, itemId: string, ledgerEntryId: string) => callRoute(reconciliationRouter, 'patch', '/:id/match', { params: { id }, body: { itemId, ledgerEntryId } });
const complete = (id: string) => callRoute(reconciliationRouter, 'post', '/:id/complete', { params: { id } });
const refusal = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const byItem = (body: { items: LineSuggestion[] }) => new Map(body.items.map((i) => [i.itemId, i]));
const candidates = (s: LineSuggestion | undefined) => s?.candidates.map((c) => [c.ledgerEntryId, c.keyakinan]);

d('match suggestions', () => {
  it('suggest entries of exactly the amount, certain only for a single pair, and write nothing in ten calls', async () => {
    await inWorld(async (tx, w) => {
      const rent = await cashEntry(tx, w, '01-05', -7 * JT, 'Sewa gudang');
      const near = await cashEntry(tx, w, '01-30', 3 * JT, 'Terima CV Lumbung');
      const far = await cashEntry(tx, w, '01-02', 3 * JT, 'Terima PT Maju');
      const single = await cashEntry(tx, w, '01-15', 4 * JT);
      const rec = await statement(w, '01-31', [{ amount: -7 * JT }, { amount: 3 * JT, desc: 'PT MAJU' }, { amount: 4 * JT }, { amount: 4 * JT }, { amount: 9 * JT }]);
      const [out, twoEntries, first, second, none] = rec.itemIds;
      const rows = async () => JSON.stringify([
        await tx.bankReconciliation.findMany({ orderBy: { id: 'asc' } }), await tx.bankReconciliationItem.findMany({ orderBy: { id: 'asc' } }),
        await tx.accountingLedgerEntry.findMany({ where: { fiscalYearId: w.fy.id }, orderBy: { id: 'asc' } }),
      ]);
      const before = await rows();
      const answers = [];
      for (let i = 0; i < 10; i += 1) answers.push(await suggest(rec.id));
      expect(await rows()).toBe(before);
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);

      const { status, body } = answers[0];
      expect([status, body.summary, body.statementDay]).toEqual([200, { unmatched: 5, tinggi: 1, tanpaPasangan: 1, entriDibatalkan: 0 }, day('01-31')]);
      const items = byItem(body);
      expect(candidates(items.get(out))).toEqual([[rent.id, 'tinggi']]);
      expect(candidates(items.get(twoEntries))).toEqual([[near.id, 'rendah'], [far.id, 'rendah']]);
      for (const id of [first, second]) expect(candidates(items.get(id))).toEqual([[single.id, 'rendah']]);
      expect(items.get(none)).toMatchObject({ hasil: 'tidak_ada_pasangan', candidateCount: 0, candidates: [] });
      expect(items.get(twoEntries)!.candidates[0]).toMatchObject({ amount: '3000000.00', date: day('01-30'), daysApart: 1, description: 'Terima CV Lumbung' });

      expect((await match(rec.id, out, rent.id)).status).toBe(200);
      expect((await suggest(rec.id)).body.summary).toEqual({ unmatched: 4, tinggi: 0, tanpaPasangan: 1, entriDibatalkan: 0 });
      expect((await suggest('tidak-ada')).status).toBe(404);
    });
  }, TIMEOUT);

  it('never suggest an entry that is matched elsewhere, voided, or dated after the statement', async () => {
    await inWorld(async (tx, w) => {
      const taken = await cashEntry(tx, w, '01-10', 2 * JT);
      const voided = await cashEntry(tx, w, '01-11', 3 * JT);
      await cashEntry(tx, w, '02-01', 5 * JT);
      expect(await voidJournalByIdInTx(tx, voided.journalId)).toBe(true);
      // Matched in a later month: still outstanding in January, but recon_match would refuse it.
      const february = await statement(w, '02-28', [{ amount: 2 * JT }]);
      expect((await match(february.id, february.itemIds[0], taken.id)).status).toBe(200);
      const january = await statement(w, '01-31', [{ amount: 2 * JT }, { amount: 3 * JT }, { amount: 5 * JT }]);
      const { body } = await suggest(january.id);
      expect(body.items.map((i: LineSuggestion) => [i.hasil, i.candidateCount])).toEqual(Array(3).fill(['tidak_ada_pasangan', 0]));
    });
  }, TIMEOUT);

  it('report a line whose matched entry was voided since, and suggest the replacement once it is unmatched', async () => {
    await inWorld(async (tx, w) => {
      const wrong = await cashEntry(tx, w, '01-10', 5 * JT);
      const rec = await statement(w, '01-31', [{ amount: 5 * JT }, { amount: 9 * JT }]);
      const [line] = rec.itemIds;
      expect((await match(rec.id, line, wrong.id)).status).toBe(200);
      expect((await suggest(rec.id)).body.summary).toEqual({ unmatched: 1, tinggi: 0, tanpaPasangan: 1, entriDibatalkan: 0 });

      expect(await voidJournalByIdInTx(tx, wrong.journalId)).toBe(true);
      const replacement = await cashEntry(tx, w, '01-10', 5 * JT);
      const { body } = await suggest(rec.id);
      expect(body.summary).toEqual({ unmatched: 2, tinggi: 0, tanpaPasangan: 1, entriDibatalkan: 1 });
      const { unmatchedStatement } = await draftFigures(tx, await tx.bankReconciliation.findUniqueOrThrow({ where: { id: rec.id } }));
      expect(body.summary.unmatched).toBe(unmatchedStatement.count);
      // No candidate yet: recon_match refuses a line that is still matched.
      expect(byItem(body).get(line)).toMatchObject({ hasil: 'entri_dibatalkan', candidateCount: 0, candidates: [] });
      expect((await match(rec.id, line, replacement.id)).status).toBe(400);

      expect((await callRoute(reconciliationRouter, 'patch', '/:id/unmatch', { params: { id: rec.id }, body: { itemId: line } })).status).toBe(200);
      const after = (await suggest(rec.id)).body;
      expect(after.summary).toEqual({ unmatched: 2, tinggi: 1, tanpaPasangan: 1, entriDibatalkan: 0 });
      expect(candidates(byItem(after).get(line))).toEqual([[replacement.id, 'tinggi']]);
    });
  }, TIMEOUT);

  it('never load the whole of a very long description', async () => {
    await inWorld(async (tx, w) => {
      const long = 'Terima PT Maju '.repeat(20_000);
      const rec = await statement(w, '01-31', [{ amount: 3 * JT, desc: long }]);
      const loaded: number[] = [];
      const db = {
        $queryRaw: async (...a: Parameters<Tx['$queryRaw']>) => {
          const rows = await tx.$queryRaw<Array<{ description: string | null }>>(...a);
          loaded.push(...rows.map((r) => r.description?.length ?? 0));
          return rows;
        },
        bankReconciliation: tx.bankReconciliation,
      } as unknown as Tx;
      const { items } = await suggestForReconciliation(db, rec.id, { cursor: null, limit: 30 });
      expect(items[0].statementDesc).toBe(`${long.slice(0, 200)}…`);
      expect(loaded).toEqual([201]);
    });
  }, TIMEOUT);

  it('are not certain while an open line of another reconciliation has the same amount', async () => {
    await inWorld(async (tx, w) => {
      const january = await statement(w, '01-31', [{ amount: -15_000, desc: 'Biaya admin' }]);
      const late = await cashEntry(tx, w, '01-31', -15_000, 'Biaya admin Januari');
      const february = await statement(w, '02-28', [{ amount: -15_000, desc: 'Biaya admin' }]);
      expect(candidates((await suggest(february.id)).body.items[0])).toEqual([[late.id, 'rendah']]);
      expect((await dropLine(january.id, january.itemIds[0])).status).toBe(200);
      expect(candidates((await suggest(february.id)).body.items[0])).toEqual([[late.id, 'tinggi']]);
    });
  }, TIMEOUT);

  it('300 lines x 2,000 entries: as many queries as for one line, and pages without a gap', async () => {
    await inWorld(async (tx, w) => {
      const { cash, revenue } = w.accounts;
      await postVolume(tx, w, { firstDay: day('03-01'), journals: 20, pairs: 100, debitId: cash.id, creditId: revenue.id });
      const small = await statement(w, '06-30', [{ amount: 10 }]);
      const large = await statement(w, '05-31', Array.from({ length: 300 }, (_, i) => ({ amount: (1001 + i * 6) / 100 })));
      const queries = async (id: string, limit: number) => {
        let n = 0;
        const db = {
          $queryRaw: (...a: Parameters<Tx['$queryRaw']>) => { n += 1; return tx.$queryRaw(...a); },
          bankReconciliation: { findUnique: (a: never) => { n += 1; return tx.bankReconciliation.findUnique(a); } },
        } as unknown as Tx;
        return { got: await suggestForReconciliation(db, id, { cursor: null, limit }), n };
      };
      const one = await queries(small.id, 500);
      const all = await queries(large.id, 500);
      expect([one.n, all.n]).toEqual([3, 3]);
      expect(all.got.summary).toEqual({ unmatched: 300, tinggi: 300, tanpaPasangan: 0, entriDibatalkan: 0 });
      expect([all.got.items.length, all.got.truncated, all.got.nextCursor]).toEqual([300, false, null]);

      // A line deleted between two pages does not shift the next one.
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { body: Awaited<ReturnType<typeof suggestForReconciliation>> } = await suggest(large.id, cursor ? { cursor, limit: '120' } : { limit: '120' });
        if (seen.length === 0) expect((await dropLine(large.id, page.body.items[0].itemId)).status).toBe(200);
        seen.push(...page.body.items.map((i) => i.itemId));
        cursor = page.body.nextCursor;
      } while (cursor);
      expect(seen).toEqual(all.got.items.map((i) => i.itemId));
      expect((await suggest(large.id)).body.items).toHaveLength(30);
      expect((await suggest(large.id, { cursor: 'bukan-kursor' })).status).toBe(400);
    });
  }, TIMEOUT);
});

d('correcting and deleting a statement line', () => {
  it('works on an unmatched line of a Draft only', async () => {
    await inWorld(async (tx, w) => {
      const entry = await cashEntry(tx, w, '01-05', 8 * JT);
      const rec = await statement(w, '01-31', [{ amount: 80 * JT, desc: 'salah nol' }, { amount: JT }]);
      const other = await statement(w, '02-28', [{ amount: JT }]);
      const [wrong, twice] = rec.itemIds;

      const fixed = await editLine(rec.id, wrong, { statementAmount: 8 * JT });
      expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
      expect([Number(fixed.body.statementAmount), fixed.body.statementDesc]).toEqual([8 * JT, 'salah nol']);
      const cleared = await editLine(rec.id, wrong, { statementDesc: null, statementDate: day('01-06') });
      expect([Number(cleared.body.statementAmount), cleared.body.statementDesc, new Date(cleared.body.statementDate).toISOString()]).toEqual([8 * JT, null, `${day('01-06')}T00:00:00.000Z`]);

      for (const body of [{}, { statementAmount: '' }, { statementAmount: null }, { statementAmount: 'x' }]) expect((await editLine(rec.id, wrong, body)).status, JSON.stringify(body)).toBe(400);
      expect(refusal(await editLine(rec.id, wrong, { statementDate: '06/01/2629' }))).toEqual([400, RECON_STATEMENT_DATE_INVALID]);
      expect(refusal(await editLine(rec.id, other.itemIds[0], { statementAmount: 1 }))).toEqual([404, RECON_ITEM_NOT_FOUND]);
      expect(refusal(await dropLine(rec.id, other.itemIds[0]))).toEqual([404, RECON_ITEM_NOT_FOUND]);

      expect((await match(rec.id, wrong, entry.id)).status).toBe(200);
      expect(refusal(await editLine(rec.id, wrong, { statementAmount: 1 }))).toEqual([409, RECON_ITEM_MATCHED]);
      expect(refusal(await dropLine(rec.id, wrong))).toEqual([409, RECON_ITEM_MATCHED]);

      expect((await dropLine(rec.id, twice)).status).toBe(200);
      expect(refusal(await dropLine(rec.id, twice))).toEqual([404, RECON_ITEM_NOT_FOUND]);
      expect(await tx.bankReconciliationItem.findMany({ where: { reconciliationId: { in: [rec.id, other.id] } }, select: { id: true }, orderBy: { statementAmount: 'desc' } }))
        .toEqual([{ id: wrong }, { id: other.itemIds[0] }]);

      const extra = await callRoute(reconciliationRouter, 'post', '/:id/items', { params: { id: rec.id }, body: { items: [{ statementAmount: -8 * JT }] } });
      expect((await complete(rec.id)).status).toBe(200);
      const [open] = extra.body as Array<{ id: string }>;
      for (const r of [await editLine(rec.id, open.id, { statementAmount: 1 }), await dropLine(rec.id, open.id), await suggest(rec.id)]) {
        expect([r.status, r.body.error]).toEqual([400, 'Rekonsiliasi sudah selesai.']);
      }
      expect(Number((await tx.bankReconciliationItem.findUniqueOrThrow({ where: { id: open.id } })).statementAmount)).toBe(-8 * JT);
    });
  }, TIMEOUT);

  it.each(['standard', 'direct'] as const)('an agent on level %s does it all over /mcp without an approval request', async (level) => {
    await inWorld(async (tx, w) => {
      const entry = await cashEntry(tx, w, '01-05', 8 * JT);
      const rec = await statement(w, '01-31', [{ amount: 80 * JT }, { amount: JT }]);
      const token = await mcpToken(await airaAccountant(tx, level));
      const requests = await tx.approvalRequest.count();
      const ran = async (tool: string, args: Record<string, unknown>) => {
        const answer = await mcp.call(token, tool, { id: rec.id, ...args });
        expect(answer.body, answer.text).toMatchObject({ ok: true, status: 200 });
        return answer.body.data;
      };
      await ran('recon_item_update', { itemId: rec.itemIds[0], statementAmount: 8 * JT });
      const { items } = await ran('recon_suggest', {});
      const pair = items.find((i: LineSuggestion) => i.itemId === rec.itemIds[0]);
      expect(candidates(pair)).toEqual([[entry.id, 'tinggi']]);
      await ran('recon_match', { itemId: pair.itemId, ledgerEntryId: pair.candidates[0].ledgerEntryId });
      await ran('recon_item_delete', { itemId: rec.itemIds[1] });
      const refused = await mcp.call(token, 'recon_item_delete', { id: rec.id, itemId: rec.itemIds[0] });
      expect(refused.body).toMatchObject({ ok: false, status: 409, details: { code: RECON_ITEM_MATCHED } });
      expect(await tx.approvalRequest.count()).toBe(requests);
      // The trail names the agent and keeps what the line said before.
      const trail = async (action: string, entityId: string) =>
        tx.auditLog.findMany({ where: { entityType: 'reconciliation', action, entityId, via: 'mcp' }, orderBy: { createdAt: 'asc' } });
      expect((await trail('UPDATE', rec.itemIds[0]))[0].newValues).toMatchObject({ statementAmount: '8000000', previous: { statementAmount: '80000000' } });
      expect((await trail('DELETE', rec.itemIds[1]))[0].newValues).toMatchObject({ statementAmount: '1000000' });
    });
  }, TIMEOUT);
});

d('races with Complete (committed rows, separate connections)', () => {
  /** A committed 30 Apr Draft at a 0.00 difference: a matched 10 jt line and an open 1 jt line. */
  async function balancedDraft(run: (rec: { id: string; openId: string }) => Promise<void>) {
    const db = state.real!;
    const user = await db.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const fy = await createFiscalYear(db as unknown as Tx, { year: Y });
    const accountIds: string[] = [];
    try {
      for (const rootType of ['ASSET', 'EQUITY'] as const) {
        const name = `IT-13B5-${rootType}-${Date.now()}`;
        accountIds.push((await db.account.create({ data: { name, accountNumber: name, accountType: rootType, rootType } })).id);
      }
      const [cash, capital] = accountIds;
      const { journal } = await db.$transaction((tx) => postJournal(tx, {
        date: new Date(`${day('04-10')}T10:00:00.000+07:00`), narration: 'IT-13B5 balapan', sourceType: 'MANUAL', createdBy: user.id, accountRule: manualJournalRule(true), partyRule: 'off',
        lines: [{ accountId: cash, debit: '10000000.00', credit: '0.00', partyId: null }, { accountId: capital, debit: '0.00', credit: '10000000.00', partyId: null }],
      }));
      const entry = await db.accountingLedgerEntry.findFirstOrThrow({ where: { referenceId: journal.id, accountId: cash } });
      const rec = await db.bankReconciliation.create({
        data: {
          accountId: cash, statementDate: new Date(day('04-30')), statementBalance: 11 * JT, bookBalance: 10 * JT, createdBy: user.id,
          items: { create: [{ statementAmount: 10 * JT, ledgerEntryId: entry.id, isMatched: true }, { statementAmount: JT }] },
        },
        include: { items: true },
      });
      await run({ id: rec.id, openId: rec.items.find((i) => !i.isMatched)!.id });
    } finally {
      await db.bankReconciliation.deleteMany({ where: { accountId: { in: accountIds } } });
      await db.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await db.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
      await db.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await db.account.deleteMany({ where: { id: { in: accountIds } } });
      await db.fiscalYear.delete({ where: { id: fy.id } });
    }
  }

  it.each([
    ['a correction', (id: string, itemId: string) => editLine(id, itemId, { statementAmount: 2 * JT })],
    ['a deletion', dropLine],
  ])('%s and Complete at once: exactly one is refused, and a Completed one stays at 0.00', async (_label, change) => {
    await balancedDraft(async ({ id, openId }) => {
      // The row is held until both wait for it, so they really compete.
      let results: Promise<Array<Awaited<ReturnType<typeof complete>>>> | undefined;
      await state.real!.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM bank_reconciliations WHERE id = ${id} FOR UPDATE`;
        results = Promise.all([complete(id), change(id, openId)]);
        await vi.waitFor(async () => {
          const [{ n }] = await state.real!.$queryRaw<[{ n: number }]>`
            SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%bank_reconciliations%'`;
          expect(n).toBeGreaterThanOrEqual(2);
        }, { timeout: 15_000, interval: 50 });
      }, { timeout: 30_000 });
      const [done, changed] = await results!;
      const rec = await state.real!.bankReconciliation.findUniqueOrThrow({ where: { id } });
      const { difference } = await draftFigures(state.real!, rec);
      if (done.status === 200) {
        expect([changed.status, changed.body.error, rec.status, difference.toFixed(2)]).toEqual([400, 'Rekonsiliasi sudah selesai.', 'Completed', '0.00']);
      } else {
        expect([changed.status, ...refusal(done), rec.status, difference.isZero()]).toEqual([200, 400, RECON_NOT_BALANCED, 'Draft', false]);
      }
    });
  }, TIMEOUT);
});
