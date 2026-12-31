import { beforeEach, describe, expect, it, vi } from 'vitest';

const { assertPostableAccounts, loadAllowedRoleAccounts } = vi.hoisted(() => ({
  assertPostableAccounts: vi.fn(async (..._args: unknown[]) => new Map()),
  /** The accounts mapped to FIXED_ASSET. */
  loadAllowedRoleAccounts: vi.fn(async (..._args: unknown[]) => new Map([['acc-fa', ['FIXED_ASSET']]])),
}));
vi.mock('../ledger/accountGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ledger/accountGuard')>()),
  assertPostableAccounts,
  loadAllowedRoleAccounts,
}));

import {
  PI_ASSET_LINE_NEGATIVE,
  PI_ASSET_LINE_TAX,
  PI_LANDED_COST_LINE_INVALID,
  PI_LANDED_COST_NO_RECEIPT,
  PI_LINE_ACCOUNT_REQUIRED,
  planPurchaseInvoiceLines,
  purchaseLineKind,
} from '../purchaseInvoiceLineAccounts';
import { PURCHASE_ASSET_LINE_RULE, PURCHASE_LINE_RULE } from '../ledger/accountGuard';

const db = {
  companySettings: { findFirst: async () => null },
  inventoryItem: { findMany: async () => [] },
} as unknown as Parameters<typeof planPurchaseInvoiceLines>[0];
const gabah = { itemName: 'Gabah', inventoryItemId: 'inv-1', goodsReceiptItemId: 'gri-1', quantity: 10_000, rate: 5000 };
const karung = { itemName: 'Karung', inventoryItemId: 'inv-2', goodsReceiptItemId: 'gri-2', quantity: 1000, rate: 10_000 };
const angkut = { itemName: 'Angkut', quantity: 1, rate: 3_000_000, isLandedCost: true };
const servis = { itemName: 'Servis mesin', quantity: 1, rate: 5_000_000, accountId: 'acc-exp' };

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return 'NO_ERROR';
}

beforeEach(() => assertPostableAccounts.mockClear());

describe('purchaseLineKind', () => {
  it('tells STT, inventory, landed and account lines apart', () => {
    expect(purchaseLineKind(gabah)).toBe('receipt');
    expect(purchaseLineKind({ itemName: 'x', quantity: 1, rate: 1, inventoryItemId: 'inv-1' })).toBe('inventory');
    expect(purchaseLineKind(angkut)).toBe('landed');
    expect(purchaseLineKind(servis)).toBe('account');
  });
});

describe('planPurchaseInvoiceLines', () => {
  it('spreads only the landed-cost lines over the STT lines by DPP; a service line keeps its account', async () => {
    const plan = await planPurchaseInvoiceLines(db, { items: [gabah, karung, angkut, servis] });
    expect(plan.kinds).toEqual(['receipt', 'receipt', 'landed', 'account']);
    expect(plan.landedShares.map((s) => s?.toNumber() ?? null)).toEqual([2_500_000, 500_000, null, null]);
    expect(plan.landedPool.toNumber()).toBe(3_000_000);
    expect(assertPostableAccounts).toHaveBeenCalledWith(db, ['acc-exp'], PURCHASE_LINE_RULE);
  });

  it('a service line that is not landed cost leaves the goods at their own amount', async () => {
    const plan = await planPurchaseInvoiceLines(db, { items: [gabah, servis] });
    expect(plan.landedShares.map((s) => s?.toNumber() ?? null)).toEqual([0, null]);
  });

  it('biayaLain without account is landed cost; with an account it is booked there', async () => {
    const pooled = await planPurchaseInvoiceLines(db, { items: [gabah], biayaLain: 100_000 });
    expect(pooled.landedShares[0]!.toNumber()).toBe(100_000);
    expect(pooled.biayaLainAccountId).toBeNull();
    const booked = await planPurchaseInvoiceLines(db, { items: [gabah], biayaLain: 100_000, biayaLainAccountId: 'acc-bl' });
    expect(booked.landedShares[0]!.toNumber()).toBe(0);
    expect(booked.biayaLainAccountId).toBe('acc-bl');
    expect(assertPostableAccounts).toHaveBeenLastCalledWith(db, ['acc-bl'], PURCHASE_LINE_RULE);
  });

  it('checks a line on a fixed asset account under the asset rule, and biayaLain on it under the ordinary one', async () => {
    const mesin = { itemName: 'Mesin giling', quantity: 1, rate: 120_000_000, accountId: 'acc-fa' };
    const plan = await planPurchaseInvoiceLines(db, { items: [servis, mesin], biayaLain: 100_000, biayaLainAccountId: 'acc-fa' });
    expect(plan.kinds).toEqual(['account', 'account']);
    expect(assertPostableAccounts.mock.calls).toEqual([
      [db, ['acc-exp', 'acc-fa'], PURCHASE_LINE_RULE],
      [db, ['acc-fa'], PURCHASE_ASSET_LINE_RULE],
    ]);
  });

  it('refuses a net credit to a fixed asset account; a deduction next to a larger line on it passes', async () => {
    const mesin = { itemName: 'Mesin giling', quantity: 1, rate: 120_000_000, accountId: 'acc-fa' };
    const potongan = { itemName: 'Potongan harga mesin', quantity: 1, rate: -5_000_000, accountId: 'acc-fa' };
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [servis, potongan] }))).toBe(PI_ASSET_LINE_NEGATIVE);
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [mesin, potongan] }))).toBe('NO_ERROR');
    loadAllowedRoleAccounts.mockResolvedValueOnce(new Map([['acc-fa', ['FIXED_ASSET']], ['acc-fa2', ['FIXED_ASSET']]]));
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [mesin, { ...potongan, accountId: 'acc-fa2' }] }))).toBe(PI_ASSET_LINE_NEGATIVE);
  });

  it('splits the PPN of a fixed asset line once the company answered its VAT status; the net on the account counts the cost', async () => {
    const pkp = { ...db, companySettings: { findFirst: async () => ({ taxStatus: 'PKP', pkpSince: new Date('2026-01-01'), pkpUntil: null, defaultVatPct: null, sharedVatCreditPct: null }) } } as unknown as typeof db;
    const mesin = { itemName: 'Mesin giling', quantity: 1, rate: 100_000_000, taxPct: 11, accountId: 'acc-fa' };
    const costOf = async (vatTreatment: 'CREDITABLE' | 'NON_CREDITABLE') =>
      (await planPurchaseInvoiceLines(pkp, { date: '2026-05-01', items: [{ ...mesin, vatTreatment }] })).costs[0]!.toNumber();
    expect([await costOf('CREDITABLE'), await costOf('NON_CREDITABLE')]).toEqual([100_000_000, 111_000_000]);
    const potongan = { itemName: 'Potongan', quantity: 1, rate: -105_000_000, accountId: 'acc-fa' };
    const both = (vatTreatment: 'CREDITABLE' | 'NON_CREDITABLE') => codeOf(planPurchaseInvoiceLines(pkp, { date: '2026-05-01', items: [{ ...mesin, vatTreatment }, potongan] }));
    expect([await both('CREDITABLE'), await both('NON_CREDITABLE')]).toEqual([PI_ASSET_LINE_NEGATIVE, 'NO_ERROR']);
    expect(await codeOf(planPurchaseInvoiceLines(pkp, { date: '2026-05-01', items: [{ ...mesin, vatTreatment: 'CREDITABLE', pphPct: 2 }] }))).toBe(PI_ASSET_LINE_TAX);
  });

  it('refuses PPh on a fixed asset line only, and PPN while the VAT status is not set', async () => {
    const mesin = { itemName: 'Mesin giling', quantity: 1, rate: 100_000_000, accountId: 'acc-fa' };
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [{ ...mesin, taxPct: 11 }] }))).toBe(PI_ASSET_LINE_TAX);
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [{ ...mesin, pphPct: 2 }] }))).toBe(PI_ASSET_LINE_TAX);
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [mesin, { ...servis, taxPct: 11, pphPct: 2 }] }))).toBe('NO_ERROR');
  });

  it('ignores the biayaLain account when biayaLain is 0', async () => {
    const plan = await planPurchaseInvoiceLines(db, { items: [servis], biayaLain: 0, biayaLainAccountId: 'acc-bl' });
    expect(plan.biayaLainAccountId).toBeNull();
    expect(assertPostableAccounts).toHaveBeenCalledWith(db, ['acc-exp'], PURCHASE_LINE_RULE);
  });

  it('refuses a line without item and STT and without account', async () => {
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [{ ...servis, accountId: null }] }))).toBe(PI_LINE_ACCOUNT_REQUIRED);
  });

  it('refuses landed cost without STT lines: a landed line, or biayaLain without account', async () => {
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [servis, angkut] }))).toBe(PI_LANDED_COST_NO_RECEIPT);
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [servis], biayaLain: 50_000 }))).toBe(PI_LANDED_COST_NO_RECEIPT);
  });

  it('refuses an STT or goods line marked as landed cost', async () => {
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [{ ...gabah, isLandedCost: true }] }))).toBe(PI_LANDED_COST_LINE_INVALID);
  });

  it('passes the account guard refusal through', async () => {
    assertPostableAccounts.mockRejectedValueOnce(Object.assign(new Error('grup'), { code: 'ACCOUNT_GROUP' }));
    expect(await codeOf(planPurchaseInvoiceLines(db, { items: [servis] }))).toBe('ACCOUNT_GROUP');
  });
});
