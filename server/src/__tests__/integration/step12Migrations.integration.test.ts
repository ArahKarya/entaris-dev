/**
 * Shared base of step 12 on a real database: the data migrations (accounts and roles, backfill of the
 * delivery notes), the folder/loose pairs, the checks of the new columns, the delivery day and the
 * account locks. Everything runs in rolled-back transactions of fixture years 2673 and 2674.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliveryDays } from '../../services/deliveryDays';
import { lockPostingAccounts } from '../../services/ledger/postingLocks';
import { seedStock } from '../helpers/inventoryFixture';
import { openBooks } from '../helpers/mcpHarness';
import { createPaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { insertRow } from '../helpers/repairFixture';
import type { Tx } from '../helpers/routeHarness';
import { createSalesFlowWorld, glBalance, legacyDirectSaleWithNote, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { partlyBilledNote, v425Invoice, v425Note } from '../helpers/v425SalesFixture';

interface SeedAccount { role: string; accountNumber: string; name: string; parentNumber: string; rootType: string; mayCreate: boolean }
// prisma/ is outside the server's rootDir, so the seed is loaded at runtime.
const SEED_PATH = join(__dirname, '../../../prisma/seedStep12Accounts.ts');
const seed = import(/* @vite-ignore */ SEED_PATH) as Promise<{ STEP12_ACCOUNTS: SeedAccount[]; seedStep12Accounts: (db: Tx) => Promise<string[]> }>;
const seedStep12Accounts = async (tx: Tx): Promise<string[]> => (await seed).seedStep12Accounts(tx);

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2673;
const DAY = `${Y}-03-10`;

let pool: Pool;
let prisma: PrismaClient;
beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

class RollbackSentinel extends Error {}

const rolledBack = (fn: (tx: Tx) => Promise<void>) => async () => {
  await expect(prisma.$transaction(async (tx) => {
    await fn(tx);
    throw new RollbackSentinel();
  }, { timeout: 60_000 })).rejects.toBeInstanceOf(RollbackSentinel);
};

const MIGRATIONS = join(__dirname, '../../../prisma/migrations');
const sqlOf = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8');
const blockOf = (sql: string, tag: string) => sql.match(new RegExp(`DO \\$${tag}\\$[\\s\\S]*?\\$${tag}\\$;`))?.[0] ?? `no block ${tag}`;

describe('folder and loose pairs', () => {
  it.each([
    ['20261231020000_delivery_cost_billing', 'delivery_cost_billing'],
    ['20261231040000_document_vat', 'document_vat'],
  ])('%s holds the same block twice', (name, tag) => {
    const block = blockOf(sqlOf(`${name}/migration.sql`), tag);
    expect(block).toContain('information_schema');
    expect(blockOf(sqlOf(`${name}_loose.sql`), tag)).toBe(block);
  });

  it('the folder that adds the journal source before the purchase backfill holds the loose file unchanged', () => {
    const early = '20261129000000_journal_entry_source';
    expect(sqlOf(`${early}/migration.sql`)).toContain(sqlOf('2026102700000_journal_entry_source.sql'));
    expect(early < '20261130100000_purchase_line_accounts').toBe(true);
  });
});

d('accounts and roles', () => {
  let wantedAccounts: SeedAccount[];
  let roles: string[];
  let wanted: Record<string, string>;
  beforeAll(async () => {
    wantedAccounts = (await seed).STEP12_ACCOUNTS;
    roles = wantedAccounts.map((a) => a.role);
    wanted = Object.fromEntries(wantedAccounts.map((a) => [a.role, `${a.accountNumber} ${a.name} ${a.rootType} false ${a.parentNumber}`]));
  });
  const migrate = (tx: Tx) => tx.$executeRawUnsafe(blockOf(sqlOf('20261231100000_s12_accounts_roles/migration.sql'), 's12_accounts'));
  /** The chart as v4.2.5 has it: no mapping, and only the accounts the old seed makes. */
  async function oldChart(tx: Tx): Promise<void> {
    await tx.systemAccountMapping.deleteMany({ where: { role: { in: roles } } });
    for (const { accountNumber } of wantedAccounts.filter((a) => a.mayCreate)) {
      await tx.account.updateMany({ where: { accountNumber }, data: { accountNumber: `IT-LAMA-${accountNumber}`, name: `Lama ${accountNumber}` } });
    }
  }
  const mapped = async (tx: Tx) => Object.fromEntries((await tx.systemAccountMapping.findMany({ where: { role: { in: roles } }, include: { account: { include: { parent: true } } } }))
    .map(({ role, account: a }) => [role, `${a.accountNumber} ${a.name} ${a.rootType} ${a.isGroup} ${a.parent?.accountNumber}`]));

  it('the migration makes and maps all of them, twice is once', rolledBack(async (tx) => {
    await oldChart(tx);
    await migrate(tx);
    expect(await mapped(tx)).toEqual(wanted);
    const accounts = await tx.account.count();
    await migrate(tx);
    expect([await tx.account.count(), await seedStep12Accounts(tx)]).toEqual([accounts, []]);
  }));

  it('the seed makes the same', rolledBack(async (tx) => {
    await oldChart(tx);
    await seedStep12Accounts(tx);
    expect(await mapped(tx)).toEqual(wanted);
  }));

  it.each([['the migration', migrate], ['the seed', seedStep12Accounts]] as const)('%s never takes over the number of another account', (_who, run) => rolledBack(async (tx) => {
    await oldChart(tx);
    const parent = await tx.account.findFirstOrThrow({ where: { accountNumber: '1.2' } });
    const other = await tx.account.create({ data: { accountNumber: '1.2.6', name: 'Piutang Lain Uji', accountType: 'ASSET', rootType: 'ASSET', parentId: parent.id } });
    await run(tx);
    expect(await tx.account.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ name: 'Piutang Lain Uji', accountNumber: '1.2.6' });
    expect((await mapped(tx)).UNBILLED_RECEIVABLE).toMatch(/^1\.2\.\d+ Piutang Belum Ditagih ASSET false 1\.2$/);
    expect((await mapped(tx)).UNBILLED_RECEIVABLE).not.toMatch(/^1\.2\.6 /);
  })());

  it('a role the accountant mapped stays', rolledBack(async (tx) => {
    await oldChart(tx);
    const own = await tx.account.create({ data: { accountNumber: 'IT-S12-SAMPEL', name: 'Promosi uji', accountType: 'EXPENSE', rootType: 'EXPENSE' } });
    await tx.systemAccountMapping.create({ data: { role: 'SAMPLE_EXPENSE', accountId: own.id } });
    await migrate(tx);
    expect((await mapped(tx)).SAMPLE_EXPENSE).toMatch(/^IT-S12-SAMPEL /);
  }));
});

d('delivery notes', () => {
  /** 100 kg at Rp 5.000 in the first warehouse. */
  async function world(tx: Tx): Promise<{ w: SalesFlowWorld; book: { fyId: string; userId: string }; accounts: Parameters<typeof v425Invoice>[2]['accounts'] }> {
    const w = await createSalesFlowWorld(tx, Y, { nextYear: true });
    await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 100, avg: 5000, date: `${Y}-01-05`, fiscalYearId: w.fyId, userId: w.userId });
    const role = async (r: string) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role: r } })).accountId;
    return {
      w, book: { fyId: w.fyId, userId: w.userId },
      accounts: { receivable: await role('AR'), revenue: await role('SALES'), cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id },
    };
  }
  const oneLine = (w: SalesFlowWorld, qty: number) => ({ partyId: w.customer.id, day: DAY, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty, unitCost: 5000 }] });
  const state = async (tx: Tx, id: string) => {
    const n = await tx.deliveryOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { quantity: 'desc' } } } });
    return `${n.costPostedBy} ${n.billingStatus} ${n.items.map((l) => `${Number(l.qtyInvoiced)}/${Number(l.quantity)}`).join(' ')}`;
  };

  it('the backfill derives who posted the cost and what is billed, and moves no value', rolledBack(async (tx) => {
    const { w, book, accounts } = await world(tx);
    const waiting = await v425Note(tx, book, oneLine(w, 7));
    const billed = await v425Note(tx, book, oneLine(w, 8));
    await v425Invoice(tx, book, { partyId: w.customer.id, day: `${Y}-04-02`, deliveryOrderId: billed.id, rate: 8000, accounts });
    const partial = await partlyBilledNote(tx, book, { partyId: w.customer.id, day: DAY, itemId: w.item.id, warehouseId: w.warehouseA.id, billedQty: 10, unbilledQty: 4, unitCost: 5000, rate: 8000, accounts });
    const cancelled = await v425Note(tx, book, oneLine(w, 3));
    const { id: cancelledInvoice } = await v425Invoice(tx, book, { partyId: w.customer.id, day: DAY, deliveryOrderId: cancelled.id, rate: 8000, accounts });
    await tx.salesInvoice.update({ where: { id: cancelledInvoice }, data: { status: 'Cancelled' } });
    await tx.deliveryOrder.update({ where: { id: cancelled.id }, data: { invoiceId: null, status: 'Cancelled' } });
    const fromInvoice = await legacyDirectSaleWithNote(tx, w, { day: DAY, qty: 5, rate: 8000 });
    // v4.2.5 cancelled the Invoice of such a note, put its goods back in stock and left the note Submitted, without its Invoice.
    const released = async (qty: number, movementLost: boolean) => {
      const { deliveryOrderId, invoiceId, movementId } = await legacyDirectSaleWithNote(tx, w, { day: DAY, qty, rate: 8000 });
      await tx.stockMovement.update({ where: { id: movementId }, data: { isCancelled: true } });
      await tx.salesInvoice.update({ where: { id: invoiceId }, data: { status: 'Cancelled' } });
      await tx.deliveryOrder.update({ where: { id: deliveryOrderId }, data: { invoiceId: null, invoicedAt: null } });
      if (movementLost) await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId }, data: { stockMovementId: null } });
      return deliveryOrderId;
    };
    const back = await released(6, false);
    const backUnlinked = await released(9, true);
    const service = await insertRow(tx, 'delivery_orders', {
      status: 'Submitted', updated_at: 'now', do_number: 'SJ-JASA-BACKFILL', date: DAY, party_id: w.customer.id, fiscal_year_id: w.fyId, created_by: w.userId,
    });
    await insertRow(tx, 'delivery_order_items', { delivery_order_id: service, item_name: 'Jasa uji', quantity: 1, unit: 'kali' });
    const ids = [waiting.id, billed.id, partial.deliveryOrderId, cancelled.id, fromInvoice.deliveryOrderId, back, backUnlinked, service];
    await tx.deliveryOrder.updateMany({ where: { id: { in: ids } }, data: { costPostedBy: null, billingStatus: 'Unbilled' } });
    await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: { in: ids } }, data: { qtyInvoiced: 0 } });
    const ledger = await tx.accountingLedgerEntry.count();
    const inventory = await glBalance(tx, w.accounts.inventory.id);

    for (const statement of sqlOf('20261231110000_delivery_cost_backfill/migration.sql').split(/;\s*\n/).filter((s) => s.trim())) await tx.$executeRawUnsafe(statement);

    expect(await Promise.all(ids.map((id) => state(tx, id)))).toEqual([
      'null Unbilled 0/7', 'INVOICE Billed 8/8', 'INVOICE Partial 10/10 0/4', 'null Unbilled 0/3', 'INVOICE Billed 5/5',
      'ZERO NotBillable 0/6', 'ZERO NotBillable 0/9', 'null Unbilled 0/1',
    ]);
    expect([await tx.accountingLedgerEntry.count(), (await glBalance(tx, w.accounts.inventory.id)).toFixed(2)]).toEqual([ledger, inventory.toFixed(2)]);
  }));

  it('the cost of the old Invoice stands in JV-COGS on its own date', rolledBack(async (tx) => {
    const { w, book, accounts } = await world(tx);
    const note = await v425Note(tx, book, oneLine(w, 8));
    const { number, cost } = await v425Invoice(tx, book, { partyId: w.customer.id, day: `${Y}-04-02`, deliveryOrderId: note.id, rate: 8000, accounts });
    expect(cost.toFixed(2)).toBe('40000.00');
    expect(await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-COGS-${number}` } })).toMatchObject({ date: new Date(`${Y}-04-02`), fiscalYearId: w.fyId });
    expect((await glBalance(tx, w.accounts.cogs.id)).toFixed(2)).toBe('40000.00');
  }));

  it('the delivery day is the day of the movement, not the date of the note', rolledBack(async (tx) => {
    const { w, book } = await world(tx);
    const split = await v425Note(tx, book, oneLine(w, 2));
    await tx.deliveryOrder.update({ where: { id: split.id }, data: { date: new Date(`${Y + 1}-02-01`) } });
    const service = await insertRow(tx, 'delivery_orders', {
      status: 'Submitted', updated_at: 'now', do_number: `SJ-JASA-${split.number}`, date: `${Y}-05-01`, party_id: w.customer.id, fiscal_year_id: w.fyId, created_by: w.userId,
    });
    const fromInvoice = await legacyDirectSaleWithNote(tx, w, { day: `${Y}-06-02`, qty: 1, rate: 1 });
    expect(Object.fromEntries(await deliveryDays(tx, [split.id, service, fromInvoice.deliveryOrderId]))).toEqual({
      [split.id]: DAY, [service]: `${Y}-05-01`, [fromInvoice.deliveryOrderId]: `${Y}-06-02`,
    });
  }));

  it.each<[string, (tx: Tx, noteId: string, lineId: string, w: SalesFlowWorld) => Promise<unknown>]>([
    ['delivery_order_items_billing_check', (tx, _n, id) => tx.deliveryOrderItem.update({ where: { id }, data: { qtyInvoiced: 1.5, qtyClosed: 1 } })],
    ['delivery_orders_note_type_check', (tx, id) => tx.deliveryOrder.update({ where: { id }, data: { noteType: 'LAIN' } })],
    ['delivery_orders_cogs_journal_check', (tx, id) => tx.deliveryOrder.update({ where: { id }, data: { costPostedBy: 'NOTE' } })],
    ['fiscal_years_reopen_window_check', (tx, _n, _l, w) => tx.fiscalYear.update({ where: { id: w.fyId }, data: { reopenedFrom: new Date(DAY) } })],
  ])('%s refuses', (name, spoil) => rolledBack(async (tx) => {
    const { w, book } = await world(tx);
    const note = await v425Note(tx, book, oneLine(w, 2));
    await expect(spoil(tx, note.id, note.lines[0].id, w)).rejects.toThrow(name);
    throw new RollbackSentinel();
  })());
});

d('fixtures and locks', () => {
  it('the worlds open the next year on request and reuse one that is there', rolledBack(async (tx) => {
    const books = await openBooks(tx, Y);
    expect(await openBooks(tx, Y)).toMatchObject({ fyId: books.fyId, nextFyId: books.nextFyId });
    await tx.fiscalYear.delete({ where: { id: books.fyId } });
    expect((await createPaymentFlowWorld(tx, Y, { nextYear: true })).nextFyId).toBe(books.nextFyId);
  }));

  it('the account locks are held by the transaction, and one without a series day takes no series', rolledBack(async (tx) => {
    // Seeded accounts: a second connection sees them.
    const mapped = await tx.systemAccountMapping.findMany({ where: { role: { in: ['AR', 'SALES', 'TAX_OUTPUT'] } }, select: { accountId: true } });
    const locked = [...new Set(mapped.map((m) => m.accountId))];
    expect(locked).toHaveLength(3);
    const free = await tx.account.findFirstOrThrow({ where: { id: { notIn: locked } } });
    const lockElsewhere = (id: string) => pool.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT', [id]).then(() => 'free', (e: { code?: string }) => e.code);
    expect(await Promise.all(locked.map(lockElsewhere))).toEqual(['free', 'free', 'free']);
    await lockPostingAccounts(tx, { accountIds: [...locked, locked[0]] });
    expect(await Promise.all([...locked, free.id].map(lockElsewhere))).toEqual(['55P03', '55P03', '55P03', 'free']);
    const advisory = async () => (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`)[0].n;
    expect(await advisory()).toBe(0);
    await lockPostingAccounts(tx, { seriesDay: DAY, accountIds: locked });
    expect(await advisory()).toBeGreaterThan(0);
  }));
});
