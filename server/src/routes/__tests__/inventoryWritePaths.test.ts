/**
 * Write paths that used to leave UI cells empty: manual stock movement GL
 * lines without description, and the stock opname warehouse and version check (E3-R11).
 * Also the closed fiscal year guard on movement edit/cancel and opname cancel.
 * Manual movement journals go through postJournal (mocked here; the integration test
 * manualMovementCost.integration.test.ts posts them for real).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { makeAutoTx } from '../../__tests__/helpers/autoTx';

let current = makeAutoTx();
vi.mock('../../lib/prisma', () => ({
  prisma: { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(current.tx)) },
}));
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
// Pass-through gate tagged with its capability, so tests can read which cap a route requires.
vi.mock('../../middleware/auth', () => ({
  requireCap: (cap: string) => Object.assign((_req: unknown, _res: unknown, next: () => void) => next(), { cap }),
}));
vi.mock('../../services/approvalGate', async (importActual) => ({
  ...(await importActual<typeof import('../../services/approvalGate')>()), needsApproval: vi.fn(async () => false),
}));
vi.mock('../../utils/documentNumber', () => ({ generateDocumentNumber: vi.fn(async (_tx, prefix: string) => `${prefix}-202610-0001`) }));
vi.mock('../../utils/accountBalance', () => {
  const updateAccountBalance = vi.fn(async () => undefined);
  return {
    updateAccountBalance,
    recalculateAccountBalances: vi.fn(async () => undefined),
    // The journal void applies its balances per account through applyAccountImpacts: one update each.
    applyAccountImpacts: vi.fn(async (_tx: unknown, lines: { accountId: string }[]) => {
      const accounts = new Set(lines.map((l) => l.accountId)).size;
      for (let i = 0; i < accounts; i++) await updateAccountBalance();
    }),
  };
});
// The real cancelJournalsInTx (void in place, period guard per journal); the opname lookup is stubbed.
vi.mock('../../services/ledger/cancelJournals', async (importActual) => ({
  ...(await importActual<typeof import('../../services/ledger/cancelJournals')>()),
  findDocumentJournals: vi.fn(async () => []),
}));
const ROLE_ACCOUNTS: Record<string, string> = { INVENTORY: 'acc-inv', OPENING_EQUITY: 'acc-3.1', INVENTORY_VARIANCE: 'acc-var' };
vi.mock('../../services/systemAccounts', () => ({
  systemAccounts: { getAccount: vi.fn(async (role: string) => ({ id: ROLE_ACCOUNTS[role] })) },
  mappedAccount: vi.fn(async (_tx: unknown, role: string) => ({ id: ROLE_ACCOUNTS[role], accountNumber: role, name: role })),
}));
vi.mock('../../services/inventory/varianceAccount', () => ({
  assertVarianceAccountUsable: vi.fn(async () => ({ id: 'acc-var', accountNumber: '6.38', name: 'Selisih Persediaan' })),
}));
vi.mock('../../services/ledger/postJournal', () => ({
  postJournal: vi.fn(async (_tx: unknown, input: { date: Date }) => ({
    journal: { id: 'je-1', ...input },
    fiscalYear: input.date >= new Date('2026-12-31T17:00:00Z') ? { id: 'fy-2027' } : { id: 'fy-2026' },
  })),
}));
vi.mock('../../services/ledger/accountGuard', async (importActual) => ({
  ...(await importActual<typeof import('../../services/ledger/accountGuard')>()),
  assertPostableAccounts: vi.fn(async () => new Map()),
}));
vi.mock('../../services/cogsBackfillService', () => ({ settleCogsBackfillForItem: vi.fn(async () => undefined) }));
vi.mock('../../services/cogsBackfillReverse', () => ({ reverseCogsSettlementsByTrigger: vi.fn(async () => undefined) }));

import movementsRouter from '../inventory/movements';
import stockOpnameRouter from '../stockOpname';
import { settleCogsBackfillForItem } from '../../services/cogsBackfillService';
import { postJournal } from '../../services/ledger/postJournal';
import { STOCK_OFFSET_RULE } from '../../services/ledger/accountGuard';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { updateAccountBalance } from '../../utils/accountBalance';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { userId: 'u1', role: 'Admin' };
    next();
  });
  app.use('/movements', movementsRouter);
  app.use('/stock-opname', stockOpnameRouter);
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

const send = (method: string, path: string, body: unknown) =>
  fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const ITEM_ID = '0b8a3f0e-0000-4000-8000-0000000000a1';
const ITEM = { id: ITEM_ID, name: 'Beras', unit: 'Kg', isActive: true, accountId: null, currentStock: '50', averageCost: '9000', stockValue: '450000' };
const WH = '0b8a3f0e-0000-4000-8000-000000000001';

const FY_2026 = { id: 'fy-2026', name: '2026', isClosed: false };
const FY_2027 = { id: 'fy-2027', name: '2027', isClosed: false };

/** Fiscal years by id and by date (2026 / 2027), plus their FOR SHARE row read; `closed` ids read as closed. */
const fiscalYearHandlers = (closed: string[] = []) => ({
  'fiscalYear.findFirst': ({ where }: any) => (where.endDate.gte >= new Date('2026-12-31T17:00:00Z') ? FY_2027 : FY_2026),
  'fiscalYear.findUnique': ({ where }: any) => [FY_2026, FY_2027].find((fy) => fy.id === where.id) ?? null,
  $queryRaw: (_sql: unknown, id: string) => [{ is_closed: closed.includes(id) }],
});

/**
 * Rows lockInventoryRows reads after its FOR UPDATE (the raw lock queries themselves hit $queryRaw):
 * the item, every warehouse asked for, and its stock rows at `stock`.
 */
const lockHandlers = (stock = '50') => ({
  'inventoryItem.findMany': () => [ITEM],
  'warehouse.findMany': ({ where }: any) => (where.id.in as string[]).map((id) => ({ id })),
  'inventoryStock.findMany': ({ where }: any) =>
    (where.OR as { itemId: string; warehouseId: string }[]).map((p) => ({ id: `st-${p.warehouseId}`, ...p, currentStock: stock })),
});

const journalHandlers = {
  ...fiscalYearHandlers(),
  ...lockHandlers(),
  'inventoryItem.findUnique': () => ITEM,
  'inventoryItem.findUniqueOrThrow': () => ITEM,
  'warehouse.findUnique': () => ({ isActive: true }),
  // The value ledger claims a reversed row and links an outbound row's journal with updateMany.
  'stockMovement.updateMany': () => ({ count: 1 }),
  // reverseMovement and the route's read-back see the test's movement.
  'stockMovement.findUniqueOrThrow': (args: unknown) => current.fn('stockMovement.findUnique')(args),
};

/** The input of the n-th postJournal call. */
const posted = (n = 0) => vi.mocked(postJournal).mock.calls[n]![1];

const OLD_MOVEMENT = {
  id: 'sm-1', itemId: ITEM_ID, warehouseId: WH, movementType: 'In', quantity: '10', isCancelled: false, date: new Date('2026-12-20'),
  unitCost: '9000', totalValue: '90000', valueDelta: '90000', createdAt: new Date('2026-12-20'), sourceMovementId: null,
  adjustsMovementId: null, referenceType: null, journalEntryId: null, fiscalYearId: 'fy-2026', movementNumber: 'SM-1', item: ITEM,
};

describe('manual stock movement GL descriptions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('POST posts the narration on both journal lines through postJournal (SYSTEM_DOC, offset rule)', async () => {
    current = makeAutoTx(journalHandlers);
    const res = await send('POST', '/movements', {
      itemId: ITEM_ID, warehouseId: WH, movementType: 'In', quantity: 10, unitCost: 1000, date: '2026-10-10', notes: 'stok awal',
      offsetAccountId: 'acc-offset',
    });
    expect(res.status).toBe(201);
    const narration = 'Stok Masuk: Beras 10 Kg - stok awal';
    const input = posted();
    expect(input).toMatchObject({ narration, sourceType: 'SYSTEM_DOC', partyRule: 'off', expectFiscalYearId: 'fy-2026' });
    expect(input.lines).toEqual([
      { accountId: 'acc-inv', debit: '10000', credit: 0, description: narration },
      { accountId: 'acc-offset', debit: 0, credit: '10000', description: narration },
    ]);
    expect(input.lineRules?.get('acc-offset')).toBe(STOCK_OFFSET_RULE);
    expect(current.fn('stockMovement.create').mock.calls[0]![0].data).toMatchObject({ journalEntryId: 'je-1', offsetAccountId: 'acc-offset' });
  });

  it('PUT writes the "(Edit)" narration and values an Out at the average, not the body cost', async () => {
    current = makeAutoTx({
      ...journalHandlers,
      'stockMovement.findUnique': () => OLD_MOVEMENT,
    });
    const res = await send('PUT', '/movements/sm-1', { movementType: 'Out', quantity: 4, unitCost: 1000, date: '2026-10-10' });
    expect(res.status).toBe(200);
    const narration = 'Stok Keluar: Beras 4 Kg (Edit)';
    expect(posted().lines).toEqual([
      { accountId: 'acc-var', debit: '36000', credit: 0, description: narration },
      { accountId: 'acc-inv', debit: 0, credit: '36000', description: narration },
    ]);
    // The old row is cancelled through the ledger and a new row carries the edit.
    expect(current.fn('stockMovement.updateMany').mock.calls[0]![0]).toMatchObject({ where: { id: 'sm-1', isCancelled: false }, data: { isCancelled: true } });
    expect(current.fn('stockMovement.create').mock.calls[0]![0].data).toMatchObject({ unitCost: '9000', totalValue: '36000', offsetAccountId: 'acc-var' });
  });

  it('PUT takes the new JV number before voiding the old journal (number before account rows)', async () => {
    current = makeAutoTx({
      ...journalHandlers,
      'stockMovement.findUnique': () => ({ ...OLD_MOVEMENT, journalEntryId: 'je-old' }),
      'journalEntry.findUnique': () => ({
        id: 'je-old', entryNumber: 'JV-OLD', fiscalYearId: 'fy-2026', date: new Date('2026-12-20'), status: 'Submitted', reversedById: null,
        items: [{ accountId: 'acc-inv', debit: '10000', credit: '0' }, { accountId: 'acc-offset', debit: '0', credit: '10000' }],
      }),
      'journalEntry.updateMany': () => ({ count: 1 }),
    });
    const res = await send('PUT', '/movements/sm-1', { movementType: 'Out', quantity: 4, date: '2026-10-10', offsetAccountId: 'acc-offset' });
    expect(res.status, await res.clone().text()).toBe(200);
    const jvCall = vi.mocked(generateDocumentNumber).mock.calls.findIndex((c) => c[1] === 'JV');
    expect(jvCall).toBeGreaterThanOrEqual(0);
    const jvOrder = vi.mocked(generateDocumentNumber).mock.invocationCallOrder[jvCall]!;
    expect(vi.mocked(updateAccountBalance)).toHaveBeenCalledTimes(2);
    for (const order of vi.mocked(updateAccountBalance).mock.invocationCallOrder) expect(jvOrder).toBeLessThan(order);
    expect(posted().entryNumber).toBe('JV-202610-0001');
  });
});

describe('stock opname header warehouse', () => {
  beforeEach(() => vi.clearAllMocks());

  const opnameTx = (systemStock: string) =>
    makeAutoTx({
      ...fiscalYearHandlers(),
      ...lockHandlers(systemStock),
      'inventoryItem.findMany': () => [{ ...ITEM, currentStock: systemStock }],
      'warehouse.findUnique': () => ({ isActive: true }),
      // The lock reads its rows by OR pairs; the as-of walk (stockAsOf.ts) by warehouse and item lists.
      'inventoryStock.findMany': ({ where }: any) => (where.OR
        ? (where.OR as { itemId: string; warehouseId: string }[]).map((p) => ({ id: `st-${p.warehouseId}`, ...p, currentStock: systemStock }))
        : [{ itemId: ITEM_ID, warehouseId: WH, currentStock: systemStock }]),
      'stockOpname.create': ({ data }: any) => ({ id: 'so-1', ...data }),
      // No production history and no earlier count: the normal limit is 0.
      'productionRun.findMany': () => [],
      'stockOpnameItem.findMany': () => [],
    });

  it('stores the warehouse on the header and lines even when nothing differs', async () => {
    current = opnameTx('10');
    const res = await send('POST', '/stock-opname', {
      date: '2026-10-10', warehouseId: WH, items: [{ itemId: ITEM_ID, actualStock: 10, expectedSystemStock: 10 }],
    });
    expect(res.status).toBe(201);
    const data = current.fn('stockOpname.create').mock.calls[0]![0].data;
    expect(data.warehouseId).toBe(WH);
    expect(data.items.create[0]).toMatchObject({ itemId: ITEM_ID, difference: '0', systemStock: '10', warehouseId: WH });
    expect(current.fn('stockMovement.create')).not.toHaveBeenCalled();
    expect(vi.mocked(postJournal)).not.toHaveBeenCalled();
  });

  it('refuses a count without a warehouse, a line with a unit cost, and a line without the shown system stock (400)', async () => {
    current = opnameTx('10');
    const bodies = [
      { date: '2026-10-10', items: [{ itemId: ITEM_ID, actualStock: 12, expectedSystemStock: 10 }] },
      { date: '2026-10-10', warehouseId: WH, items: [{ itemId: ITEM_ID, actualStock: 12, expectedSystemStock: 10, unitCost: 9000 }] },
      { date: '2026-10-10', warehouseId: WH, items: [{ itemId: ITEM_ID, actualStock: 12 }] },
    ];
    for (const body of bodies) expect((await send('POST', '/stock-opname', body)).status).toBe(400);
    expect(current.fn('stockOpname.create')).not.toHaveBeenCalled();
  });

  it('answers 409 OPNAME_STOCK_CHANGED with the line when the stock moved since the form loaded it', async () => {
    current = opnameTx('8');
    const res = await send('POST', '/stock-opname', {
      date: '2026-10-10', warehouseId: WH, items: [{ itemId: ITEM_ID, actualStock: 12, expectedSystemStock: 10 }],
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'OPNAME_STOCK_CHANGED', items: [{ itemId: ITEM_ID, itemName: 'Beras', expectedSystemStock: '10', systemStock: '8' }],
    });
    expect(current.fn('stockOpname.create')).not.toHaveBeenCalled();
  });
});

describe('closed fiscal year on movement edit/cancel and opname cancel', () => {
  beforeEach(() => vi.clearAllMocks());

  const movementTx = (closed: string[], movement: object = OLD_MOVEMENT) =>
    makeAutoTx({ ...journalHandlers, ...fiscalYearHandlers(closed), 'stockMovement.findUnique': () => movement });

  it('PUT requires doc.cancel, like cancel', () => {
    type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: { cap?: string } }> } };
    const capOf = (path: string) =>
      (movementsRouter.stack as Layer[]).find((l) => l.route?.path === path && l.route.methods.put)?.route?.stack[0]?.handle.cap;
    expect(capOf('/:id')).toBe('doc.cancel');
    expect(capOf('/:id/cancel')).toBe('doc.cancel');
  });

  it('PUT moving a movement into the next year books the movement and journal in that year; no legacy auto-settle', async () => {
    current = movementTx([]);
    const res = await send('PUT', '/movements/sm-1', {
      movementType: 'In', quantity: 10, unitCost: 1000, date: '2027-01-05', offsetAccountId: 'acc-offset',
    });
    expect(res.status).toBe(200);
    expect(current.fn('stockMovement.create').mock.calls[0]![0].data).toMatchObject({ fiscalYearId: 'fy-2027', date: new Date('2027-01-05') });
    expect(posted()).toMatchObject({ date: new Date('2027-01-05'), expectFiscalYearId: 'fy-2027' });
    // Owner decision #6 (PR-6.6): a manual inbound no longer runs the legacy COGS auto-settle.
    expect(settleCogsBackfillForItem).not.toHaveBeenCalled();
  });

  it('PUT out of a closed year is rejected with PERIOD_CLOSED before any stock is reversed', async () => {
    current = movementTx(['fy-2026']);
    const res = await send('PUT', '/movements/sm-1', { movementType: 'In', quantity: 10, unitCost: 1000, date: '2027-01-05' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PERIOD_CLOSED');
    expect(current.fn('inventoryItem.update')).not.toHaveBeenCalled();
  });

  it('PUT into a closed year is rejected even when no journal would be posted (unit cost 0)', async () => {
    current = movementTx(['fy-2026'], { ...OLD_MOVEMENT, date: new Date('2027-01-10'), fiscalYearId: 'fy-2027' });
    const res = await send('PUT', '/movements/sm-1', { movementType: 'In', quantity: 10, unitCost: 0, date: '2026-12-20' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PERIOD_CLOSED');
    expect(current.fn('inventoryItem.update')).not.toHaveBeenCalled();
  });

  it('PUT is rejected when the old journal sits in a closed year', async () => {
    current = makeAutoTx({
      ...journalHandlers,
      ...fiscalYearHandlers(['fy-old']),
      'fiscalYear.findUnique': ({ where }: any) => [FY_2026, FY_2027, { id: 'fy-old', name: '2025', isClosed: true }].find((fy) => fy.id === where.id) ?? null,
      'stockMovement.findUnique': () => ({ ...OLD_MOVEMENT, journalEntryId: 'je-old' }),
      'journalEntry.findUnique': () => ({ id: 'je-old', entryNumber: 'JV-OLD', fiscalYearId: 'fy-old', date: new Date('2025-12-20'), status: 'Submitted', reversedById: null, items: [] }),
    });
    const res = await send('PUT', '/movements/sm-1', {
      movementType: 'In', quantity: 10, unitCost: 1000, date: '2026-12-20', offsetAccountId: 'acc-offset',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PERIOD_CLOSED');
    expect(current.fn('journalEntry.update')).not.toHaveBeenCalled();
    expect(current.fn('journalEntry.updateMany')).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('cancel in a closed year is rejected with PERIOD_CLOSED', async () => {
    current = movementTx(['fy-2026']);
    const res = await send('PUT', '/movements/sm-1/cancel', {});
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PERIOD_CLOSED');
    expect(current.fn('inventoryItem.update')).not.toHaveBeenCalled();
    expect(current.fn('stockMovement.update')).not.toHaveBeenCalled();
    expect(current.fn('stockMovement.updateMany')).not.toHaveBeenCalled();
  });

  it('opname cancel in a closed year is rejected with PERIOD_CLOSED', async () => {
    current = makeAutoTx({
      ...fiscalYearHandlers(['fy-2026']),
      'stockOpname.findUnique': () => ({ id: 'so-1', opnameNumber: 'SO-1', status: 'Submitted', date: new Date('2026-12-20'), fiscalYearId: 'fy-2026', items: [] }),
      'stockOpname.updateMany': () => ({ count: 1 }),
    });
    const res = await send('PUT', '/stock-opname/so-1/cancel', {});
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PERIOD_CLOSED');
    // The cancel claim ran first; the rejection rolls it back with the transaction.
    expect(current.fn('stockOpname.updateMany')).toHaveBeenCalledTimes(1);
    expect(current.fn('inventoryItem.update')).not.toHaveBeenCalled();
  });
});

describe('document movement lock and references (E3-R2)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('POST ignores referenceType/referenceId from the body and keeps the referenceNumber', async () => {
    current = makeAutoTx(journalHandlers);
    const res = await send('POST', '/movements', {
      itemId: ITEM_ID, warehouseId: WH, movementType: 'In', quantity: 10, unitCost: 500, date: '2026-10-10',
      offsetAccountId: 'acc-offset', referenceType: 'SalesReturn', referenceId: 'sr-fake', referenceNumber: 'NOTA-7',
    });
    expect(res.status).toBe(201);
    expect(current.fn('stockMovement.create').mock.calls[0]![0].data).toMatchObject({
      referenceType: null, referenceId: null, referenceNumber: 'NOTA-7',
    });
  });

  it('POST rejects a source batch of another item before writing stock', async () => {
    current = makeAutoTx({
      ...journalHandlers,
      'inventoryStock.findUnique': () => ({ currentStock: '50' }),
      'stockMovement.findUnique': () => ({ id: 'b-1', itemId: 'other-item', isCancelled: false, movementType: 'In', unitCost: '1' }),
    });
    const res = await send('POST', '/movements', {
      itemId: ITEM_ID, warehouseId: WH, movementType: 'Out', quantity: 5, date: '2026-10-10',
      sourceMovementId: '0b8a3f0e-0000-4000-8000-0000000000b1',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('MOVEMENT_SOURCE_BATCH_INVALID');
    expect(current.fn('inventoryStock.update')).not.toHaveBeenCalled();
    expect(current.fn('stockMovement.create')).not.toHaveBeenCalled();
  });

  it('PUT never writes referenceType and clears the batch when the row becomes inbound', async () => {
    current = makeAutoTx({ ...journalHandlers, 'stockMovement.findUnique': () => ({ ...OLD_MOVEMENT, movementType: 'Out' }) });
    const res = await send('PUT', '/movements/sm-1', {
      movementType: 'In', quantity: 4, unitCost: 500, date: '2026-10-10', offsetAccountId: 'acc-offset', referenceType: 'GoodsReceipt',
    });
    expect(res.status).toBe(200);
    const data = current.fn('stockMovement.create').mock.calls[0]![0].data;
    expect(data.referenceType).toBeNull();
    expect(data.sourceMovementId).toBeNull();
  });

  it.each(['TransferOut', 'TransferIn'])('cancel and edit of a %s row are refused before any stock moves', async (movementType) => {
    current = makeAutoTx({
      ...journalHandlers,
      'stockMovement.findUnique': () => ({ ...OLD_MOVEMENT, movementType, referenceType: 'StockTransfer', referenceId: 'st-1' }),
    });
    const cancel = await send('PUT', '/movements/sm-1/cancel', {});
    expect(cancel.status).toBe(400);
    expect((await cancel.json()).code).toBe('MOVEMENT_DOCUMENT_LOCKED');
    const edit = await send('PUT', '/movements/sm-1', { movementType: 'In', quantity: 1, date: '2026-10-10' });
    expect(edit.status).toBe(400);
    expect((await edit.json()).code).toBe('MOVEMENT_DOCUMENT_LOCKED');
    expect(current.fn('inventoryItem.update')).not.toHaveBeenCalled();
    expect(current.fn('stockMovement.update')).not.toHaveBeenCalled();
    expect(current.fn('stockMovement.updateMany')).not.toHaveBeenCalled();
  });

  it('opname cancel reverses only the count\'s active rows, through the value ledger', async () => {
    const live = {
      id: 'm-live', movementNumber: 'SM-1', itemId: ITEM_ID, warehouseId: WH, isCancelled: false, movementType: 'AdjustmentIn',
      quantity: '2', valueDelta: '18000', referenceType: 'StockOpname', referenceId: 'so-1', createdAt: new Date('2026-10-10'),
      adjustsMovementId: null, adjustsMovement: null,
    };
    const dead = { ...live, id: 'm-dead', isCancelled: true, movementType: 'AdjustmentOut', quantity: '3', valueDelta: '-27000' };
    current = makeAutoTx({
      ...fiscalYearHandlers(),
      ...lockHandlers(),
      'stockOpname.updateMany': () => ({ count: 1 }),
      'stockMovement.findMany': ({ where }: any) =>
        [live, dead].filter((m) => (where.referenceType?.in ?? [where.referenceType]).includes(m.referenceType) && m.referenceId === where.referenceId && m.isCancelled === where.isCancelled),
      'stockMovement.findUnique': ({ where }: any) => [live, dead].find((m) => m.id === where.id) ?? null,
      'stockMovement.findUniqueOrThrow': ({ where }: any) => [live, dead].find((m) => m.id === where.id),
      'stockMovement.updateMany': () => ({ count: 1 }),
      'stockOpname.findUnique': () => ({
        id: 'so-1', opnameNumber: 'SO-1', status: 'Submitted', date: new Date('2026-10-10'), fiscalYearId: 'fy-2026',
      }),
    });
    const res = await send('PUT', '/stock-opname/so-1/cancel', {});
    expect(res.status).toBe(200);
    expect(current.fn('stockMovement.updateMany').mock.calls.map((c) => c[0].where.id)).toEqual(['m-live']);
    expect(current.fn('inventoryStock.update').mock.calls.map((c) => c[0].data.currentStock.increment)).toEqual(['-2']);
    expect(current.fn('inventoryItem.update').mock.calls.map((c) => [c[0].data.currentStock, c[0].data.stockValue])).toEqual([['48', '432000']]);
  });
});

describe('manual movement cost and offset (E3-R4)', () => {
  beforeEach(() => vi.clearAllMocks());

  const post = (body: object) => send('POST', '/movements', { itemId: ITEM_ID, warehouseId: WH, date: '2026-10-10', ...body });

  it('an Out ignores the body cost, is valued at the locked average and defaults to Inventory Variance', async () => {
    current = makeAutoTx(journalHandlers);
    const res = await post({ movementType: 'Out', quantity: 5, unitCost: 1 });
    expect(res.status).toBe(201);
    expect(current.fn('stockMovement.create').mock.calls[0]![0].data).toMatchObject({ unitCost: '9000', totalValue: '45000', offsetAccountId: 'acc-var' });
    expect(posted().lines.map((l: any) => [l.accountId, l.debit, l.credit])).toEqual([['acc-var', '45000', 0], ['acc-inv', 0, '45000']]);
  });

  it.each([
    ['without a cost', { unitCost: undefined }],
    ['at cost 0', { unitCost: 0 }],
  ])('an In %s is refused with MANUAL_IN_ZERO_COST before any stock moves', async (_label, extra) => {
    current = makeAutoTx(journalHandlers);
    const res = await post({ movementType: 'AdjustmentIn', quantity: 5, offsetAccountId: 'acc-offset', ...extra });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('MANUAL_IN_ZERO_COST');
    expect(current.fn('inventoryStock.update')).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('an In without an offset is refused with OFFSET_REQUIRED before any stock moves', async () => {
    current = makeAutoTx(journalHandlers);
    const res = await post({ movementType: 'In', quantity: 5, unitCost: 1000 });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('OFFSET_REQUIRED');
    expect(current.fn('inventoryStock.update')).not.toHaveBeenCalled();
  });

  it('an inactive warehouse is refused', async () => {
    current = makeAutoTx({ ...journalHandlers, 'warehouse.findUnique': () => ({ isActive: false }) });
    const res = await post({ movementType: 'In', quantity: 5, unitCost: 1000, offsetAccountId: 'acc-offset' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Gudang tidak aktif.');
  });
});
