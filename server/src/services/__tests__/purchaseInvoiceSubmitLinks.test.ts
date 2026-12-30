import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../utils/fiscalYear', () => ({ getOpenFiscalYear: vi.fn(async () => ({ id: 'fy-1' })) }));
vi.mock('../../utils/documentNumber', () => ({ generateDocumentNumber: vi.fn(async () => 'PI-202610-0001') }));
// The received items are locked before the invoice number (value ledger, PR-6.4c3).
vi.mock('../inventory/stockLocks', () => ({ lockInventoryRows: vi.fn(async () => ({ items: new Map(), stocks: new Map() })) }));
// Line accounts (E5-R10) pass PURCHASE_LINE_RULE here; the rule has its own tests.
vi.mock('../ledger/accountGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ledger/accountGuard')>()),
  assertPostableAccounts: vi.fn(async () => new Map()),
  loadAllowedRoleAccounts: vi.fn(async () => new Map()),
}));
vi.mock('../systemAccounts', () => ({
  systemAccounts: { getAccount: vi.fn(async (role: string) => ({ id: `acc-${role}`, name: role })) },
}));

import { submitPurchaseInvoiceInTx, type SubmitPurchaseInvoiceInput } from '../purchaseInvoiceSubmit';

const STOP = 'STOP_AFTER_CREATE';

function grItem(id: string, grId: string, poId: string | null) {
  return {
    id,
    goodsReceiptId: grId,
    inventoryItemId: 'inv-1',
    warehouseId: 'wh-1',
    itemName: 'Gabah',
    quantity: 10,
    unit: 'kg',
    warehouse: { name: 'Gudang 1' },
    lockedUnitCost: 100,
    qtyInvoiced: 0,
    qtyReturnedUnbilled: 0,
    accrualReturned: 0,
    goodsReceipt: {
      id: grId, sttNumber: `STT-${grId}`, status: 'Submitted', isCustomerOwned: false, isLegacyBackfill: false, partyId: 'sup-1', purchaseOrderId: poId,
    },
  };
}

/** Runs the submit until the PI insert and returns the create payload. */
async function captureCreate(input: SubmitPurchaseInvoiceInput, grItems: ReturnType<typeof grItem>[]) {
  const create = vi.fn(async () => {
    throw new Error(STOP);
  });
  const tx = {
    companySettings: { findFirst: vi.fn(async () => null) },
    $queryRaw: vi.fn(async () => []),
    party: { findUnique: vi.fn(async () => ({ id: 'sup-1', isActive: true })) },
    // Read by the submit (header checks) and by the hard match rules (purchaseInvoiceMatch.ts).
    goodsReceiptItem: { findMany: vi.fn(async () => grItems) },
    purchaseInvoiceItem: { groupBy: vi.fn(async () => []) },
    inventoryItem: { findMany: vi.fn(async (q: { where: object }) => ('consignmentOwnerId' in q.where ? [] : [{ id: 'inv-1', accountId: null }])) },
    purchaseInvoice: { create },
  } as unknown as Parameters<typeof submitPurchaseInvoiceInTx>[0];
  await expect(submitPurchaseInvoiceInTx(tx, input, 'user-1')).rejects.toThrow(STOP);
  return (create.mock.calls[0] as unknown as [{ data: Record<string, any> }])[0].data;
}

const base = { date: '2026-10-10', partyId: 'sup-1' };
const sttLine = (gri: string) => ({ itemName: 'Gabah', inventoryItemId: 'inv-1', quantity: 10, rate: 100, goodsReceiptItemId: gri });

describe('submitPurchaseInvoiceInTx refuses one STT line twice in one invoice (E5-R12)', () => {
  it('throws PI_DUPLICATE_RECEIPT_LINE before any lock, read or write', async () => {
    const create = vi.fn();
    const queryRaw = vi.fn(async () => []);
    const tx = {
      companySettings: { findFirst: vi.fn(async () => null) },
      $queryRaw: queryRaw,
      party: { findUnique: vi.fn(async () => ({ id: 'sup-1', isActive: true })) },
      goodsReceiptItem: { findMany: vi.fn(async () => [grItem('gri-1', 'gr-1', null)]) },
      purchaseInvoiceItem: { groupBy: vi.fn(async () => []) },
      purchaseInvoice: { create },
    } as unknown as Parameters<typeof submitPurchaseInvoiceInTx>[0];
    // Two halves of one 10 kg STT line: within the remainder together, yet each would reverse its whole accrual.
    const half = { ...sttLine('gri-1'), quantity: 5 };
    await expect(submitPurchaseInvoiceInTx(tx, { ...base, items: [half, half] }, 'user-1'))
      .rejects.toMatchObject({ code: 'PI_DUPLICATE_RECEIPT_LINE', status: 400 });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('submitPurchaseInvoiceInTx document links', () => {
  it('sets purchaseOrderId when every billed STT belongs to one PO', async () => {
    const data = await captureCreate(
      { ...base, items: [sttLine('gri-1'), sttLine('gri-2')] },
      [grItem('gri-1', 'gr-1', 'po-1'), grItem('gri-2', 'gr-2', 'po-1')],
    );
    expect(data.purchaseOrderId).toBe('po-1');
  });

  it('leaves purchaseOrderId null for STTs of different POs', async () => {
    const data = await captureCreate(
      { ...base, items: [sttLine('gri-1'), sttLine('gri-2')] },
      [grItem('gri-1', 'gr-1', 'po-1'), grItem('gri-2', 'gr-2', 'po-2')],
    );
    expect(data.purchaseOrderId).toBeNull();
  });

  it('stores itemType per line: STT goods vs service lines', async () => {
    const data = await captureCreate(
      {
        ...base,
        items: [
          sttLine('gri-1'),
          { itemName: 'Jasa angkut', quantity: 1, rate: 50000, itemType: 'service', accountId: 'acc-exp' },
          { itemName: 'Karung', quantity: 5, rate: 2000, itemType: 'product', isLandedCost: true },
        ],
      },
      [grItem('gri-1', 'gr-1', null)],
    );
    expect(data.purchaseOrderId).toBeNull();
    expect(data.items.create.map((l: { itemType: string }) => l.itemType)).toEqual(['product', 'service', 'product']);
  });

  it('stores the line account, the landed-cost flag and the STT line share (E5-R10)', async () => {
    const data = await captureCreate(
      {
        ...base,
        biayaLain: 300,
        items: [
          sttLine('gri-1'),
          { itemName: 'Jasa angkut', quantity: 1, rate: 50000, itemType: 'service', accountId: 'acc-exp' },
          { itemName: 'Bongkar', quantity: 1, rate: 700, itemType: 'service', isLandedCost: true },
        ],
      },
      [grItem('gri-1', 'gr-1', null)],
    );
    expect(data.biayaLainAccountId).toBeNull();
    expect(data.items.create).toMatchObject([
      { accountId: 'acc-INVENTORY', isLandedCost: false, landedShare: 1000 },
      { accountId: 'acc-exp', isLandedCost: false, landedShare: null },
      { accountId: 'acc-INVENTORY', isLandedCost: true, landedShare: null },
    ]);
  });

  it('stores the STT item and warehouse on a linked line sent without them (E5-R11)', async () => {
    const data = await captureCreate(
      { ...base, items: [{ itemName: 'Gabah', quantity: 10, rate: 100, goodsReceiptItemId: 'gri-1' }] },
      [grItem('gri-1', 'gr-1', null)],
    );
    expect(data.items.create[0]).toMatchObject({ inventoryItemId: 'inv-1', warehouseId: 'wh-1', goodsReceiptItemId: 'gri-1' });
  });
});

describe('submitPurchaseInvoiceInTx billing columns (E5-R12)', () => {
  it('a partial line covers what it bills and reverses that part of the accrual', async () => {
    const data = await captureCreate(
      { ...base, items: [{ ...sttLine('gri-1'), quantity: 6, billingMode: 'partial' }] },
      [grItem('gri-1', 'gr-1', null)],
    );
    expect(data.items.create[0]).toMatchObject({ isFinalBilling: false, receiptQtyCovered: '6', accrualReversed: '600' });
  });

  it('an empty mode is final: it covers the whole remainder, refaksi included, and closes the line', async () => {
    const data = await captureCreate(
      { ...base, items: [{ ...sttLine('gri-1'), quantity: 9 }] },
      [grItem('gri-1', 'gr-1', null)],
    );
    expect(data.items.create[0]).toMatchObject({ isFinalBilling: true, receiptQtyCovered: '10', accrualReversed: '1000' });
  });

  it('a line without STT carries no billing columns', async () => {
    const data = await captureCreate(
      { ...base, items: [sttLine('gri-1'), { itemName: 'Jasa angkut', quantity: 1, rate: 50000, itemType: 'service', accountId: 'acc-exp', billingMode: 'partial' }] },
      [grItem('gri-1', 'gr-1', null)],
    );
    expect(data.items.create[1]).toMatchObject({ isFinalBilling: false, receiptQtyCovered: null, accrualReversed: null });
  });
});
