import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { computePurchaseInvoiceTotals } from '../../purchaseInvoiceCalc';
import { returnPayableValue } from '../../purchaseReturnLines';
import { planPurchaseInvoiceRevision, type StoredRevisionLine } from '../../purchaseInvoiceRevisionLines';
import { purchaseLinesVat, withPurchaseRates, type PurchaseVatContext } from '../purchaseLineVat';

const REGIMES = ['PKP', 'NON_PKP', 'UNSET'] as const;
const TREATMENTS = ['CREDITABLE', 'NON_CREDITABLE', 'SHARED'] as const;

/** A repeatable stream of numbers in [0, 1). */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

interface Generated { line: Parameters<typeof purchaseLinesVat>[0][number]; context: PurchaseVatContext }

function generated(count: number): Generated[] {
  const next = numbers(20_261_231);
  const upTo = (max: number, dp = 0) => Number((next() * max).toFixed(dp));
  return Array.from({ length: count }, () => {
    const regime = REGIMES[upTo(2)]!;
    return {
      context: { regime, sharedPct: new Decimal(upTo(100, 2)) },
      line: {
        itemName: 'Gabah', quantity: upTo(9_999, 3) + 0.001, rate: upTo(99_999, 2), discount: upTo(50, 2), taxPct: upTo(12, 2),
        pphPct: upTo(3, 2), potonganItem: upTo(500, 2), vatTreatment: regime === 'PKP' ? TREATMENTS[upTo(2)] : null,
      },
    };
  });
}

describe('payable = cost + credited VAT', () => {
  it('holds for every line, and the credited part never leaves the VAT', () => {
    for (const { line, context } of generated(3_000)) {
      const { vat, costs } = purchaseLinesVat([line], context);
      const [computed] = computePurchaseInvoiceTotals({ items: [line] }).lines;
      expect(costs[0]!.plus(vat[0]!.credited).eq(computed!.hargaAkhir)).toBe(true);
      expect(vat[0]!.credited.gte(0) && vat[0]!.credited.lte(vat[0]!.vatAmount ?? 0)).toBe(true);
      expect(vat[0]!.credited.decimalPlaces()).toBeLessThanOrEqual(2);
      if (context.regime !== 'PKP') expect(vat[0]!.credited.isZero()).toBe(true);
    }
  });

  it('holds for every revision: payable delta = cost delta + VAT delta', () => {
    const lines = generated(3_000).filter((g) => g.context.regime === 'PKP');
    lines.forEach(({ line, context }, i) => {
      const { vat } = purchaseLinesVat([line], context);
      const amount = computePurchaseInvoiceTotals({ items: [line] }).lines[0]!.hargaAkhir;
      const stored: StoredRevisionLine = {
        id: 'a', itemName: 'Gabah', inventoryItemId: 'item', goodsReceiptItemId: 'gri', isLandedCost: false, quantity: line.quantity, rate: line.rate,
        discount: line.discount!, taxPct: line.taxPct!, pphPct: line.pphPct!, potonganItem: line.potonganItem!, amount, landedShare: 0,
        vatTreatment: vat[0]!.treatment, vatSharePct: vat[0]!.sharePct, vatAmount: vat[0]!.vatAmount, vatCredited: vat[0]!.credited,
      };
      const plan = planPurchaseInvoiceRevision([stored], [{ itemId: 'a', newRate: line.rate + 1.37, vatTreatment: TREATMENTS[i % 3] }], context);
      const { old, next, delta, vatDelta } = plan.lines[0]!;
      expect(plan.totalDelta.eq(next.amount.minus(old.amount))).toBe(true);
      expect(delta.plus(vatDelta).eq(plan.totalDelta)).toBe(true);
      expect(plan.vatDelta.eq(vatDelta)).toBe(true);
    });
  });

  it('returns in parts take back exactly what was credited', () => {
    const next = numbers(7);
    for (let n = 0; n < 500; n++) {
      const credited = new Decimal((next() * 1_000_000).toFixed(2));
      const covered = new Decimal((next() * 1_000 + 1).toFixed(3));
      const first = covered.times(next().toFixed(3)).toDecimalPlaces(3);
      const line = { amount: credited, covered };
      const one = returnPayableValue({ ...line, returnedQty: new Decimal(0), returnedAmount: new Decimal(0), quantity: first });
      const rest = returnPayableValue({ ...line, returnedQty: first, returnedAmount: one.amount, quantity: covered.minus(first) });
      expect(one.amount.plus(rest.amount).eq(credited)).toBe(true);
      expect(one.amount.gte(0) && rest.amount.gte(0)).toBe(true);
    }
  });
});

describe('withPurchaseRates', () => {
  const dbWith = (taxStatus: 'PKP' | 'NON_PKP' | null, defaultVatPct: number | null) => ({
    companySettings: { findFirst: async () => ({ taxStatus, pkpSince: new Date('2026-01-01'), pkpUntil: null, defaultVatPct, sharedVatCreditPct: null }) },
    inventoryItem: { findMany: async () => [{ id: 'taxable', vatStatus: 'TAXABLE' }, { id: 'exempt', vatStatus: 'EXEMPT' }] },
    goodsReceiptItem: { findMany: async () => [] },
  }) as unknown as Parameters<typeof withPurchaseRates>[0];
  const items = [{ inventoryItemId: 'taxable' }, { inventoryItemId: 'exempt' }, { inventoryItemId: null }, { inventoryItemId: 'exempt', taxPct: 11 }, { inventoryItemId: 'taxable', taxPct: 0 }];
  const rates = async (status: 'PKP' | 'NON_PKP' | null, pct: number | null, lines: typeof items) =>
    (await withPurchaseRates(dbWith(status, pct), '2026-03-01', lines)).map((l) => l.taxPct);

  it('fills only a missing rate, by the item; what the Supplier charges is kept as sent', async () => {
    expect(await rates('PKP', 11, items)).toEqual([11, 0, 0, 11, 0]);
    expect(await rates('NON_PKP', 11, items)).toEqual([11, 0, 0, 11, 0]);
  });

  it('changes nothing while the VAT status is not set', async () => {
    expect(await rates(null, null, items)).toEqual([undefined, undefined, undefined, 11, 0]);
  });

  it('without a default rate: refused at a PKP company, 0 at a Non PKP one', async () => {
    await expect(rates('PKP', null, items)).rejects.toMatchObject({ code: 'VAT_DEFAULT_NOT_SET' });
    expect((await rates('NON_PKP', null, items))[0]).toBe(0);
  });
});
