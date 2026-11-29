import { describe, it, expect, vi } from 'vitest';
import {
  cogsAccountFor,
  salesReturnAccount,
  productionConversionAccount,
  productionDiffAccounts,
  productionVarianceAccount,
  splitProductionDiff,
} from '../systemRoleAccounts';
import { ACCOUNT_MAPPING_MISSING } from '../../../types/systemAccounts';

type MappingRow = { account: { id: string; accountNumber: string; name: string } } | null;

function fakeTx(byRole: Record<string, MappingRow>) {
  const findFirst = vi.fn(async ({ where }: { where: { role: string } }) => byRole[where.role] ?? null);
  const findUnique = vi.fn(async ({ where }: { where: { id: string } }) => ({
    id: where.id, accountNumber: where.id, name: where.id, rootType: 'EXPENSE', isGroup: false, isActive: true,
  }));
  return { tx: { systemAccountMapping: { findFirst }, account: { findUnique } } as any, findFirst };
}

const acct = (id: string, accountNumber: string) => ({ account: { id, accountNumber, name: `Acct ${accountNumber}` } });

describe('role account helpers', () => {
  it('read the account mapped to each role', async () => {
    const { tx, findFirst } = fakeTx({
      COGS: acct('a1', '5.2'),
      SALES_RETURN: acct('a2', '4.1.9'),
      PRODUCTION_CONVERSION: acct('a3', '5.12'),
      PRODUCTION_VARIANCE: acct('a4', '5.13'),
    });
    expect((await cogsAccountFor(tx)).accountNumber).toBe('5.2');
    expect((await salesReturnAccount(tx)).accountNumber).toBe('4.1.9');
    expect((await productionConversionAccount(tx)).accountNumber).toBe('5.12');
    expect((await productionVarianceAccount(tx)).accountNumber).toBe('5.13');
    expect(findFirst.mock.calls.map((c) => c[0].where.role)).toEqual(['COGS', 'SALES_RETURN', 'PRODUCTION_CONVERSION', 'PRODUCTION_VARIANCE']);
  });

  it('throw ACCOUNT_MAPPING_MISSING for an unmapped role instead of falling back', async () => {
    const { tx } = fakeTx({});
    for (const fn of [cogsAccountFor, salesReturnAccount, productionConversionAccount, productionVarianceAccount]) {
      await expect(fn(tx)).rejects.toMatchObject({ code: ACCOUNT_MAPPING_MISSING });
    }
  });
});

describe('splitProductionDiff', () => {
  it('credits the full conversion total and leaves no rest when outputs carry the whole cost', () => {
    expect(splitProductionDiff(300_000, 300_000)).toEqual({ toConversion: 300_000, toVariance: 0, toCogs: 0, loss: 0 });
  });

  it('PRD E6-R7: material 10 jt, conversion 2 jt, output 11 jt -> CR conversion 2 jt, DR variance 1 jt, nothing to COGS', () => {
    expect(splitProductionDiff(1_000_000, 2_000_000, 1_000_000)).toEqual({ toConversion: 2_000_000, toVariance: 1_000_000, toCogs: 0, loss: 0 });
  });

  it('sends a rounding rest to COGS: a credit above, a debit below', () => {
    expect(splitProductionDiff(300_000.02, 300_000)).toEqual({ toConversion: 300_000, toVariance: 0, toCogs: 0.02, loss: 0 });
    expect(splitProductionDiff(299_999.99, 300_000)).toEqual({ toConversion: 300_000, toVariance: 0, toCogs: 0, loss: 0.01 });
    expect(splitProductionDiff(0.3, 0.1).toCogs).toBe(0.2);
  });

  it('debits a loss to COGS, the conversion still credited in full', () => {
    expect(splitProductionDiff(-25_000, 0)).toEqual({ toConversion: 0, toVariance: 0, toCogs: 0, loss: 25_000 });
    expect(splitProductionDiff(-10, 5)).toEqual({ toConversion: 5, toVariance: 0, toCogs: 0, loss: 15 });
  });

  it('ignores a negative conversion total or variance', () => {
    expect(splitProductionDiff(100, -5, -1)).toEqual({ toConversion: 0, toVariance: 0, toCogs: 100, loss: 0 });
    expect(splitProductionDiff(0, 5)).toEqual({ toConversion: 5, toVariance: 0, toCogs: 0, loss: 5 });
  });
});

describe('productionDiffAccounts', () => {
  const split = (s: Partial<{ toConversion: number; toVariance: number; toCogs: number; loss: number }>) =>
    ({ toConversion: 0, toVariance: 0, toCogs: 0, loss: 0, ...s });

  it('reads only the roles whose lines are there', async () => {
    const { tx, findFirst } = fakeTx({ COGS: acct('a1', '5.2') });
    const res = await productionDiffAccounts(tx, split({ loss: 5 }));
    expect(res).toMatchObject({ conversion: null, variance: null });
    expect(res.cogs?.id).toBe('a1');
    expect(findFirst.mock.calls.map((c) => c[0].where.role)).toEqual(['COGS']);
  });

  it('needs no COGS when the conversion takes the whole difference', async () => {
    const { tx, findFirst } = fakeTx({ PRODUCTION_CONVERSION: acct('a3', '5.12') });
    const res = await productionDiffAccounts(tx, split({ toConversion: 10 }));
    expect(res).toMatchObject({ cogs: null, variance: null });
    expect(res.conversion?.id).toBe('a3');
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('needs PRODUCTION_VARIANCE for a variance and fails when it is unmapped', async () => {
    const { tx } = fakeTx({ PRODUCTION_CONVERSION: acct('a3', '5.12') });
    await expect(productionDiffAccounts(tx, split({ toConversion: 10, toVariance: 4 }))).rejects.toMatchObject({ code: ACCOUNT_MAPPING_MISSING });
  });

  it('returns every account a run with conversion, variance and rounding needs', async () => {
    const { tx } = fakeTx({ COGS: acct('a1', '5.2'), PRODUCTION_CONVERSION: acct('a3', '5.12'), PRODUCTION_VARIANCE: acct('a4', '5.13') });
    const res = await productionDiffAccounts(tx, split({ toConversion: 10, toVariance: 4, toCogs: 0.01 }));
    expect([res.cogs?.id, res.conversion?.id, res.variance?.id]).toEqual(['a1', 'a3', 'a4']);
  });
});
