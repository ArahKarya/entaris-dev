/**
 * Integration test: Draft Buku Kas rows that are already in the general ledger (E7-R8, owner
 * decision #30, PR-8.C8).
 *
 * Fixture year 2331 (unique to this file). Everything runs in a rollback transaction; the fixtures
 * are created in it: a fiscal year, a Customer, Payments through submitPaymentInTx on the seeded
 * cash account mapped to CASH, users with the journal module.
 * E7-R8 acceptance:
 * - a Payment of 15 jt received on 10/10 is in the ledger: a cash book row "masuk 15 jt" on 10/10 is
 *   marked with its JV-PAY number, a row on 11/10 is not;
 * - posting without a confirmation is refused (CASH_BOOK_LEDGER_DUPLICATE), after the confirmation
 *   (POST /:id/rows/:rowId/ack-duplicate) the draft is posted;
 * - the side counts (a row "keluar 15 jt" on 10/10 is not marked), a refund Payment going out is
 *   seen like any Payment, the cash book's own journals and cancelled entries are not matches, and an
 *   older Payment entry without a journal is named by its Payment number;
 * - a match found only at posting is refused and stored on the row; a confirmation holds only for
 *   the ref it was given on (an amount edit clears it);
 * - the confirmation names the ref the user saw: a Payment recorded between the review and the
 *   confirmation is refused (409 CASH_BOOK_LEDGER_REF_CHANGED with the current ref), nothing is
 *   confirmed and posting is still refused;
 * - the same row (day, amount, side and description) already posted from another draft is a match too,
 *   named by its JV and draft number (UI/UX audit 61); the confirmation then lets it be posted;
 * - a posted row of another draft with the same day, amount and side but another description is only
 *   named (`similarPosted`), also when its text was corrected before posting; posting stays possible.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import { submitPaymentInTx, type PaymentType } from '../../services/paymentSubmit';
import { refundDepositInTx } from '../../services/depositSettlement';
import { CASH_BOOK_LEDGER_DUPLICATE, CASH_BOOK_LEDGER_REF_CHANGED, CASH_BOOK_NO_LEDGER_MATCH, LEDGER_DUPLICATE_REASON, formatLedgerRefs } from '../../services/cashBookLedgerMatch';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  state.tx = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
  }
}

const Y = 2331;
const OCT10 = `${Y}-10-10`;
const OCT11 = `${Y}-10-11`;
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

interface World {
  cashId: string;
  customerId: string;
  user: { userId: string; role: string };
}

async function world(tx: Tx): Promise<World> {
  await createFiscalYear(tx, { year: Y });
  const cash = await tx.systemAccountMapping.findFirst({ where: { role: 'CASH' }, orderBy: { sortOrder: 'asc' }, select: { accountId: true } });
  expect(cash, 'a CASH account is mapped').not.toBeNull();
  const customer = await tx.party.create({ data: { name: `IT-CBL Customer ${Y}-${tag()}`, partyType: 'Customer', isActive: true } });
  const user = await createCapUser(tx, [], { perms: { journal: 'edit' } });
  return { cashId: cash!.accountId, customerId: customer.id, user };
}

async function pay(tx: Tx, w: World, day: string, amount: number, paymentType: PaymentType = 'Receive') {
  // A Receive with no invoice to settle keeps its money as a deposit credit (PR-8.P3b/8.P4 refuse a
  // silent remainder); the cash line and its JV-PAY stay the same.
  const overpayment = paymentType === 'Receive' ? ({ overpayment: 'deposit' } as const) : {};
  const { payment } = await submitPaymentInTx(tx, { date: day, partyId: w.customerId, paymentType, accountId: w.cashId, amount, ...overpayment }, w.user.userId);
  return payment;
}

interface RowInput { date: string; masuk?: number; keluar?: number; txnType: string }

async function createDraft(w: World, rows: RowInput[]) {
  const res = await callRoute(cashBookDraftsRouter, 'post', '/', {
    ...w.user,
    body: { entryDate: OCT10, cashAccountId: w.cashId, rows: rows.map((r, i) => ({ ...r, description: `IT-CBL ${Y} baris ${i + 1} ${tag()}` })) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; rows: Array<{ id: string; idx: number; duplicateRef: string | null; needsReview: boolean; reason: string | null }>; ledgerDuplicateCount: number };
}

const post = (w: World, id: string, partial?: boolean) =>
  callRoute(cashBookDraftsRouter, 'post', '/:id/post', { ...w.user, params: { id }, body: partial === undefined ? {} : { partial } });
const ack = (w: World, id: string, rowId: string, duplicateRef: string) =>
  callRoute(cashBookDraftsRouter, 'post', '/:id/rows/:rowId/ack-duplicate', { ...w.user, params: { id, rowId }, body: { duplicateRef } });
const rowOf = (tx: Tx, id: string) => tx.cashBookDraftRow.findUniqueOrThrow({ where: { id } });
const jvOf = async (tx: Tx, paymentNumber: string) => (await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${paymentNumber}` } })).entryNumber;

d('cash book rows already in the ledger (E7-R8 acceptance)', () => {
  it('15 jt received on 10/10 marks the 10/10 row with its JV-PAY, not the 11/10 row; posting waits for the confirmation', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const payment = await pay(tx, w, OCT10, 15_000_000);
      const jv = await jvOf(tx, payment.paymentNumber);
      expect(jv).toMatch(/^JV-PAY-/);

      const draft = await createDraft(w, [
        { date: OCT10, masuk: 15_000_000, txnType: 'pemasukan' },
        { date: OCT11, masuk: 15_000_000, txnType: 'pemasukan' },
      ]);
      const [first, second] = draft.rows;
      expect(first).toMatchObject({ idx: 1, duplicateRef: jv, needsReview: true });
      expect(first.reason).toContain(`${LEDGER_DUPLICATE_REASON} (${jv})`);
      expect(second.duplicateRef).toBeNull();
      expect(draft.ledgerDuplicateCount).toBe(1);

      const refused = await post(w, draft.id);
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        code: CASH_BOOK_LEDGER_DUPLICATE,
        failed: [{ idx: 1, code: CASH_BOOK_LEDGER_DUPLICATE, duplicateRef: jv, error: expect.stringContaining(jv) }],
      });
      expect(await tx.cashBookDraftRow.count({ where: { draftId: draft.id, journalEntryId: { not: null } } })).toBe(0);
      expect((await tx.cashBookDraft.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('Draft');

      const confirmed = await ack(w, draft.id, first.id, jv);
      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
      expect(confirmed.body).toMatchObject({ idx: 1, duplicateRef: jv, draft: { ledgerDuplicateCount: 0 } });
      expect(await rowOf(tx, first.id)).toMatchObject({ duplicateRef: jv, duplicateAckBy: w.user.userId, duplicateAckAt: expect.any(Date) });

      const posted = await post(w, draft.id);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      expect(posted.body).toMatchObject({ status: 'Posted', postedCount: 2, failed: [], totalAmount: 30_000_000 });
    });
  });

  it('a confirmation is refused on a row without a match, and a row edit that changes the match clears it', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const payment = await pay(tx, w, OCT10, 15_000_000);
      const jv = await jvOf(tx, payment.paymentNumber);
      const draft = await createDraft(w, [
        { date: OCT10, masuk: 15_000_000, txnType: 'pemasukan' },
        { date: OCT11, masuk: 15_000_000, txnType: 'pemasukan' },
      ]);
      const [first, second] = draft.rows;

      const nothing = await ack(w, draft.id, second.id, jv);
      expect(nothing).toMatchObject({ status: 400, body: { code: CASH_BOOK_NO_LEDGER_MATCH } });
      expect(await ack(w, draft.id, first.id, jv)).toMatchObject({ status: 200 });

      const edit = (amount: number) => callRoute(cashBookDraftsRouter, 'put', '/:id/rows', { ...w.user, params: { id: draft.id }, body: { rows: [{ id: first.id, amount }] } });
      expect((await edit(15_000_001)).status).toBe(200);
      expect(await rowOf(tx, first.id)).toMatchObject({ duplicateRef: null, duplicateAckBy: null, duplicateAckAt: null });
      expect((await rowOf(tx, first.id)).reason ?? '').not.toContain(LEDGER_DUPLICATE_REASON);

      expect((await edit(15_000_000)).status).toBe(200);
      expect(await rowOf(tx, first.id)).toMatchObject({ duplicateRef: jv, duplicateAckBy: null, needsReview: true });
      expect((await post(w, draft.id)).body).toMatchObject({ code: CASH_BOOK_LEDGER_DUPLICATE });
    });
  });

  it('the side counts, a refund going out is seen, and cash book journals or cancelled entries are no match', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const { depositCredit } = await submitPaymentInTx(tx, {
        date: OCT10, partyId: w.customerId, paymentType: 'Receive', accountId: w.cashId, amount: 15_000_000, overpayment: 'deposit',
      }, w.user.userId);
      // Money going out to the Customer: a refund of the Receive's deposit credit (a refund names its
      // source, PR-8.P5; a deposit refund may not be dated after today, PR-8.D3a), journal JV-<PAY>.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${Y}-12-28T10:00:00+07:00`));
      const refund = await refundDepositInTx(tx, {
        side: 'CUSTOMER', depositId: depositCredit!.id, date: OCT10, cashAccountId: w.cashId, amount: 2_000_000, userId: w.user.userId,
      }).finally(() => vi.useRealTimers());
      const cancelled = await pay(tx, w, OCT10, 3_000_000);
      const cancelledJv = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${cancelled.paymentNumber}` } });
      await tx.journalEntry.update({ where: { id: cancelledJv.id }, data: { status: 'Cancelled' } });
      await tx.accountingLedgerEntry.updateMany({ where: { referenceType: 'JournalEntry', referenceId: cancelledJv.id }, data: { isCancelled: true } });

      // A cash book journal on 11/10 (posted from an earlier draft) is not a ledger match for a later draft.
      const earlier = await createDraft(w, [{ date: OCT11, keluar: 400_000, txnType: 'pengeluaran' }]);
      expect((await post(w, earlier.id)).status).toBe(200);

      const draft = await createDraft(w, [
        { date: OCT10, keluar: 15_000_000, txnType: 'pengeluaran' },
        { date: OCT10, keluar: 2_000_000, txnType: 'pengeluaran' },
        { date: OCT10, masuk: 3_000_000, txnType: 'pemasukan' },
        { date: OCT11, keluar: 400_000, txnType: 'pengeluaran' },
      ]);
      expect(draft.rows.map((r) => r.duplicateRef)).toEqual([null, await jvOf(tx, refund.paymentNumber), null, null]);
    });
  });

  it('an older Payment entry without a journal is named by its Payment number', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const payment = await pay(tx, w, OCT10, 7_500_000);
      const jv = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${payment.paymentNumber}` } });
      // The pre-journal form: the same balanced ledger pair, referenced to the Payment.
      const moved = await tx.accountingLedgerEntry.updateMany({
        where: { referenceType: 'JournalEntry', referenceId: jv.id },
        data: { referenceType: 'Payment', referenceId: payment.id },
      });
      expect(moved.count).toBe(2);
      const draft = await createDraft(w, [{ date: OCT10, masuk: 7_500_000, txnType: 'pemasukan' }]);
      expect(draft.rows[0].duplicateRef).toBe(payment.paymentNumber);
    });
  });

  it('a Payment entered after the draft is caught at posting and stored on the row; partial posts the others', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const draft = await createDraft(w, [
        { date: OCT10, masuk: 15_000_000, txnType: 'pemasukan' },
        { date: OCT11, masuk: 1_000_000, txnType: 'pemasukan' },
      ]);
      expect(draft.rows.map((r) => r.duplicateRef)).toEqual([null, null]);
      const jv = await jvOf(tx, (await pay(tx, w, OCT10, 15_000_000)).paymentNumber);

      const refused = await post(w, draft.id);
      expect(refused.body).toMatchObject({ code: CASH_BOOK_LEDGER_DUPLICATE, failed: [{ idx: 1, duplicateRef: jv }] });
      expect(await rowOf(tx, draft.rows[0].id)).toMatchObject({ duplicateRef: jv, duplicateAckAt: null, needsReview: true });

      const partial = await post(w, draft.id, true);
      expect(partial.status).toBe(200);
      expect(partial.body).toMatchObject({ status: 'PartiallyPosted', postedCount: 1, failed: [{ idx: 1, code: CASH_BOOK_LEDGER_DUPLICATE }] });
      expect(await ack(w, draft.id, draft.rows[0].id, jv)).toMatchObject({ status: 200 });
      expect((await post(w, draft.id)).body).toMatchObject({ status: 'Posted', postedCount: 1 });
    });
  });
  it('a confirmation sent for the ref the user saw is refused when another Payment matched in between', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const first = await jvOf(tx, (await pay(tx, w, OCT10, 15_000_000)).paymentNumber);
      const draft = await createDraft(w, [{ date: OCT10, masuk: 15_000_000, txnType: 'pemasukan' }]);
      const row = draft.rows[0];
      expect(row.duplicateRef).toBe(first);

      // The reviewer sees only `first`; the same receipt is then recorded as another Payment.
      const second = await jvOf(tx, (await pay(tx, w, OCT10, 15_000_000)).paymentNumber);
      const both = formatLedgerRefs([first, second]);

      const stale = await ack(w, draft.id, row.id, first);
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(stale.body).toMatchObject({ code: CASH_BOOK_LEDGER_REF_CHANGED, duplicateRef: both, error: expect.stringContaining(second) });
      expect(await rowOf(tx, row.id)).toMatchObject({ duplicateRef: both, duplicateAckBy: null, duplicateAckAt: null });
      expect((await post(w, draft.id)).body).toMatchObject({ code: CASH_BOOK_LEDGER_DUPLICATE, failed: [{ idx: 1, duplicateRef: both }] });
      expect(await tx.cashBookDraftRow.count({ where: { draftId: draft.id, journalEntryId: { not: null } } })).toBe(0);

      expect((await ack(w, draft.id, row.id, '  ')).status).toBe(400);
      expect(await ack(w, draft.id, row.id, both)).toMatchObject({ status: 200, body: { idx: 1, duplicateRef: both } });
      expect((await post(w, draft.id)).body).toMatchObject({ status: 'Posted', postedCount: 1 });
    });
  });

  it('the same row posted from another draft is asked about at posting, also when both drafts were open together', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const text = `Fotokopi ${tag()}`;
      const page = async (description: string) => {
        const res = await callRoute(cashBookDraftsRouter, 'post', '/', {
          ...w.user, body: { entryDate: OCT10, cashAccountId: w.cashId, rows: [{ date: OCT10, keluar: 35_000, txnType: 'pengeluaran', description }] },
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body as { id: string; draftNumber: string; rows: Array<{ id: string; duplicateRef: string | null; duplicateOf: string | null }> };
      };
      const first = await page(text);
      const together = await page(text);
      expect(together.rows[0]).toMatchObject({ duplicateRef: null, duplicateOf: first.draftNumber });
      const posted = await post(w, first.id);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      const ref = `${posted.body.journals[0].entryNumber}/${first.draftNumber}`;

      expect((await post(w, together.id)).body).toMatchObject({ code: CASH_BOOK_LEDGER_DUPLICATE, failed: [{ idx: 1, duplicateRef: ref }] });

      // Pasted again afterwards: marked at once. Another description on the same day is another purchase.
      const again = await page(`  ${text.toUpperCase()}. `);
      expect(again.rows[0].duplicateRef).toBe(ref);
      const other = await page(`${text} lagi`);
      expect(other.rows[0].duplicateRef).toBeNull();
      const rename = await callRoute(cashBookDraftsRouter, 'put', '/:id/rows', { ...w.user, params: { id: other.id }, body: { rows: [{ id: other.rows[0].id, description: text }] } });
      expect(rename.body.draft.rows[0].duplicateRef).toBe(ref);

      expect(await ack(w, together.id, together.rows[0].id, ref)).toMatchObject({ status: 200 });
      expect((await post(w, together.id)).body).toMatchObject({ status: 'Posted', postedCount: 1 });
    });
  });

  it('a page pasted again after its texts were corrected names the posted rows, and can still be posted', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = tag();
      interface Page { id: string; draftNumber: string; rows: Array<{ id: string; duplicateRef: string | null; similarPosted: string | null }> }
      const page = async (rows: Array<{ description: string; keluar: number }>, date = OCT10) => {
        const res = await callRoute(cashBookDraftsRouter, 'post', '/', {
          ...w.user, body: { entryDate: OCT10, cashAccountId: w.cashId, rows: rows.map((r) => ({ ...r, date, txnType: 'pengeluaran' })) },
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body as Page;
      };
      const pasted = [{ description: `Fotokopi ${t}`, keluar: 35_000 }, { description: `Parkir ${t}`, keluar: 35_000 }];
      const first = await page(pasted);
      expect(first.rows.map((r) => r.similarPosted)).toEqual([null, null]);
      const corrected = await callRoute(cashBookDraftsRouter, 'put', '/:id/rows', {
        ...w.user, params: { id: first.id }, body: { rows: [{ id: first.rows[0].id, description: `Fotokopi audit dokumen ${t}` }] },
      });
      expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
      const posted = await post(w, first.id);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      const [jv1, jv2] = (posted.body.journals as Array<{ entryNumber: string }>).map((j) => `${j.entryNumber}/${first.draftNumber}`);

      // Parkir is the same row; Fotokopi names only the row that no line of this page repeats.
      const again = await page(pasted);
      expect(again.rows[0]).toMatchObject({ duplicateRef: null, similarPosted: jv1 });
      expect(again.rows[1]).toMatchObject({ duplicateRef: jv2, similarPosted: null });

      // Another day or amount names nothing; a draft does not name its own posted rows.
      expect((await page([{ description: `Fotokopi ${t}`, keluar: 35_000 }], OCT11)).rows[0].similarPosted).toBeNull();
      expect((await page([{ description: `Fotokopi ${t}`, keluar: 35_001 }])).rows[0].similarPosted).toBeNull();
      const own = await callRoute(cashBookDraftsRouter, 'get', '/:id', { ...w.user, params: { id: first.id } });
      expect((own.body as Page).rows.map((r) => r.similarPosted)).toEqual([null, null]);

      const only = await page([{ description: `Fotokopi ${t}`, keluar: 35_000 }]);
      expect((await post(w, only.id)).body).toMatchObject({ status: 'Posted', postedCount: 1 });
    });
  });
});
