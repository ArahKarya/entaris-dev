// Status and detail mapping of the fixed asset health checks (E8-R1, E8-R4, PR-10.A9): warnings with at
// most 20 detail rows, asked as of the business day of `now`; unconfirmed old assets and
// assets disposed of without a journal are only named.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

const mocks = vi.hoisted(() => ({ diffs: vi.fn(), orphans: vi.fn(), unconfirmed: vi.fn(), register: vi.fn() }));
vi.mock('../../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../../services/assets/fixedAssetRegisterCheck', () => ({
  findFixedAssetRegisterDiffs: mocks.diffs, findOrphanDepreciationJournals: mocks.orphans, countUnconfirmedLegacyAssets: mocks.unconfirmed,
}));
vi.mock('../../../services/assets/assetRegisterAsOf', () => ({ assetRegisterAsOf: mocks.register }));

import { translateMessage } from '../../../i18n/translateMessage';
import { checkDepreciationJournals, checkFixedAssetDrift, checkFixedAssetsVsGl } from '../assetChecks';

const D = (n: number) => new Prisma.Decimal(n);
/** 01:00 WIB on 1 March, still 28 February in UTC. */
const NOW = new Date('2453-02-28T18:00:00Z');
const row = (note?: string) => ({ accountId: 'a', accountNumber: '1.6.4', name: 'Mesin', gl: D(100), register: D(0), difference: D(100), ...(note ? { note } : {}) });
const disposed = (n: number) => Array.from({ length: n }, (_, i) => ({ assetNumber: `FA-${i + 1}`, cost: D(100_000_000), accumulated: D(60_000_000.5) }));
const register = (legacyDisposed: unknown[] = []) => ({ accounts: [], legacyDisposed, accumDrift: [] });

beforeEach(() => {
  mocks.diffs.mockReset().mockResolvedValue([]);
  mocks.orphans.mockReset().mockResolvedValue([]);
  mocks.unconfirmed.mockReset().mockResolvedValue(0);
  mocks.register.mockReset().mockResolvedValue(register());
});

describe('fixed asset health checks', () => {
  it('are ok without findings, and unconfirmed old assets alone are none', async () => {
    mocks.unconfirmed.mockResolvedValue(3);
    const gl = await checkFixedAssetsVsGl(NOW);
    expect(gl).toMatchObject({ name: 'Fixed Assets vs GL', status: 'ok', count: 0, details: [], fixable: false });
    expect(gl.message).toContain('3 aset lama belum dipastikan');
    expect(mocks.diffs.mock.calls[0][1]).toEqual({ asOf: '2453-03-01' });
    expect(await checkDepreciationJournals()).toMatchObject({ name: 'Depreciation Journals', status: 'ok', count: 0, details: [] });
    expect(await checkFixedAssetDrift(NOW)).toMatchObject({ name: 'Fixed Asset Accumulated Drift', status: 'ok', count: 0, details: [] });
  });

  it('name every asset disposed of without a journal, also when no account differs', async () => {
    mocks.register.mockResolvedValue(register(disposed(1)));
    const one = await checkFixedAssetsVsGl(NOW);
    expect(one).toMatchObject({ status: 'ok', count: 0, details: [] });
    expect(one.message).toMatch(/; 1 aset lama dilepas tanpa jurnal \(harga perolehan Rp 100\.000\.000, akumulasi Rp 60\.000\.000,5\): FA-1$/);
    expect(mocks.register.mock.calls[0][1]).toBe('2453-03-01');

    mocks.register.mockResolvedValue(register(disposed(6)));
    expect((await checkFixedAssetsVsGl(NOW)).message).toMatch(/; 6 aset lama .* FA-1, FA-2, FA-3, FA-4, FA-5, \.\.\.$/);
  });

  it('give every register row the same columns, the note null when there is none', async () => {
    mocks.diffs.mockResolvedValue([row('legacyDisposed'), row()]);
    const res = await checkFixedAssetsVsGl(NOW);
    const detail = { account_number: '1.6.4', account_name: 'Mesin', gl: 100, register: 0, difference: 100 };
    expect(res).toMatchObject({ status: 'warning', count: 2 });
    expect(res.details).toEqual([{ ...detail, note: 'legacyDisposed' }, { ...detail, note: null }]);
  });

  it('show at most 20 rows and count them all', async () => {
    mocks.orphans.mockResolvedValue(Array.from({ length: 25 }, (_, i) => ({ journalId: `${i}`, entryNumber: `DEP-${i}`, day: '2453-01-01', narration: null, amount: D(1) })));
    const res = await checkDepreciationJournals();
    expect(res).toMatchObject({ status: 'warning', count: 25 });
    expect(res.details).toHaveLength(20);
    expect(res.details?.[0]).toEqual({ journal_number: 'DEP-0', date: '2453-01-01', narration: null, amount: 1 });
  });

  it('have an English translation for every message', async () => {
    const messages: string[] = [];
    for (const [rows, unconfirmed, old] of [[[], 0, 0], [[], 2, 0], [[], 0, 1], [[], 2, 1], [[row()], 0, 0], [[row()], 2, 0], [[row()], 0, 1], [[row()], 2, 1]] as const) {
      mocks.diffs.mockResolvedValue(rows);
      mocks.unconfirmed.mockResolvedValue(unconfirmed);
      mocks.register.mockResolvedValue(register(disposed(old)));
      messages.push((await checkFixedAssetsVsGl(NOW)).message);
    }
    expect(translateMessage(messages[7], 'en')).toBe(
      '1 differences between the fixed asset or accumulated depreciation balances in the General Ledger and the asset register; '
      + '2 old assets not confirmed yet; 1 old assets disposed of without a journal (cost Rp 100.000.000, accumulated depreciation Rp 60.000.000,5): FA-1',
    );
    messages.push((await checkDepreciationJournals()).message, (await checkFixedAssetDrift(NOW)).message);
    mocks.orphans.mockResolvedValue([{ journalId: 'j', entryNumber: 'DEP-1', day: '2453-01-01', narration: null, amount: D(1) }]);
    mocks.register.mockResolvedValue({ accounts: [], legacyDisposed: [], accumDrift: [{ assetNumber: 'FA-1', name: 'Mesin', stored: D(2), expected: D(1), difference: D(1) }] });
    messages.push((await checkDepreciationJournals()).message, (await checkFixedAssetDrift(NOW)).message);
    for (const message of messages) {
      const english = translateMessage(message, 'en');
      expect(english, message).toMatch(/asset/);
      expect(english).not.toMatch(/\b(aset|dan|jurnal)\b/);
    }
  });
});
