import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BusinessError } from '../../../utils/errors';

const mocks = vi.hoisted(() => ({ findArSubledgerDiffs: vi.fn(), findCustomerDepositDiffs: vi.fn(), findCustomerDepositCounterDiffs: vi.fn() }));
vi.mock('../../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../../services/ledger/arSubledgerCheck', () => mocks);

import { Prisma } from '@prisma/client';
import { checkArSubledgerVsGl, checkCustomerDepositCounter, checkCustomerDepositVsGl } from '../arChecks';

const AMBIGUOUS = 'Akun 1.2.1 Piutang Usaha dipetakan ke dua peran pihak (Piutang Usaha dan Uang Muka Customer). Perbaiki pemetaan di Pengaturan > Akun Sistem.';

beforeEach(() => vi.clearAllMocks());

describe('AR subledger health checks and an ambiguous party role mapping', () => {
  it('report the mapping as an error result instead of failing the whole health check', async () => {
    mocks.findArSubledgerDiffs.mockRejectedValue(new BusinessError(AMBIGUOUS, 'PARTY_ROLE_AMBIGUOUS'));
    mocks.findCustomerDepositDiffs.mockRejectedValue(new BusinessError(AMBIGUOUS, 'PARTY_ROLE_AMBIGUOUS'));
    expect(await checkArSubledgerVsGl()).toEqual({
      name: 'AR vs Subledger', status: 'error', message: AMBIGUOUS, count: 1, details: [], fixable: false,
    });
    expect(await checkCustomerDepositVsGl()).toMatchObject({ name: 'Customer Deposit vs Subledger', status: 'error', message: AMBIGUOUS });
  });

  it('let any other error through', async () => {
    mocks.findArSubledgerDiffs.mockRejectedValue(new Error('db down'));
    await expect(checkArSubledgerVsGl()).rejects.toThrow('db down');
  });
});

describe('Customer deposit counter health check (PR-8.D4)', () => {
  const row = (name: string, stored: number, expected: number) => ({
    partyId: `p-${name}`, partyName: name, partyType: 'Customer',
    stored: new Prisma.Decimal(stored), expected: new Prisma.Decimal(expected), difference: new Prisma.Decimal(stored - expected),
  });

  it('is ok without a difference', async () => {
    mocks.findCustomerDepositCounterDiffs.mockResolvedValue([]);
    expect(await checkCustomerDepositCounter()).toMatchObject({ name: 'Customer Deposit Counter', status: 'ok', count: 0, details: [] });
  });

  it('warns with the stored balance, what is left and the difference per Customer', async () => {
    mocks.findCustomerDepositCounterDiffs.mockResolvedValue([row('PT A', 2_000_000, 300_000), row('PT B', 0, 40)]);
    expect(await checkCustomerDepositCounter()).toEqual({
      name: 'Customer Deposit Counter',
      status: 'warning',
      message: '2 Customer: saldo uang muka tersimpan berbeda dengan sisa uang muka',
      count: 2,
      details: [
        { party_name: 'PT A', party_type: 'Customer', deposit_balance: 2_000_000, subledger: 300_000, difference: 1_700_000 },
        { party_name: 'PT B', party_type: 'Customer', deposit_balance: 0, subledger: 40, difference: -40 },
      ],
      fixable: false,
    });
  });
});
