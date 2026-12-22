import { afterAll, describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import { bsPdfGroupLabels } from './pdf/bsLabel';
import { bsGroupRows, hasBsGroups, unclassifiedByReason, type BsGroup, type BsGroupLabels } from './balanceSheetGroups';

const node = (id: string, name: string, accountNumber: string, balance: number, extra: Record<string, unknown> = {}) => (
  { id, name, accountNumber, isGroup: false, balance, children: [], kind: 'account' as const, accountId: id, selectable: true, ...extra });

/** Current 145 (1.1 with a direct posting, 1.2), non-current 380 (1.6 with depreciation), one unclassified; liabilities 70 + 300. */
const BS_GROUPS: BsGroup[] = [
  { key: 'CURRENT_ASSET', section: 'ASSET', label: 'Aset Lancar', total: 145, accounts: [
    node('g11', 'Kas & Bank', '1.1', 105, { isGroup: true, selectable: false, children: [
      node('a111', 'Petty Cash', '1.1.1', 100),
      node('g11:direct', 'Saldo Langsung Grup', '1.1', 5, { kind: 'detail', detail: 'groupDirect', accountId: 'g11' }),
    ] }),
    node('a121', 'Piutang Usaha (Dagang)', '1.2.1', 40),
  ] },
  { key: 'NON_CURRENT_ASSET', section: 'ASSET', label: 'Aset Tidak Lancar', total: 380, accounts: [
    node('g16', 'Aset Tetap', '1.6', 380, { isGroup: true, selectable: false, children: [node('a162', 'Gedung', '1.6.2', 500), node('a172', 'Akumulasi Penyusutan Gedung', '1.7.2', -120)] }),
  ] },
  { key: 'UNCLASSIFIED_ASSET', section: 'ASSET', label: 'Aset Belum Diklasifikasi', total: 3, accounts: [node('l29', 'Titipan', '2.9', 3, { rootTypeMismatch: true })] },
  { key: 'CURRENT_LIABILITY', section: 'LIABILITY', label: 'Liabilitas Jangka Pendek', total: 70, accounts: [node('l211', 'Hutang Usaha (Dagang)', '2.1.1', 70)] },
  { key: 'NON_CURRENT_LIABILITY', section: 'LIABILITY', label: 'Liabilitas Jangka Panjang', total: 0, accounts: [] },
];

const labels: BsGroupLabels = {
  group: (key) => `G:${key}`,
  total: (group) => `Total ${group}`,
  empty: '(kosong)',
  node: (n) => (n.kind === 'detail' ? 'Langsung' : n.name),
};

afterAll(async () => {
  await i18n.changeLanguage('id');
});

describe('bsGroupRows', () => {
  it('gives per group a heading, the account tree and a subtotal, for one side only', () => {
    const rows = bsGroupRows(BS_GROUPS, 'ASSET', labels);
    expect(rows.map((r) => [r.kind, r.label, r.level, r.amount])).toEqual([
      ['heading', 'G:CURRENT_ASSET', 0, null],
      ['group', 'Kas & Bank', 1, 105],
      ['item', 'Petty Cash', 2, 100],
      ['item', 'Langsung', 2, 5],
      ['item', 'Piutang Usaha (Dagang)', 1, 40],
      ['total', 'Total G:CURRENT_ASSET', 0, 145],
      ['heading', 'G:NON_CURRENT_ASSET', 0, null],
      ['group', 'Aset Tetap', 1, 380],
      ['item', 'Gedung', 2, 500],
      ['item', 'Akumulasi Penyusutan Gedung', 2, -120],
      ['total', 'Total G:NON_CURRENT_ASSET', 0, 380],
      ['heading', 'G:UNCLASSIFIED_ASSET', 0, null],
      ['item', 'Titipan', 1, 3],
      ['total', 'Total G:UNCLASSIFIED_ASSET', 0, 3],
    ]);
    // A group's direct posting opens the group's ledger; group rows do not drill down.
    expect(rows.find((r) => r.label === 'Langsung')?.accountId).toBe('g11');
    expect(rows.find((r) => r.label === 'Kas & Bank')?.accountId).toBeUndefined();
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it('an empty group shows a note between its heading and a zero subtotal', () => {
    const rows = bsGroupRows(BS_GROUPS, 'LIABILITY', labels);
    expect(rows.slice(3).map((r) => [r.kind, r.label, r.amount])).toEqual([
      ['heading', 'G:NON_CURRENT_LIABILITY', null], ['empty', '(kosong)', null], ['total', 'Total G:NON_CURRENT_LIABILITY', 0],
    ]);
  });

  it('tells a response with groups from one without', () => {
    expect(hasBsGroups(BS_GROUPS)).toBe(true);
    expect(hasBsGroups(undefined)).toBe(false);
    expect(hasBsGroups([])).toBe(false);
  });

  it('PDF labels print both subtotals in the printing language', async () => {
    await i18n.changeLanguage('id');
    const id = bsGroupRows(BS_GROUPS, 'ASSET', bsPdfGroupLabels()).filter((r) => r.kind === 'total').map((r) => [r.label, r.amount]);
    expect(id.slice(0, 2)).toEqual([['Total Aset Lancar', 145], ['Total Aset Tidak Lancar', 380]]);
    expect(bsGroupRows(BS_GROUPS, 'ASSET', bsPdfGroupLabels()).find((r) => r.code === '2.9')?.label).toBe('Titipan (jenis akun berbeda dari grupnya)');
    await i18n.changeLanguage('en');
    const en = bsGroupRows(BS_GROUPS, 'LIABILITY', bsPdfGroupLabels()).filter((r) => r.kind === 'total').map((r) => r.label);
    expect(en).toEqual(['Total Current Liabilities', 'Total Non-Current Liabilities']);
    expect(bsGroupRows(BS_GROUPS, 'ASSET', bsPdfGroupLabels()).find((r) => r.code === '1.1' && r.kind === 'item')?.label).toBe('Posted directly to the group');
  });
});

describe('unclassifiedByReason', () => {
  it('splits the unclassified accounts into a missing group and a parent of another root type', () => {
    expect(unclassifiedByReason([
      { id: 'a19', accountNumber: '1.9', name: 'Suspense', rootType: 'ASSET', balance: 7, reason: 'noGroup' },
      { id: 'l29', accountNumber: '2.9', name: 'Titipan', rootType: 'LIABILITY', balance: 3, reason: 'rootTypeMismatch' },
      { id: 'a18', accountNumber: '1.8', name: 'Lama', rootType: 'ASSET', balance: 1 },
    ])).toEqual({ noGroup: ['1.9 Suspense', '1.8 Lama'], rootTypeMismatch: ['2.9 Titipan'] });
    expect(unclassifiedByReason(undefined)).toEqual({ noGroup: [], rootTypeMismatch: [] });
  });
});
