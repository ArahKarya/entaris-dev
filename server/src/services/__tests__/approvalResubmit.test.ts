import { describe, expect, it, vi } from 'vitest';

const { roleCaps } = vi.hoisted(() => ({ roleCaps: {} as Record<string, string[]> }));
vi.mock('../permissionService', () => ({
  hasCap: async (role: string, cap: string) => (roleCaps[role] ?? []).includes(cap),
}));
// The line accounts (E5-R10) pass PURCHASE_LINE_RULE here; the rule has its own tests.
vi.mock('../ledger/accountGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ledger/accountGuard')>()),
  assertPostableAccounts: async () => new Map(),
  loadAllowedRoleAccounts: async () => new Map(),
}));

import {
  applyResubmit,
  productionRunResubmitAllowed,
  productionRunResubmitAmount,
  productionRunResubmitCostError,
  purchaseInvoiceResubmitAmount,
  resubmitAmount,
} from '../approvalResubmit';
import { BusinessError } from '../../utils/errors';
import { PRODUCTION_BASIS_NO_MASS } from '../production/productionCosting';

// Characterization tests: they pin the resubmit behaviour as it was in routes/approvals.ts
// before the extraction. PR-3.4, PR-3.5 and PR-3.7 change these functions on purpose
// (the purchase invoice amount is now the invoice grand total; applyResubmit is conditional since PR-3.4).

const piItem = (over: Record<string, unknown> = {}) => ({ itemName: 'Gabah Kering Panen', quantity: 1000, rate: 6500, ...over });
const piPayload = (over: Record<string, unknown> = {}) => ({ date: '2026-05-04', partyId: 'p-1', items: [piItem()], ...over });

const prodPayload = (inputs: Array<Record<string, unknown>>) => ({
  date: '2026-05-04',
  inputs,
  outputs: [{ itemId: 'out-1', quantity: 600 }],
});

describe('purchaseInvoiceResubmitAmount', () => {
  it('is the invoice grand total: Σ line totals (potongan per line deducted) + biayaLain', () => {
    const payload = {
      biayaLain: 250_000,
      items: [piItem({ timbanganDiterima: 1000, potonganItem: 100_000 }), piItem({ quantity: 1, rate: 3_600_000 })],
    };
    expect(purchaseInvoiceResubmitAmount(payload as never)).toBe(10_250_000);
  });

  it('treats a missing biayaLain as zero and ignores a stray item.amount', () => {
    expect(purchaseInvoiceResubmitAmount({ items: [piItem({ amount: 40 })] } as never)).toBe(6_500_000);
  });
});

const units: Record<string, string> = { 'in-ton': 'Ton', 'in-kg': 'Kg', 'in-pcs': 'Pcs', 'out-1': 'Kg' };
const unitOf = (itemId: string) => units[itemId] ?? null;
/** A db whose inventoryItem.findMany answers from `units`. */
const unitDb = {
  companySettings: { findFirst: async () => null },
  inventoryItem: {
    findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.filter((id) => id in units).map((id) => ({ id, unit: units[id] })),
  },
} as never;
const parsedProd = (inputs: Array<{ itemId: string; quantity: number }>, costs: unknown[] = []) =>
  ({ inputs, outputs: [{ itemId: 'out-1', quantity: 600, isByProduct: false }], costs }) as never;

describe('productionRunResubmitAmount', () => {
  it('is the input in kg: 2 Ton + 500 Kg + 40 Pcs -> 2500 (the Pcs and unknown items stay out)', () => {
    const payload = parsedProd([
      { itemId: 'in-ton', quantity: 2 }, { itemId: 'in-kg', quantity: 500 }, { itemId: 'in-pcs', quantity: 40 }, { itemId: 'gone', quantity: 9 },
    ]);
    expect(productionRunResubmitAmount(payload, unitOf)).toBe(2500);
  });

  it('is zero without inputs in a mass unit', () => {
    expect(productionRunResubmitAmount(parsedProd([{ itemId: 'in-pcs', quantity: 40 }]), unitOf)).toBe(0);
  });
});

const EXPENSE_ID = '6f0a7d2e-4b1c-4e8a-9f3d-2c5b8a1e7d40';

describe('resubmitAmount', () => {
  it('PurchaseInvoice: a line without item, STT and account is refused (E5-R10)', async () => {
    expect(await resubmitAmount(unitDb, 'PurchaseInvoice', piPayload())).toMatchObject({ ok: false, code: 'PI_LINE_ACCOUNT_REQUIRED' });
  });

  it('PurchaseInvoice: the amount is the invoice grand total, not the stripped item.amount', async () => {
    const raw = piPayload({
      items: [piItem({ amount: 1, accountId: EXPENSE_ID }), piItem({ quantity: 10, rate: 350_000, accountId: EXPENSE_ID })],
      biayaLain: -15000, biayaLainAccountId: EXPENSE_ID,
    });
    expect(await resubmitAmount(unitDb, 'PurchaseInvoice', raw)).toEqual({ ok: true, amount: 9_985_000 });
  });

  it('PurchaseInvoice: a header potongan the lines do not carry is refused', async () => {
    expect(await resubmitAmount(unitDb, 'PurchaseInvoice', piPayload({ potongan: 500_000 }))).toEqual({
      ok: false,
      error: 'Data invoice tidak valid: Potongan header harus sama dengan jumlah potongan per baris. Isi potongan di baris item.',
    });
  });

  // E5-R12: the hard rules of 7.9b answer 400 with their code on resubmit, as on posting.
  const GRI = '3b7e2c1a-9d4f-4a6b-8c2e-1f0a2137b9d1';
  const receiptDb = (over: Record<string, unknown> = {}) => ({
    goodsReceiptItem: {
      findMany: async () => [{
        id: GRI, itemName: 'Gabah Kering Panen', inventoryItemId: 'inv-1', warehouseId: 'wh-1', quantity: 1000, unit: 'kg',
        qtyInvoiced: 1000, qtyReturnedUnbilled: 0, goodsReceipt: { sttNumber: 'STT-213701-0001', isLegacyBackfill: false },
        warehouse: { name: 'Gudang' }, ...over,
      }],
    },
  }) as never;
  const sttPayload = (over: Record<string, unknown> = {}) =>
    ({ date: '2137-02-03', partyId: 'p-1', items: [piItem({ goodsReceiptItemId: GRI, ...over })] });

  it('PurchaseInvoice: an STT line another invoice already billed is refused PI_RECEIPT_LINE_BILLED', async () => {
    expect(await resubmitAmount(receiptDb(), 'PurchaseInvoice', sttPayload())).toMatchObject({ ok: false, code: 'PI_RECEIPT_LINE_BILLED' });
  });

  it('PurchaseInvoice: a legacy backfill STT is refused PI_RECEIPT_LEGACY_BACKFILL', async () => {
    const db = receiptDb({ qtyInvoiced: 0, goodsReceipt: { sttNumber: 'STT-213701-0002', isLegacyBackfill: true } });
    expect(await resubmitAmount(db, 'PurchaseInvoice', sttPayload())).toMatchObject({ ok: false, code: 'PI_RECEIPT_LEGACY_BACKFILL' });
  });

  it('PurchaseInvoice: a partial billing with refaksi is refused PI_PARTIAL_REFAKSI', async () => {
    const raw = sttPayload({ quantity: 400, billingMode: 'partial', refaksi: 5 });
    expect(await resubmitAmount(receiptDb({ qtyInvoiced: 0 }), 'PurchaseInvoice', raw)).toMatchObject({ ok: false, code: 'PI_PARTIAL_REFAKSI' });
  });

  it('PurchaseInvoice: an STT-linked quantity that rounds to 0.000 is refused by the schema', async () => {
    expect(await resubmitAmount(receiptDb({ qtyInvoiced: 0 }), 'PurchaseInvoice', sttPayload({ quantity: 0.0004 }))).toEqual({
      ok: false,
      error: 'Data invoice tidak valid: Qty baris yang bertaut STT minimal 0,001.',
    });
  });

  it('PurchaseInvoice: an invalid payload returns the first Zod issue', async () => {
    expect(await resubmitAmount(unitDb, 'PurchaseInvoice', piPayload({ items: [] }))).toEqual({
      ok: false,
      error: 'Data invoice tidak valid: Minimal satu item.',
    });
  });

  it('ProductionRun: the parsed input in kg', async () => {
    const raw = prodPayload([{ itemId: 'in-ton', quantity: '1' }, { itemId: 'in-kg', quantity: 200 }, { itemId: 'in-pcs', quantity: 5 }]);
    expect(await resubmitAmount(unitDb, 'ProductionRun', raw)).toEqual({ ok: true, amount: 1200 });
  });

  it('ProductionRun: an invalid payload returns the first Zod issue', async () => {
    expect(await resubmitAmount(unitDb, 'ProductionRun', prodPayload([{ itemId: 'in-1', quantity: 0 }]))).toEqual({
      ok: false,
      error: 'Data produksi tidak valid: Kuantitas harus lebih dari 0.',
    });
  });

  it('returns null for every other document type', async () => {
    for (const type of ['SalesInvoice', 'DeliveryOrder', 'ProductionRunEdit', 'PurchaseInvoiceRevisePrice', '']) {
      expect(await resubmitAmount(unitDb, type, piPayload())).toBeNull();
    }
  });
});

describe('applyResubmit', () => {
  const ORIGIN = { via: null, mcpTokenId: null, mcpTool: null, channel: null, ref: null, scheduledBy: null };
  const fakeDb = (count: number, row: unknown = { id: 'req-1', status: 'Pending' }) => {
    const updateMany = vi.fn(async () => ({ count }));
    const findUniqueOrThrow = vi.fn(async () => row);
    const db = { approvalRequest: { updateMany, findUniqueOrThrow } } as unknown as Parameters<typeof applyResubmit>[0];
    return { db, updateMany, findUniqueOrThrow };
  };

  it('stores the raw payload, amount and required role, moves NeedsRevision back to Pending and returns the re-read row', async () => {
    const row = { id: 'req-1', status: 'Pending', amount: 1200 };
    const { db, updateMany, findUniqueOrThrow } = fakeDb(1, row);
    const rawPayload = { date: '2026-05-04', items: [{ amount: 9 }], extra: 'kept' };

    await expect(applyResubmit(db, 'req-1', rawPayload, 1200, 'Direktur', ORIGIN)).resolves.toBe(row);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'req-1', status: 'NeedsRevision' },
      data: { payload: rawPayload, amount: 1200, requiredRole: 'Direktur', ...ORIGIN, status: 'Pending', rejectedBy: null, decidedAt: null },
    });
    expect(findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: 'req-1' } });
  });

  it('throws STALE_STATUS when the request is no longer NeedsRevision, without reading it back', async () => {
    const { db, findUniqueOrThrow } = fakeDb(0);
    const err = await applyResubmit(db, 'req-1', { a: 1 }, 5, null, ORIGIN).catch((e) => e);
    expect(err).toBeInstanceOf(BusinessError);
    expect(err).toMatchObject({ code: 'STALE_STATUS', message: 'Pengajuan sudah diproses.' });
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe('productionRunResubmitAllowed', () => {
  roleCaps.Staff = [];
  roleCaps.Admin = ['inventory.negative_stock'];
  const bypass = { ...prodPayload([{ itemId: 'in-1', quantity: 10 }]), allowNegativeStock: true, negativeStockReason: 'Stok fisik sudah dihitung ulang' };

  it('refuses the negative-stock bypass without inventory.negative_stock', async () => {
    await expect(productionRunResubmitAllowed('Staff', 'ProductionRun', bypass)).resolves.toBe(false);
  });

  it('allows the bypass for a holder of inventory.negative_stock', async () => {
    await expect(productionRunResubmitAllowed('Admin', 'ProductionRun', bypass)).resolves.toBe(true);
  });

  it('allows a run without the bypass, and a flag that is not strictly true', async () => {
    await expect(productionRunResubmitAllowed('Staff', 'ProductionRun', prodPayload([]))).resolves.toBe(true);
    await expect(productionRunResubmitAllowed('Staff', 'ProductionRun', { ...bypass, allowNegativeStock: false })).resolves.toBe(true);
  });

  it('does not gate other document types', async () => {
    await expect(productionRunResubmitAllowed('Staff', 'PurchaseInvoice', bypass)).resolves.toBe(true);
  });
});

describe('productionRunResubmitCostError', () => {
  const STD = '11111111-1111-4111-8111-111111111111';
  /** unitDb plus one active standard 'Giling' of every warehouse with `basis`, and a user holding production.cost_adhoc. */
  const costDb = (basis: string) => ({
    ...(unitDb as object),
    warehouse: { findFirst: async () => ({ id: 'wh-1' }) },
    user: { findUnique: async () => ({ role: 'CostAdhoc', isActive: true }) },
    productionCostStandard: {
      findMany: async () => [{
        id: STD, name: 'Giling', isActive: true, costSide: 'InputSide', basis, defaultRate: 300,
        itemId: null, warehouseId: null, item: null, warehouse: null,
      }],
    },
  }) as never;
  const sackRun = (cost: Record<string, unknown>) => ({ ...prodPayload([{ itemId: 'in-pcs', quantity: 400 }]), costs: [cost] });
  roleCaps.CostAdhoc = ['production.cost_adhoc'];

  it('refuses a per-kg cost with no kg input (PRODUCTION_BASIS_NO_MASS)', async () => {
    const adhoc = { description: 'Giling', costSide: 'InputSide', basis: 'InputQty', rate: 300 };
    expect(await productionRunResubmitCostError(costDb('InputQty'), 'ProductionRun', sackRun(adhoc), 'u1')).toMatchObject({ code: PRODUCTION_BASIS_NO_MASS });
  });

  it('checks the standard\'s basis, not the one sent: per-kg standard sent as Fixed is refused', async () => {
    const sent = { standardId: STD, description: 'Giling', costSide: 'InputSide', basis: 'Fixed', rate: 300 };
    expect(await productionRunResubmitCostError(costDb('InputQty'), 'ProductionRun', sackRun(sent), 'u1')).toMatchObject({ code: PRODUCTION_BASIS_NO_MASS });
  });

  it('checks the standard\'s basis, not the one sent: Fixed standard sent as InputQty passes', async () => {
    const sent = { standardId: STD, description: 'Giling', costSide: 'InputSide', basis: 'InputQty', rate: 300 };
    expect(await productionRunResubmitCostError(costDb('Fixed'), 'ProductionRun', sackRun(sent), 'u1')).toBeNull();
  });

  it('refuses a typed main price without a reason, and without production.hpp_override (E6-R7)', async () => {
    const typed = { ...prodPayload([{ itemId: 'in-kg', quantity: 100 }]), outputs: [{ itemId: 'out-1', quantity: 60, unitPrice: 9000 }] };
    expect(await productionRunResubmitCostError(costDb('Fixed'), 'ProductionRun', typed, 'u1')).toMatchObject({ code: 'PRODUCTION_HPP_REASON_REQUIRED' });
    expect(await productionRunResubmitCostError(costDb('Fixed'), 'ProductionRun', { ...typed, hppOverrideReason: 'Harga pasar turun tajam' }, 'u1'))
      .toMatchObject({ code: 'PRODUCTION_HPP_OVERRIDE_FORBIDDEN', status: 403 });
  });

  it('is null for other document types', async () => {
    expect(await productionRunResubmitCostError(costDb('InputQty'), 'PurchaseInvoice', piPayload(), 'u1')).toBeNull();
  });
});
