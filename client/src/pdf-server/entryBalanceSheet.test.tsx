// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { companyFromSettings, renderDoc } from './entry';

const company = companyFromSettings({ companyName: 'PT Contoh Pangan' });
const params = { date: '2026-03-31' };
const tree = (id: string, name: string, balance: number, extra: Record<string, unknown> = {}) => (
  { id, name, balance, children: [], kind: 'account', accountId: id, selectable: true, ...extra });

/** Current 140 and non-current 388 assets (a group with a direct posting, depreciation), current liabilities 70. */
const groups = [
  { key: 'CURRENT_ASSET', section: 'ASSET', label: 'Aset Lancar', total: 140, accounts: [tree('a111', 'Petty Cash', 100), tree('a121', 'Piutang Usaha (Dagang)', 40)] },
  { key: 'NON_CURRENT_ASSET', section: 'ASSET', label: 'Aset Tidak Lancar', total: 388, accounts: [
    tree('g16', 'Aset Tetap', 388, { isGroup: true, selectable: false, children: [
      tree('a162', 'Gedung', 500), tree('a172', 'Akumulasi Penyusutan Gedung', -120),
      tree('g16:direct', 'Saldo Langsung Grup', 8, { kind: 'detail', detail: 'groupDirect', accountId: 'g16' }),
    ] }),
  ] },
  { key: 'CURRENT_LIABILITY', section: 'LIABILITY', label: 'Liabilitas Jangka Pendek', total: 70, accounts: [tree('l211', 'Hutang Usaha (Dagang)', 70)] },
  { key: 'NON_CURRENT_LIABILITY', section: 'LIABILITY', label: 'Liabilitas Jangka Panjang', total: 0, accounts: [] },
];

/** GET /reports/balance-sheet as the server PDF path receives it: legacy trees, totals and the groups. */
const bsBody = {
  assets: [tree('a111', 'Petty Cash', 528)],
  liabilities: [tree('l211', 'Hutang Usaha (Dagang)', 70)],
  equity: [tree('e31', 'Modal', 458)],
  totalAssets: 528, totalLiabilities: 70, totalEquity: 458,
  groups,
  meta: { asOf: '2026-03-31', currentProfitFrom: '2026-01-01', fiscalYear: null, equityMappingMissing: [], unclassified: [] },
};

describe('server PDF entry: report_balance_sheet', () => {
  it('draws the current / non-current groups with their subtotals from the route body', async () => {
    const grouped = await renderDoc('report_balance_sheet', bsBody, company, 'id', params);
    const legacy = await renderDoc('report_balance_sheet', { ...bsBody, groups: undefined }, company, 'id', params);
    expect(grouped.fileName).toBe('Neraca-2026-03-31.pdf');
    expect(new TextDecoder().decode(grouped.buffer.subarray(0, 5))).toBe('%PDF-');
    expect(grouped.buffer.length).toBeGreaterThan(legacy.buffer.length);
  }, 60_000);
});
