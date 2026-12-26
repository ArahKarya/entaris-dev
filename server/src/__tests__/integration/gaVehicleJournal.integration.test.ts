/**
 * Integration test: the GA vehicle service journal (E7-R6, PR-8.C6) through the real route handlers.
 * - posting (POST .../services with postJournal, POST .../services/:sid/journal) and cancelling
 *   (DELETE .../services/:sid/journal) need payment_request edit: without it 403, and a log asked
 *   to be posted on creation is not stored;
 * - GA_VEHICLE_RULE: debit an EXPENSE account (1.2.3 Piutang Owner is refused), credit an account
 *   mapped to CASH;
 * - a log billed on a purchase invoice (Rp 3.000.000) is never posted or cancelled here: the
 *   invoice stays Submitted with its outstanding, its journal stays, the AP subledger stays clean;
 * - the bill queue cancel of a log billed on a purchase invoice whose price was revised (3 jt to
 *   2,5 jt) cancels the invoice with its revision journal, so the AP subledger stays equal to the GL;
 *   the voided journals carry the user and reason; without doc.cancel (asked by the purchase
 *   module's cancel) it is refused with 403 and nothing changes;
 * - the bill queue posts a service log by journal at its own biaya and tanggal: another amount
 *   (2,5 jt for 3 jt) or date is refused, never dropped;
 * - a log dated in a closed fiscal year is refused (PERIOD_CLOSED).
 * Every fixture lives in a rollback transaction. Fixture year 2328.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertApClean } from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { postedFacts } from '../../mcp/postedFacts';
import { GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN, cancelJournalInTx, payServiceLogViaInvoiceInTx } from '../../services/gaFinance';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { ACCOUNT_ROLE_REQUIRED, ACCOUNT_ROOT_TYPE } from '../../services/ledger/accountGuard';
import {
  GA_VEHICLE_JOURNAL_FORBIDDEN,
  GA_VEHICLE_JOURNAL_VALUE_FIXED,
  GA_VEHICLE_LOG_INVOICED,
} from '../../services/gaVehicleServiceJournal';
import { PERIOD_CLOSED } from '../../utils/periodGuard';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import vehicleRouter from '../../routes/ga/vehicle';
import eamRouter from '../../routes/paymentRequestEam';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2328;
const DAY = `${YEAR}-03-10`;
const INVOICE_AMOUNT = 3_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inTx(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;

interface World {
  assetId: string;
  expense: { id: string };
  cash: { id: string };
  finance: { userId: string; role: string };
  financeCancel: { userId: string; role: string };
  gaOnly: { userId: string; role: string };
}

/** Open year 2328 (or closed), a vehicle, a leaf expense account, a leaf cash account mapped to CASH, and two users. */
async function world(tx: Tx, opts: { closed?: boolean } = {}): Promise<World> {
  await createFiscalYear(tx, { year: YEAR, isClosed: !!opts.closed });
  const t = tag();
  const [category, branch] = await Promise.all([
    tx.gaAssetCategory.create({ data: { code: `IT${YEAR}-GAC-${t}`, name: 'Kendaraan uji' } }),
    tx.gaBranch.create({ data: { code: `IT${YEAR}-GAB-${t}`, name: 'Cabang uji' } }),
  ]);
  const asset = await tx.gaAsset.create({ data: { code: `IT${YEAR}-GA-${t}`, name: 'Mobil uji', categoryId: category.id, branchId: branch.id } });
  const expense = await tx.account.create({
    data: { name: `IT-${YEAR} Beban kendaraan`, accountNumber: `IT${YEAR}-X-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
  });
  const cash = await tx.account.create({
    data: { name: `IT-${YEAR} Kas`, accountNumber: `IT${YEAR}-C-${t}`, accountType: 'ASSET', rootType: 'ASSET' },
  });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'CASH' } });
  await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: cash.id } });
  systemAccounts.invalidateCache();
  const finance = await createCapUser(tx, [], { perms: { ga_vehicle: 'edit', payment_request: 'edit' } });
  const financeCancel = await createCapUser(tx, ['doc.cancel'], { perms: { ga_vehicle: 'edit', payment_request: 'edit' } });
  const gaOnly = await createCapUser(tx, [], { perms: { ga_vehicle: 'edit' } });
  return { assetId: asset.id, expense, cash, finance, financeCancel, gaOnly };
}

async function serviceLog(tx: Tx, w: World, biaya = 750_000) {
  return tx.gaVehicleServiceLog.create({
    data: { assetId: w.assetId, tanggal: new Date(DAY), jenisService: 'OLI', deskripsi: 'Ganti oli', biaya, source: 'EAM' },
  });
}

const journalPath = '/assets/:id/services/:sid/journal';

function postJournalRoute(w: World, user: { userId: string; role: string }, sid: string, body: Record<string, unknown> = {}) {
  return callRoute(vehicleRouter, 'post', journalPath, { ...user, params: { id: w.assetId, sid }, body });
}

function cancelJournalRoute(w: World, user: { userId: string; role: string }, sid: string) {
  return callRoute(vehicleRouter, 'delete', journalPath, { ...user, params: { id: w.assetId, sid } });
}

function billQueueCancel(user: { userId: string; role: string }, id: string, body: Record<string, unknown> = {}) {
  return callRoute(eamRouter, 'post', '/:kind/:id/cancel', { ...user, params: { kind: 'SERVICE_LOG', id }, body });
}

function billQueuePay(user: { userId: string; role: string }, id: string, body: Record<string, unknown>) {
  return callRoute(eamRouter, 'post', '/:kind/:id/pay', { ...user, params: { kind: 'SERVICE_LOG', id }, body });
}

/** A service log of Rp 3.000.000 billed on a purchase invoice of a new Supplier. */
async function invoicedLog(tx: Tx, w: World) {
  const supplier = await tx.party.create({ data: { name: `IT-${YEAR} Bengkel ${tag()}`, partyType: 'Supplier', isActive: true } });
  const log = await serviceLog(tx, w, INVOICE_AMOUNT);
  await payServiceLogViaInvoiceInTx(tx, {
    kind: 'SERVICE_LOG', id: log.id, method: 'PURCHASE_INVOICE', date: DAY, accountId: w.expense.id, partyId: supplier.id, userId: w.finance.userId,
  });
  const billed = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
  return { supplier, log, billed };
}

d('GA vehicle service journal (E7-R6)', () => {
  it('refuses posting on creation without payment_request edit and stores no log', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const res = await callRoute(vehicleRouter, 'post', '/assets/:id/services', {
        ...w.gaOnly,
        params: { id: w.assetId },
        body: { tanggal: DAY, jenisService: 'OLI', deskripsi: 'Ganti oli', biaya: 750_000, postJournal: true, accountId: w.expense.id },
      });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(GA_VEHICLE_JOURNAL_FORBIDDEN);
      expect(await tx.gaVehicleServiceLog.count({ where: { assetId: w.assetId } })).toBe(0);

      const plain = await callRoute(vehicleRouter, 'post', '/assets/:id/services', {
        ...w.gaOnly,
        params: { id: w.assetId },
        body: { tanggal: DAY, jenisService: 'OLI', deskripsi: 'Ganti oli', biaya: 750_000 },
      });
      expect(plain.status).toBe(201);
      expect(plain.body.journalEntryId).toBeNull();
    });
  });

  it('refuses a later posting and a cancel without payment_request edit', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const log = await serviceLog(tx, w);
      const post = await postJournalRoute(w, w.gaOnly, log.id, { accountId: w.expense.id });
      expect(post.status).toBe(403);
      expect((await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } })).journalEntryId).toBeNull();

      const posted = await postJournalRoute(w, w.finance, log.id, { accountId: w.expense.id });
      expect(posted.status).toBe(201);
      const cancel = await cancelJournalRoute(w, w.gaOnly, log.id);
      expect(cancel.status).toBe(403);
      const je = await tx.journalEntry.findUniqueOrThrow({ where: { id: posted.body.journalEntry.id } });
      expect(je.status).toBe('Submitted');
    });
  });

  it('posts DR expense / CR the mapped CASH account through postJournal and cancels it', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const log = await serviceLog(tx, w);
      const res = await postJournalRoute(w, w.finance, log.id, { accountId: w.expense.id });
      expect(res.status).toBe(201);

      const je = await tx.journalEntry.findUniqueOrThrow({ where: { id: res.body.journalEntry.id }, include: { items: true } });
      expect(je.sourceType).toBe('SYSTEM_DOC');
      expect(je.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)]).sort()).toEqual(
        [[w.expense.id, 750_000, 0], [w.cash.id, 0, 750_000]].sort(),
      );
      const ale = await tx.accountingLedgerEntry.findMany({ where: { referenceType: 'JournalEntry', referenceId: je.id } });
      expect(ale).toHaveLength(2);
      expect(ale.reduce((s, r) => s + Number(r.debit) - Number(r.credit), 0)).toBe(0);
      const linked = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
      expect([linked.journalEntryId, linked.accountId, linked.creditAccountId]).toEqual([je.id, w.expense.id, w.cash.id]);

      const cancel = await cancelJournalRoute(w, w.finance, log.id);
      expect(cancel.status).toBe(200);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: je.id } })).status).toBe('Cancelled');
      expect((await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } })).journalEntryId).toBeNull();
    });
  });

  it('refuses a debit to 1.2.3 and a credit to an account not mapped to CASH', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const log = await serviceLog(tx, w);
      const owner = await tx.account.findFirstOrThrow({ where: { accountNumber: '1.2.3', isGroup: false } });

      const debit = await postJournalRoute(w, w.finance, log.id, { accountId: owner.id });
      expect(debit.status).toBe(400);
      expect(debit.body.code).toBe(ACCOUNT_ROOT_TYPE);

      const otherAsset = await tx.account.create({
        data: { name: `IT-${YEAR} Aset lain`, accountNumber: `IT${YEAR}-A-${tag()}`, accountType: 'ASSET', rootType: 'ASSET' },
      });
      const credit = await postJournalRoute(w, w.finance, log.id, { accountId: w.expense.id, creditAccountId: otherAsset.id });
      expect(credit.status).toBe(400);
      expect(credit.body.code).toBe(ACCOUNT_ROLE_REQUIRED);

      expect((await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } })).journalEntryId).toBeNull();
      expect(await tx.journalEntry.count({ where: { items: { some: { accountId: w.expense.id } } } })).toBe(0);
    });
  });

  it('refuses posting and cancelling a log billed on a purchase invoice; the invoice stays Submitted', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const supplier = await tx.party.create({ data: { name: `IT-${YEAR} Bengkel ${tag()}`, partyType: 'Supplier', isActive: true } });
      const log = await serviceLog(tx, w, INVOICE_AMOUNT);
      await payServiceLogViaInvoiceInTx(tx, {
        kind: 'SERVICE_LOG', id: log.id, method: 'PURCHASE_INVOICE', date: DAY, accountId: w.expense.id, partyId: supplier.id, userId: w.finance.userId,
      });
      const billed = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
      expect(billed.purchaseInvoiceId).not.toBeNull();

      const cancel = await cancelJournalRoute(w, w.finance, log.id);
      expect(cancel.status).toBe(400);
      expect(cancel.body.code).toBe(GA_VEHICLE_LOG_INVOICED);

      const post = await postJournalRoute(w, w.finance, log.id, { accountId: w.expense.id });
      expect(post.status).toBe(400);
      expect(post.body.code).toBe(GA_VEHICLE_LOG_INVOICED);

      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: billed.purchaseInvoiceId! } });
      expect(pi.status).toBe('Submitted');
      expect(Number(pi.outstanding)).toBe(INVOICE_AMOUNT);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: billed.journalEntryId! } })).status).toBe('Submitted');
      const after = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
      expect([after.journalEntryId, after.purchaseInvoiceId]).toEqual([billed.journalEntryId, billed.purchaseInvoiceId]);
      await assertApClean(tx, [supplier.id]);
    });
  });

  it('a log billed at another amount than its own cost answers with the amount that was posted', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const supplier = await tx.party.create({ data: { name: `IT-${YEAR} Bengkel ${tag()}`, partyType: 'Supplier', isActive: true } });
      const log = await serviceLog(tx, w, 500_000);
      const { status, body } = await billQueuePay(w.finance, log.id, { method: 'PURCHASE_INVOICE', date: DAY, accountId: w.expense.id, partyId: supplier.id, amount: 5_000_000, confirmFinalAmount: true });
      expect(status, JSON.stringify(body)).toBe(200);
      const invoice = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: body.data.purchaseInvoiceId } });
      expect(postedFacts('eambill_pay', {}, status, JSON.parse(JSON.stringify(body))).amount).toBe(invoice.grandTotal.toFixed(2));
      expect(invoice.grandTotal.toFixed(2)).toBe('5000000.00');
      await assertApClean(tx, [supplier.id]);
    });
  });

  it('the bill queue cancel of a revised invoice voids the revision journal with the invoice', async () => {
    // The revision is dated now: keep it in the fixture year.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${YEAR}-04-10T03:00:00Z`));
    try {
      await inTx(async (tx) => {
        const w = await world(tx);
        const { supplier, log, billed } = await invoicedLog(tx, w);
        const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: billed.purchaseInvoiceId! }, include: { items: true } });
        await revisePurchaseInvoiceInTx(tx, {
          invoiceId: pi.id, lines: [{ itemId: pi.items[0].id, newRate: 2_500_000 }], reason: 'Diskon bengkel susulan',
        }, w.finance.userId);
        const revision = await tx.journalEntry.findFirstOrThrow({ where: { narration: { startsWith: `Revisi harga ${pi.invoiceNumber} (` } } });

        const res = await billQueueCancel(w.financeCancel, log.id, { reason: 'Salah bengkel' });
        expect(res.status).toBe(200);

        const after = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
        expect([after.status, Number(after.outstanding)]).toEqual(['Cancelled', 0]);
        for (const id of [billed.journalEntryId!, revision.id]) {
          const je = await tx.journalEntry.findUniqueOrThrow({ where: { id } });
          expect([je.status, je.cancelledById, je.cancelReason]).toEqual(['Cancelled', w.financeCancel.userId, 'Salah bengkel']);
        }
        const unlinked = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
        expect([unlinked.journalEntryId, unlinked.purchaseInvoiceId]).toEqual([null, null]);
        await assertApClean(tx, [supplier.id]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a log with an invoice and no journal link is not billed again, and the bill queue cancels its invoice', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const { supplier, log, billed } = await invoicedLog(tx, w);
      // What the old journal cancel left behind (audit cause pi-log-without-journal).
      await cancelJournalInTx(tx, billed.journalEntryId!);
      await tx.gaVehicleServiceLog.update({ where: { id: log.id }, data: { journalEntryId: null } });

      await expect(payServiceLogViaInvoiceInTx(tx, {
        kind: 'SERVICE_LOG', id: log.id, method: 'PURCHASE_INVOICE', date: DAY, accountId: w.expense.id, partyId: supplier.id, userId: w.finance.userId,
      })).rejects.toThrow(/sudah terjurnal/);

      const res = await billQueueCancel(w.financeCancel, log.id, { reason: 'Salah bengkel' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: billed.purchaseInvoiceId! } });
      expect([pi.status, Number(pi.outstanding)]).toEqual(['Cancelled', 0]);
      const freed = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
      expect([freed.journalEntryId, freed.purchaseInvoiceId]).toEqual([null, null]);
      await assertApClean(tx, [supplier.id]);
    });
  });

  it('the bill queue refuses cancelling a service log invoice without doc.cancel', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const { supplier, log, billed } = await invoicedLog(tx, w);

      const res = await billQueueCancel(w.finance, log.id, { reason: 'Salah bengkel' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN);

      const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: billed.purchaseInvoiceId! } });
      expect([pi.status, Number(pi.outstanding)]).toEqual(['Submitted', INVOICE_AMOUNT]);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: billed.journalEntryId! } })).status).toBe('Submitted');
      const kept = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
      expect([kept.journalEntryId, kept.purchaseInvoiceId]).toEqual([billed.journalEntryId, billed.purchaseInvoiceId]);
      await assertApClean(tx, [supplier.id]);
    });
  });

  it('the bill queue journal posts the log biaya and tanggal and refuses another amount or date', async () => {
    await inTx(async (tx) => {
      const w = await world(tx);
      const log = await serviceLog(tx, w, INVOICE_AMOUNT);
      const pick = { method: 'JOURNAL', accountId: w.expense.id, creditAccountId: w.cash.id };

      for (const changed of [{ amount: 2_500_000, date: DAY }, { amount: INVOICE_AMOUNT, date: `${YEAR}-05-02` }]) {
        const res = await billQueuePay(w.finance, log.id, { ...pick, ...changed });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe(GA_VEHICLE_JOURNAL_VALUE_FIXED);
      }
      expect((await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } })).journalEntryId).toBeNull();

      const res = await billQueuePay(w.finance, log.id, { ...pick, amount: INVOICE_AMOUNT, date: DAY });
      expect(res.status).toBe(200);
      const linked = await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } });
      const je = await tx.journalEntry.findUniqueOrThrow({ where: { id: linked.journalEntryId! }, include: { items: true } });
      expect(je.date.toISOString().slice(0, 10)).toBe(DAY);
      expect(je.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)]).sort()).toEqual(
        [[w.expense.id, INVOICE_AMOUNT, 0], [w.cash.id, 0, INVOICE_AMOUNT]].sort(),
      );
    });
  });

  it('refuses posting a log dated in a closed fiscal year', async () => {
    await inTx(async (tx) => {
      const w = await world(tx, { closed: true });
      const log = await serviceLog(tx, w);
      const res = await postJournalRoute(w, w.finance, log.id, { accountId: w.expense.id });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(PERIOD_CLOSED);
      expect((await tx.gaVehicleServiceLog.findUniqueOrThrow({ where: { id: log.id } })).journalEntryId).toBeNull();
    });
  });
});
