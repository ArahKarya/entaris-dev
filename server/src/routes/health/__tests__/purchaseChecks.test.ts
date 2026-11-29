import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../../../utils/errors';

const mocks = vi.hoisted(() => ({
  findAccruedPayableDiffs: vi.fn(),
  findVendorDepositDiffs: vi.fn(),
  findVendorDepositCounterDiffs: vi.fn(),
}));
vi.mock('../../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../../services/purchasing/purchaseSubledgerCheck', () => mocks);

import { checkAccruedPayableVsReceipts, checkVendorDepositVsPayments } from '../purchaseChecks';

const D = (v: number) => new Prisma.Decimal(v);
const glRow = (partyId: string | null, gl: number, subledger: number) => ({
  partyId, partyName: partyId ? `Supplier ${partyId}` : null, partyType: partyId ? 'Supplier' : null,
  gl: D(gl), subledger: D(subledger), difference: D(gl - subledger),
});
const counterRow = (partyId: string, stored: number, expected: number) => ({
  partyId, partyName: `Supplier ${partyId}`, partyType: 'Supplier',
  stored: D(stored), expected: D(expected), difference: D(stored - expected),
});

const AMBIGUOUS = 'Akun 1.3 Uang Muka Pembelian dipetakan ke dua peran pihak (Hutang Usaha dan Uang Muka Pembelian). Perbaiki pemetaan di Pengaturan > Akun Sistem.';

beforeEach(() => vi.clearAllMocks());

describe('Hutang Belum Ditagih vs STT per Supplier (Accrued Payable vs Receipts)', () => {
  it('is ok without differences', async () => {
    mocks.findAccruedPayableDiffs.mockResolvedValue([]);
    expect(await checkAccruedPayableVsReceipts()).toMatchObject({
      name: 'Accrued Payable vs Receipts', status: 'ok', count: 0, details: [], fixable: false,
    });
  });

  it('warns (never errors) per Supplier and labels the bucket without a party', async () => {
    mocks.findAccruedPayableDiffs.mockResolvedValue([glRow('A', 1_000_000, 0), glRow(null, 500, 0)]);
    const result = await checkAccruedPayableVsReceipts({ partyIds: ['A'] });
    expect(mocks.findAccruedPayableDiffs).toHaveBeenCalledWith({}, { partyIds: ['A'] });
    expect(result).toMatchObject({ status: 'warning', count: 2, fixable: false });
    expect(result.message).toContain('2 Supplier');
    expect(result.details).toEqual([
      { party_name: 'Supplier A', party_type: 'Supplier', gl: 1_000_000, subledger: 0, difference: 1_000_000 },
      { party_name: '(tanpa Supplier)', party_type: null, gl: 500, subledger: 0, difference: 500 },
    ]);
  });
});

describe('Uang Muka Pembelian vs sisa uang muka per Supplier (Vendor Deposit vs Subledger)', () => {
  it('is ok when the ledger and the stored balance both match', async () => {
    mocks.findVendorDepositDiffs.mockResolvedValue([]);
    mocks.findVendorDepositCounterDiffs.mockResolvedValue([]);
    expect(await checkVendorDepositVsPayments()).toMatchObject({ name: 'Vendor Deposit vs Subledger', status: 'ok', count: 0 });
  });

  it('merges the ledger and the stored balance differences into one row per Supplier, largest first', async () => {
    mocks.findVendorDepositDiffs.mockResolvedValue([glRow('A', 300, 100), glRow('B', 150, 100)]);
    mocks.findVendorDepositCounterDiffs.mockResolvedValue([counterRow('B', 900, 100), counterRow('C', 0, 40)]);
    const result = await checkVendorDepositVsPayments();
    expect(result).toMatchObject({ status: 'warning', count: 3, fixable: false });
    expect(result.details).toEqual([
      { party_name: 'Supplier B', party_type: 'Supplier', gl: 150, deposit_balance: 900, subledger: 100, gl_difference: 50, counter_difference: 800 },
      { party_name: 'Supplier A', party_type: 'Supplier', gl: 300, deposit_balance: null, subledger: 100, gl_difference: 200, counter_difference: 0 },
      { party_name: 'Supplier C', party_type: 'Supplier', gl: null, deposit_balance: 0, subledger: 40, gl_difference: 0, counter_difference: -40 },
    ]);
  });

  it('reports an ambiguous deposit mapping as its own error result', async () => {
    mocks.findVendorDepositDiffs.mockRejectedValue(new BusinessError(AMBIGUOUS, 'PARTY_ROLE_AMBIGUOUS'));
    expect(await checkVendorDepositVsPayments()).toEqual({
      name: 'Vendor Deposit vs Subledger', status: 'error', message: AMBIGUOUS, count: 1, details: [], fixable: false,
    });
    expect(mocks.findVendorDepositCounterDiffs).not.toHaveBeenCalled();
  });

  it('lets any other error through', async () => {
    mocks.findVendorDepositDiffs.mockRejectedValue(new Error('db down'));
    await expect(checkVendorDepositVsPayments()).rejects.toThrow('db down');
  });
});
