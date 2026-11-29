import { describe, expect, it } from 'vitest';
import { validateJournalLines } from '../../../utils/journalLineRules';
import { computeProductionCosting } from '../productionCosting';
import { productionJournalLines, type ProductionAccounts } from '../productionPosting';

const accounts: ProductionAccounts = { inputs: ['inv-gkp'], outputs: ['inv-beras', 'inv-bekatul'], cogsId: 'cogs', conversionId: 'conv', varianceId: 'var' };
const names = { inputNames: ['GKP'], outputNames: ['Beras', 'Bekatul'], runNumber: 'PR-1' };

/** PRD R1: 1.000 kg GKP @ 6.000 -> 600 kg beras + 100 kg bekatul NRV 2.000, conversion 300/kg. */
function r1(over: { hppOverride?: number; bekatulPrice?: number } = {}) {
  return computeProductionCosting({
    inputs: [{ unit: 'Kg', quantity: 1000, value: 6_000_000 }],
    outputs: [{ unit: 'Kg', quantity: 600 }, { unit: 'Kg', quantity: 100, unitPrice: over.bekatulPrice ?? 2000, isByProduct: true }],
    costs: [{ description: 'Konversi', costSide: 'InputSide', basis: 'InputQty', rate: 300 }],
    hppOverride: over.hppOverride,
  });
}

describe('productionJournalLines', () => {
  it('R1: CR input, DR outputs, the gain to conversion (no COGS rest at 6 dp); postJournal accepts it as balanced', () => {
    const lines = productionJournalLines({ plan: r1().journalPlan, accounts, ...names });
    expect(lines).toEqual([
      { accountId: 'inv-gkp', debit: 0, credit: 6_000_000, description: 'Bahan baku keluar GKP: PR-1' },
      { accountId: 'inv-beras', debit: 6_100_000, credit: 0, description: 'Produksi masuk Beras: PR-1' },
      { accountId: 'inv-bekatul', debit: 200_000, credit: 0, description: 'Produksi masuk Bekatul: PR-1' },
      { accountId: 'conv', debit: 0, credit: 300_000, description: 'Biaya konversi dibebankan: PR-1' },
    ]);
    expect(validateJournalLines(lines).ok).toBe(true);
  });

  it('a typed main price above the cost is refused before any line is planned', () => {
    expect(() => computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 1000, value: 6_000_000 }],
      outputs: [{ unit: 'Kg', quantity: 600, unitPrice: 11_000 }, { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true }],
      costs: [{ description: 'Konversi', costSide: 'InputSide', basis: 'InputQty', rate: 300 }],
    })).toThrow(expect.objectContaining({ code: 'PRODUCTION_PRICE_ABOVE_COST' }));
  });

  it('an override below cost: the conversion credited in full, the shortfall DR variance, nothing to COGS', () => {
    // 600 x 9.000 = 5.400.000 against 6.100.000 at the computed HPP -> variance 700.000.
    const lines = productionJournalLines({ plan: r1({ hppOverride: 9000 }).journalPlan, accounts, ...names });
    expect(lines.filter((l) => ['conv', 'var', 'cogs'].includes(l.accountId))).toEqual([
      { accountId: 'conv', debit: 0, credit: 300_000, description: 'Biaya konversi dibebankan: PR-1' },
      { accountId: 'var', debit: 700_000, credit: 0, description: 'Varians produksi (HPP manual): PR-1' },
    ]);
    expect(validateJournalLines(lines).ok).toBe(true);
  });

  it('a run without a main output debits its loss to COGS after the full conversion credit', () => {
    const plan = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 100, value: 100_000 }],
      outputs: [{ unit: 'Kg', quantity: 50, unitPrice: 1500, isByProduct: true }],
      costs: [{ description: 'Konversi', costSide: 'InputSide', basis: 'InputQty', rate: 100 }],
    }).journalPlan;
    const lines = productionJournalLines({ plan, accounts, ...names });
    expect(lines.filter((l) => ['conv', 'var', 'cogs'].includes(l.accountId))).toEqual([
      { accountId: 'conv', debit: 0, credit: 10_000, description: 'Biaya konversi dibebankan: PR-1' },
      { accountId: 'cogs', debit: 35_000, credit: 0, description: 'HPP rugi produksi: PR-1' },
    ]);
    expect(validateJournalLines(lines).ok).toBe(true);
  });

  it('leaves zero-value lines out and gives no lines for a run without value', () => {
    const plan = computeProductionCosting({ inputs: [{ unit: 'Kg', quantity: 100, value: 0 }], outputs: [{ unit: 'Kg', quantity: 60, unitPrice: 0 }] }).journalPlan;
    expect(productionJournalLines({ plan, accounts, ...names })).toEqual([]);
  });
});
