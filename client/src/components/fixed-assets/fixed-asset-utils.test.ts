import { describe, expect, it } from 'vitest';
import {
  checkImportSource,
  csvAmount,
  EXPORT_COLUMNS,
  escapeCsv,
  groupPreviewByCategory,
  importTemplateCsv,
  monthLabel,
  parseFixedAssetImport,
  previousMonth,
  splitCsvLine,
  toFixedAssetCsv,
  toImportPayload,
} from './fixed-asset-utils';
import type { FixedAssetRow } from './types';
import type { RoleAccounts } from './useRoleAccounts';

const roles: RoleAccounts = {
  asset: [{ id: 'a-16', accountNumber: '1.6.3', name: 'Kendaraan' }],
  accumulated: [{ id: 'a-17', accountNumber: '1.7.2', name: 'Akm Kendaraan' }],
  expense: [{ id: 'a-6', accountNumber: '6.22', name: 'Beban Penyusutan Kendaraan' }],
};

const asset = (patch: Partial<FixedAssetRow> = {}): FixedAssetRow => ({
  id: 'fa1',
  assetNumber: 'FA-0001',
  name: 'Toyota "Hilux", B 1',
  category: 'Kendaraan',
  description: null,
  acquisitionDate: '2026-02-15T00:00:00.000Z',
  acquisitionCost: '485000000',
  usefulLifeMonths: 96,
  salvageValue: '50000000',
  depreciationMethod: 'straight_line',
  accumulatedDepreciation: '4531250.5',
  bookValue: '480468749.5',
  status: 'Active',
  acquisitionSource: 'NEW_JOURNAL',
  assetAccount: { accountNumber: '1.6.3', name: 'Kendaraan' },
  depreciationAccount: { accountNumber: '6.22', name: 'Beban Penyusutan Kendaraan' },
  accumulatedDepAccount: { accountNumber: '1.7.2', name: 'Akm Kendaraan' },
  ...patch,
});

describe('CSV export', () => {
  it('escapes commas, quotes and newlines', () => {
    expect(escapeCsv('plain')).toBe('plain');
    expect(escapeCsv('a,b')).toBe('"a,b"');
    expect(escapeCsv('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsv(null)).toBe('');
  });

  it('keeps the legacy columns and converts decimals to numbers', () => {
    const csv = toFixedAssetCsv([asset()]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const [header, row] = csv.slice(1).split('\n');
    expect(header).toBe(EXPORT_COLUMNS.join(','));
    expect(row).toBe(
      'FA-0001,"Toyota ""Hilux"", B 1",Kendaraan,,2026-02-15,485000000,96,50000000,4531250.5,480468749.5,Active,1.6.3 Kendaraan,6.22 Beban Penyusutan Kendaraan,1.7.2 Akm Kendaraan,NEW_JOURNAL',
    );
  });

  it('leaves the depreciation accounts of land empty', () => {
    const csv = toFixedAssetCsv([asset({ depreciationMethod: 'none', depreciationAccount: null, accumulatedDepAccount: null })]);
    expect(csv.split('\n')[1]).toMatch(/,Active,1\.6\.3 Kendaraan,,,NEW_JOURNAL$/);
  });

  it('builds the import template from real account ids', () => {
    const tpl = importTemplateCsv(roles);
    expect(tpl).toContain(',a-16,a-6,a-17,straight_line,,,');
    expect(importTemplateCsv({ asset: [], accumulated: [], expense: [] })).toContain('<uuid-akun-aset>');
  });
});

describe('CSV import', () => {
  const header =
    'name,category,description,acquisition_date,acquisition_cost,useful_life_months,salvage_value,asset_account_id,depreciation_account_id,accumulated_dep_account_id';

  it('splits quoted cells', () => {
    expect(splitCsvLine('a,"b, c","d ""e"""')).toEqual(['a', 'b, c', 'd "e"']);
  });

  it('parses valid rows and labels the accounts', () => {
    const res = parseFixedAssetImport(`\uFEFF${header}\nHilux,Kendaraan,,2026-01-15,1000,12,0,a-16,a-6,a-17\n`, roles);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      name: 'Hilux',
      acquisitionCost: 1000,
      usefulLifeMonths: 12,
      salvageValue: 0,
      description: null,
      assetAccountLabel: '1.6.3 Kendaraan',
    });
    expect(res.rows[0].error).toBeUndefined();
    expect(toImportPayload(res.rows).assets[0]).not.toHaveProperty('assetAccountLabel');
  });

  it('a file from before the opening columns stays readable; only as an opening balance is the figure missing', () => {
    const res = parseFixedAssetImport(`${header}\nHilux,Kendaraan,,2026-01-15,1000,12,0,a-16,a-6,a-17`, roles);
    if (!res.ok) throw new Error(res.error);
    expect(checkImportSource(res.rows, 'NEW_JOURNAL')[0].error).toBeUndefined();
    expect(checkImportSource(res.rows, 'OPENING')[0].error).toBe('Baris 2: opening_accumulated kosong');
    expect(Object.keys(toImportPayload(res.rows).assets[0])).not.toEqual(expect.arrayContaining(['openingAccumulated']));
  });

  it('reads the opening figures, closed months and land without depreciation', () => {
    const res = parseFixedAssetImport(
      `${header},depreciation_method,opening_accumulated,remaining_months,closed_months\n` +
        'Hilux,Kendaraan,,2026-01-15,1000,12,0,a-16,a-6,a-17,,400,6,IN_OPENING\nKavling,Tanah,,2026-01-15,1000,,,a-16,,,none,,,\nTruk,Kendaraan,,2026-01-15,1000,12,0,a-16,a-6,a-17,,500.000,x,NANTI',
      roles,
    );
    if (!res.ok) throw new Error(res.error);
    const [hilux, land] = toImportPayload(res.rows).assets;
    expect(hilux).toMatchObject({ openingAccumulated: 400, remainingMonths: 6, closedMonths: 'IN_OPENING' });
    expect(checkImportSource(res.rows, 'OPENING')[1].error).toBeUndefined();
    expect(land).toEqual({
      name: 'Kavling', category: 'Tanah', description: null, acquisitionDate: '2026-01-15', acquisitionCost: 1000, depreciationMethod: 'none', assetAccountId: 'a-16',
    });
    expect(res.rows[2].error).toBe('Baris 4: opening_accumulated tidak valid; remaining_months tidak valid; closed_months tidak valid');
  });

  it('refuses an amount with thousands separators instead of reading 500.000 as 500', () => {
    expect([csvAmount('500000'), csvAmount('500000.5'), csvAmount('')]).toEqual([500_000, 500_000.5, null]);
    expect(['500.000', '1.500.000', '500,5', '-1'].map(csvAmount)).toEqual([NaN, NaN, NaN, NaN]);
  });

  it('flags invalid rows with their line number', () => {
    const res = parseFixedAssetImport(`${header}\n,Kendaraan,,2026-01-15,0,12,0,x,a-6,a-17`, roles);
    expect(res.ok && res.rows[0].error).toBe(
      'Baris 2: name kosong; acquisition_cost tidak valid; asset_account_id bukan akun yang dipetakan ke perannya di Akun Sistem',
    );
  });

  it('rejects empty files and missing columns', () => {
    expect(parseFixedAssetImport(header, roles)).toEqual({ ok: false, error: 'CSV kosong atau hanya berisi header.' });
    const res = parseFixedAssetImport('name,category\nA,B', roles);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/^Kolom wajib hilang: acquisition_date/);
  });
});

describe('depreciation run helpers', () => {
  it('defaults to the previous month, across the year boundary', () => {
    expect(previousMonth(new Date(2026, 9, 4))).toBe('2026-09');
    expect(previousMonth(new Date(2026, 0, 31))).toBe('2025-12');
  });

  it('labels a month in Indonesian', () => {
    expect(monthLabel('2026-09')).toBe('September 2026');
    expect(monthLabel('2026-13')).toBe('2026-13');
  });

  it('groups the preview by category', () => {
    expect(
      groupPreviewByCategory([
        { category: 'Mesin', amount: 100 },
        { category: 'Gedung', amount: 50 },
        { category: 'Mesin', amount: 25.5 },
      ]),
    ).toEqual([
      { category: 'Mesin', count: 2, total: 125.5 },
      { category: 'Gedung', count: 1, total: 50 },
    ]);
  });
});
