/**
 * E5-R13 (PR-7.10a): the data step of migration *_purchase_invoice_revisions records every price
 * revision journal already posted as a purchase_invoice_revisions row. It runs here on journals
 * made in the test, both narration formats, cancelled and reversed journals, with and without a
 * source key, and is run again to show it only adds journals not recorded yet. PR-7.10b runs the
 * same block again in *_purchase_invoice_revisions_backfill (checked identical here) to catch the
 * revisions the old code posted in between. Fixture year 2203, everything in a rollback transaction.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { systemAccounts } from '../../services/systemAccounts';
import { reviseJournalNarration } from '../../services/purchaseInvoiceRevise';
import { sourceKeys } from '../../services/ledger/journalSource';
import { createPurchaseFlowWorld, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

type Tx = Prisma.TransactionClient;

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2203;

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

interface World extends PurchaseFlowWorld { ap: { id: string } }

async function inWorld(fn: (tx: Tx, world: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        const ap = await tx.account.create({
          data: { name: 'IT-710A AP', accountNumber: `IT-710A-AP-${Date.now()}`, accountType: 'LIABILITY', rootType: 'LIABILITY' },
        });
        await fn(tx, { ...base, ap });
      } finally {
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** The data block of migration folder *_<suffix> (PR-7.10a: purchase_invoice_revisions; PR-7.10b: …_backfill). */
function backfillBlock(suffix = '_purchase_invoice_revisions'): string {
  const dir = join(__dirname, '../../../prisma/migrations');
  const folder = readdirSync(dir).find((n) => n.endsWith(suffix));
  if (!folder) throw new Error(`migration folder *${suffix} not found`);
  const sql = readFileSync(join(dir, folder, 'migration.sql'), 'utf8');
  const block = sql.slice(sql.indexOf('DO $$'));
  expect(block.startsWith('DO $$')).toBe(true);
  return block;
}

let seqNo = 0;
const uniq = () => `${Date.now().toString(36)}${(seqNo++).toString(36)}`.toUpperCase();

async function invoice(tx: Tx, w: World, number: string, partyId = w.supplierA.id, status: 'Submitted' | 'Cancelled' = 'Submitted') {
  return tx.purchaseInvoice.create({
    data: {
      invoiceNumber: number, date: new Date(`${YEAR}-03-01`), partyId, status, grandTotal: 1_000_000, outstanding: 1_000_000,
      fiscalYearId: w.fyId, createdBy: w.userId,
    },
  });
}

interface JournalInput {
  narration: string;
  date: string;
  delta: number;
  partyId: string | null;
  sourceKey?: (entryNumber: string) => string;
  status?: 'Submitted' | 'Cancelled' | 'Draft';
  cancelledAt?: Date;
}

/** A revision journal: DR inventory / CR AP for a positive delta, mirrored for a negative one. */
async function journal(tx: Tx, w: World, j: JournalInput) {
  const entryNumber = `JV-IT710A-${uniq()}`;
  const amount = Math.abs(j.delta);
  const up = j.delta > 0;
  return tx.journalEntry.create({
    data: {
      entryNumber, date: new Date(j.date), status: j.status ?? 'Submitted', narration: j.narration,
      fiscalYearId: w.fyId, createdBy: w.userId, sourceType: 'SYSTEM_DOC',
      sourceKey: j.sourceKey ? j.sourceKey(entryNumber) : null, cancelledAt: j.cancelledAt ?? null,
      items: {
        create: [
          { accountId: w.accounts.inventory.id, debit: up ? amount : 0, credit: up ? 0 : amount },
          { accountId: w.ap.id, partyId: j.partyId, debit: up ? 0 : amount, credit: up ? amount : 0 },
        ],
      },
    },
  });
}

const revisionsOf = (tx: Tx, invoiceIds: string[]) => tx.purchaseInvoiceRevision.findMany({
  where: { purchaseInvoiceId: { in: invoiceIds } },
  orderBy: [{ purchaseInvoiceId: 'asc' }, { seq: 'asc' }],
});

d('purchase invoice revisions backfill (E5-R13)', () => {
  it('records both narration formats with seq, status, legacy flag, delta and reason', async () => {
    await inWorld(async (tx, w) => {
      const t = uniq();
      const pi = await invoice(tx, w, `PI-IT710A-${t}-1`);
      const name = w.supplierA.name;
      // Created out of date order: seq follows the journal date, not the insert order.
      const modern = await journal(tx, w, {
        narration: reviseJournalNarration(pi.invoiceNumber, name, 'harga final dari supplier'), date: `${YEAR}-03-20`,
        delta: -250_000, partyId: pi.partyId, sourceKey: (n) => sourceKeys.purchaseRevision(pi.id, n),
      });
      const dash = await journal(tx, w, {
        narration: `Revisi harga ${pi.invoiceNumber} — ${name}: koreksi harga lama`, date: `${YEAR}-03-05`,
        delta: 3000, partyId: pi.partyId, status: 'Cancelled', cancelledAt: new Date(`${YEAR}-03-07T08:00:00Z`),
      });
      const paren = await journal(tx, w, {
        narration: reviseJournalNarration(pi.invoiceNumber, name, 'admin langsung'), date: `${YEAR}-03-10`,
        delta: 1000, partyId: pi.partyId,
      });

      await tx.$executeRawUnsafe(backfillBlock());

      const rows = await revisionsOf(tx, [pi.id]);
      expect(rows.map((r) => [r.seq, r.journalEntryId])).toEqual([[1, dash.id], [2, paren.id], [3, modern.id]]);
      expect(rows.map((r) => r.status)).toEqual(['Cancelled', 'Active', 'Active']);
      expect(rows.map((r) => r.isLegacy)).toEqual([true, true, false]);
      expect(rows.map((r) => Number(r.totalDelta))).toEqual([3000, 1000, -250_000]);
      expect(rows.map((r) => r.reason)).toEqual(['koreksi harga lama', 'admin langsung', 'harga final dari supplier']);
      expect(rows[0]!.cancelledAt).toEqual(new Date(`${YEAR}-03-07T08:00:00Z`));
      expect(rows[1]!.cancelledAt).toBeNull();
      for (const r of rows) {
        expect(r.lines).toEqual([]);
        expect(r.createdBy).toBe(w.userId);
      }
    });
  });

  it('marks a reversed journal Cancelled and keeps a cancelled invoice\'s revisions', async () => {
    await inWorld(async (tx, w) => {
      const pi = await invoice(tx, w, `PI-IT710A-${uniq()}-2`, w.supplierB.id, 'Cancelled');
      const original = await journal(tx, w, {
        narration: reviseJournalNarration(pi.invoiceNumber, w.supplierB.name, 'koreksi harga'), date: `${YEAR}-04-02`,
        delta: 5000, partyId: pi.partyId,
      });
      const mirror = await journal(tx, w, { narration: `Pembalikan ${original.entryNumber}`, date: `${YEAR}-04-03`, delta: -5000, partyId: pi.partyId });
      await tx.journalEntry.update({ where: { id: original.id }, data: { reversedById: mirror.id } });

      await tx.$executeRawUnsafe(backfillBlock());

      const rows = await revisionsOf(tx, [pi.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ seq: 1, journalEntryId: original.id, status: 'Cancelled', isLegacy: true });
      expect(rows[0]!.cancelledAt).not.toBeNull();
    });
  });

  it('matches the invoice number exactly and skips drafts and other narrations', async () => {
    await inWorld(async (tx, w) => {
      const t = uniq();
      const short = await invoice(tx, w, `PI-IT710A-${t}-1`);
      const long = await invoice(tx, w, `PI-IT710A-${t}-10`);
      const name = w.supplierA.name;
      const ofLong = await journal(tx, w, { narration: reviseJournalNarration(long.invoiceNumber, name, 'harga naik'), date: `${YEAR}-05-02`, delta: 700, partyId: long.partyId });
      await journal(tx, w, { narration: reviseJournalNarration(short.invoiceNumber, name, 'draf manual'), date: `${YEAR}-05-03`, delta: 900, partyId: short.partyId, status: 'Draft' });
      await journal(tx, w, { narration: `Revisi harga ${short.invoiceNumber}: tanpa pemisah`, date: `${YEAR}-05-04`, delta: 800, partyId: short.partyId });

      await tx.$executeRawUnsafe(backfillBlock());

      expect(await revisionsOf(tx, [short.id])).toEqual([]);
      const rows = await revisionsOf(tx, [long.id]);
      expect(rows.map((r) => [r.seq, r.journalEntryId, Number(r.totalDelta)])).toEqual([[1, ofLong.id, 700]]);
    });
  });

  it('gives the narration as reason when the Supplier was renamed', async () => {
    await inWorld(async (tx, w) => {
      const pi = await invoice(tx, w, `PI-IT710A-${uniq()}-3`);
      const narration = reviseJournalNarration(pi.invoiceNumber, 'Nama Lama Supplier', 'harga turun');
      await journal(tx, w, { narration, date: `${YEAR}-06-02`, delta: -400, partyId: pi.partyId });

      await tx.$executeRawUnsafe(backfillBlock());

      const [row] = await revisionsOf(tx, [pi.id]);
      expect(row).toMatchObject({ reason: narration, isLegacy: true, status: 'Active' });
      expect(Number(row!.totalDelta)).toBe(-400);
    });
  });

  it('is idempotent and appends a later journal after the highest seq', async () => {
    await inWorld(async (tx, w) => {
      const pi = await invoice(tx, w, `PI-IT710A-${uniq()}-4`);
      const name = w.supplierA.name;
      await journal(tx, w, { narration: `Revisi harga ${pi.invoiceNumber} — ${name}: pertama`, date: `${YEAR}-07-02`, delta: 100, partyId: pi.partyId });
      await journal(tx, w, { narration: reviseJournalNarration(pi.invoiceNumber, name, 'kedua'), date: `${YEAR}-07-03`, delta: 200, partyId: pi.partyId });

      const block = backfillBlock();
      await tx.$executeRawUnsafe(block);
      const first = await revisionsOf(tx, [pi.id]);
      await tx.$executeRawUnsafe(block);
      expect(await revisionsOf(tx, [pi.id])).toEqual(first);

      // A revision the old code posts after the migration (caught when PR-7.10b runs the block again).
      const later = await journal(tx, w, {
        narration: reviseJournalNarration(pi.invoiceNumber, name, 'ketiga'), date: `${YEAR}-07-01`,
        delta: 300, partyId: pi.partyId, sourceKey: (n) => sourceKeys.purchaseRevision(pi.id, n),
      });
      await tx.$executeRawUnsafe(block);
      const rows = await revisionsOf(tx, [pi.id]);
      expect(rows.slice(0, 2)).toEqual(first);
      expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
      expect(rows[2]).toMatchObject({ journalEntryId: later.id, isLegacy: false, reason: 'ketiga' });
    });
  });

  it('PR-7.10b runs the same block again: identical text, it catches a journal posted since and skips a revision already recorded', async () => {
    await inWorld(async (tx, w) => {
      expect(backfillBlock('_purchase_invoice_revisions_backfill')).toBe(backfillBlock());
      const pi = await invoice(tx, w, `PI-IT710A-${uniq()}-6`);
      const name = w.supplierA.name;
      await journal(tx, w, { narration: reviseJournalNarration(pi.invoiceNumber, name, 'sebelum deploy'), date: `${YEAR}-09-02`, delta: 100, partyId: pi.partyId });
      await tx.$executeRawUnsafe(backfillBlock());

      // Old code between the two deploys: a journal without a row. New code (PR-7.10b): its own row.
      const between = await journal(tx, w, {
        narration: reviseJournalNarration(pi.invoiceNumber, name, 'di antara deploy'), date: `${YEAR}-09-03`,
        delta: 200, partyId: pi.partyId, sourceKey: (n) => sourceKeys.purchaseRevision(pi.id, n),
      });
      await tx.$executeRawUnsafe(backfillBlock('_purchase_invoice_revisions_backfill'));
      const modern = await journal(tx, w, {
        narration: reviseJournalNarration(pi.invoiceNumber, name, 'kode baru'), date: `${YEAR}-09-04`,
        delta: 300, partyId: pi.partyId, sourceKey: (n) => sourceKeys.purchaseRevision(pi.id, n),
      });
      await tx.purchaseInvoiceRevision.create({
        data: { purchaseInvoiceId: pi.id, seq: 3, journalEntryId: modern.id, reason: 'kode baru', totalDelta: 300, createdBy: w.userId },
      });
      await tx.$executeRawUnsafe(backfillBlock('_purchase_invoice_revisions_backfill'));

      const rows = await revisionsOf(tx, [pi.id]);
      expect(rows.map((r) => [r.seq, r.reason, r.isLegacy])).toEqual([[1, 'sebelum deploy', true], [2, 'di antara deploy', false], [3, 'kode baru', false]]);
      expect(rows[1]!.journalEntryId).toBe(between.id);
    });
  });

  it('refuses a journal without a line of the invoice\'s Supplier', async () => {
    await inWorld(async (tx, w) => {
      const pi = await invoice(tx, w, `PI-IT710A-${uniq()}-5`);
      const je = await journal(tx, w, { narration: reviseJournalNarration(pi.invoiceNumber, w.supplierA.name, 'tanpa pihak'), date: `${YEAR}-08-02`, delta: 100, partyId: null });

      await tx.$executeRawUnsafe('SAVEPOINT pir_refuse');
      await expect(tx.$executeRawUnsafe(backfillBlock())).rejects.toThrow(new RegExp(`${je.entryNumber}.*no line for the invoice's Supplier`));
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pir_refuse');
      expect(await revisionsOf(tx, [pi.id])).toEqual([]);
    });
  });
});
