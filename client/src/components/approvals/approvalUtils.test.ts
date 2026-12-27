import { describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import { approvalCostLines, pendingDocumentNote, piLineTotal, piTotals, prodCostSummary, resolvePiTotals } from './approval-utils';

describe('piLineTotal', () => {
  it('uses timbanganDiterima when it is above zero, else quantity', () => {
    expect(piLineTotal({ quantity: 1, timbanganDiterima: 1000, rate: 6500 })).toBe(6_500_000);
    expect(piLineTotal({ quantity: 1000, timbanganDiterima: 0, rate: 6500 })).toBe(6_500_000);
  });

  it('rounds each step to 2 decimals like the server and deducts potonganItem', () => {
    expect(piLineTotal({ quantity: 33.333, rate: 1.005 })).toBe(33.5);
    expect(piLineTotal({ quantity: 1000, rate: 6500, taxPct: 11, pphPct: 0.5, potonganItem: 100_000 })).toBe(7_082_500);
  });
});

describe('piTotals', () => {
  it('grand total = Σ line totals + biayaLain; the header potongan is not subtracted again', () => {
    const payload = {
      potongan: 100_000,
      biayaLain: -50_000,
      items: [
        { quantity: 1000, rate: 6500, potonganItem: 100_000 },
        { quantity: 1, rate: 3_600_000 },
      ],
    };
    expect(piTotals(payload)).toEqual({ subtotal: 10_000_000, potonganItem: 100_000, biayaLain: -50_000, grandTotal: 9_950_000 });
  });

  it('is zero for an empty payload', () => {
    expect(piTotals(undefined)).toEqual({ subtotal: 0, potonganItem: 0, biayaLain: 0, grandTotal: 0 });
  });
});

describe('resolvePiTotals', () => {
  const payload = { items: [{ quantity: 1, rate: 1000 }] };

  it('prefers the totals the server computed', () => {
    const server = { subtotal: 5, potonganItem: 0, biayaLain: 0, grandTotal: 5, headerPotonganMismatch: true };
    expect(resolvePiTotals({ piTotals: server }, payload)).toEqual(server);
  });

  it('falls back to the local estimate while the context loads or when the server sends none', () => {
    const local = { subtotal: 1000, potonganItem: 0, biayaLain: 0, grandTotal: 1000, headerPotonganMismatch: false };
    expect(resolvePiTotals(undefined, payload)).toEqual(local);
    expect(resolvePiTotals({ piTotals: null }, payload)).toEqual(local);
  });
});

describe('prodCostSummary', () => {
  it('sums conversion costs and by-product value; a batchUnitCost in the payload values nothing', () => {
    const payload = {
      inputs: [{ itemId: 'gkp', quantity: 5000, sourceMovementId: 'b1', batchUnitCost: 7000 }],
      outputs: [{ itemId: 'beras', quantity: 3000 }, { itemId: 'bekatul', quantity: 200, unitPrice: 2000, isByProduct: true }],
      costs: [{ basis: 'InputQty', rate: 300 }, { basis: 'OutputQty', rate: 100 }, { basis: 'Fixed', rate: 50_000 }],
    };
    expect(prodCostSummary(payload, () => 'Kg')).toEqual({ byproductValue: 400_000, costTotal: 1_850_000, mainQty: 3000 });
  });

  it('per-quantity costs are per kg: 2 Ton + 500 kg of input and a karung line left out (E6-R5)', () => {
    const units: Record<string, string> = { gkpTon: 'Ton', gkp: 'Kg', karung: 'Pcs', beras: 'Kg' };
    const payload = {
      inputs: [{ itemId: 'gkpTon', quantity: 2 }, { itemId: 'gkp', quantity: 500 }, { itemId: 'karung', quantity: 40 }],
      outputs: [{ itemId: 'beras', quantity: 1500 }, { itemId: 'karung', quantity: 60 }],
      costs: [{ basis: 'InputQty', rate: 300 }, { basis: 'OutputQty', rate: 100 }],
    };
    // 2.500 kg x 300 + 1.500 kg x 100; the HPP stays per unit of main output (raw qty 1.560).
    expect(prodCostSummary(payload, (id) => units[id ?? ''] ?? '')).toEqual({ byproductValue: 0, costTotal: 900_000, mainQty: 1560 });
  });

  it('a line citing an active standard is costed at the standard, not the payload (E6-R6)', () => {
    const standards = { s1: { name: 'Listrik', costSide: 'InputSide', basis: 'InputQty', defaultRate: 300, isActive: true } };
    const payload = {
      inputs: [{ itemId: 'gkp', quantity: 10_000 }],
      outputs: [{ itemId: 'beras', quantity: 6_000 }],
      costs: [{ standardId: 's1', description: 'Listrik', basis: 'InputQty', rate: 500 }],
    };
    // 300 x 10.000 kg, as the approval posts it; the payload's 500 would show 5.000.000.
    expect(prodCostSummary(payload, () => 'Kg', standards).costTotal).toBe(3_000_000);
    expect(prodCostSummary(payload, () => 'Kg').costTotal).toBe(5_000_000);
  });
});

describe('approvalCostLines', () => {
  const standards = {
    s1: { name: 'Listrik', costSide: 'InputSide', basis: 'InputQty', defaultRate: 300, isActive: true },
    off: { name: 'Lama', costSide: 'InputSide', basis: 'InputQty', defaultRate: 100, isActive: false },
  };
  it("takes an active standard's rate, side and basis and marks the line; other lines keep their own", () => {
    const lines = approvalCostLines([
      { standardId: 's1', description: 'Listrik', costSide: 'OutputSide', basis: 'Fixed', rate: 500 },
      { standardId: 'off', description: 'Lama', costSide: 'InputSide', basis: 'InputQty', rate: 150 },
      { description: 'Sewa genset', costSide: 'InputSide', basis: 'Fixed', rate: 250_000 },
    ], standards);
    expect(lines).toEqual([
      { description: 'Listrik', costSide: 'InputSide', basis: 'InputQty', rate: 300, fromStandard: true },
      { description: 'Lama', costSide: 'InputSide', basis: 'InputQty', rate: 150, fromStandard: false },
      { description: 'Sewa genset', costSide: 'InputSide', basis: 'Fixed', rate: 250_000, fromStandard: false },
    ]);
  });
});

describe('pendingDocumentNote', () => {
  it.each([
    ['PO-2026-001', 'PO-2026-001', 'PO-2026-001'],
    ['Invoice Pembelian (menunggu approval)', null, null],
    ['(menunggu approval) Retur Penjualan', null, null],
    ['Retur Pembelian PI-202612-0006 (menunggu approval)', 'Dari PI-202612-0006', 'From PI-202612-0006'],
    ['Surat Jalan (menunggu approval, stok minus)', 'Stok minus', 'Negative stock'],
    ['Data Produksi DPR-202612-0023', 'DPR-202612-0023', 'DPR-202612-0023'],
    [null, null, null],
  ])('%s: keeps a number, and puts the stored Indonesian text in the interface language', async (stored, id, en) => {
    await i18n.changeLanguage('id');
    expect(pendingDocumentNote(stored)).toBe(id);
    await i18n.changeLanguage('en');
    expect(pendingDocumentNote(stored)).toBe(en);
    await i18n.changeLanguage('id');
  });
});
