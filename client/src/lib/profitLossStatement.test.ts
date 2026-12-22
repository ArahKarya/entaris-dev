import { afterAll, describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import { plPdfLabels } from './pdf/plLabel';
import { plRowLabel, plStatementRows, type PlLabels, type PlLine } from './profitLossStatement';

/** Acceptance E2-R22 shape: sales 1 bn, COGS 800 m (group 5 with a direct posting), operating 100 m, tax 25 m. */
const PL_STATEMENT: PlLine[] = [
  { type: 'section', key: 'REVENUE', label: 'Pendapatan Usaha', effect: 'ADD', total: 1000, accounts: [
    { id: 'g4', name: 'Pendapatan Operasional', accountNumber: '4', isGroup: true, balance: 1000, kind: 'account', accountId: 'g4', selectable: false, children: [
      { id: 'a41', name: 'Penjualan', accountNumber: '4.1', balance: 1000, kind: 'account', accountId: 'a41', selectable: true, children: [] },
    ] },
  ] },
  { type: 'section', key: 'COGS', label: 'Harga Pokok Penjualan', effect: 'SUBTRACT', total: 800, accounts: [
    { id: 'g5', name: 'Beban Pokok Penjualan', accountNumber: '5', isGroup: true, balance: 800, kind: 'account', accountId: 'g5', selectable: false, children: [
      { id: 'a511', name: 'Selisih Harga', accountNumber: '5.11', balance: 50, kind: 'account', accountId: 'a511', selectable: true, children: [] },
      { id: 'g5:direct', name: 'Saldo Langsung Grup', accountNumber: '5', balance: 750, kind: 'detail', detail: 'groupDirect', accountId: 'g5', selectable: true, children: [] },
    ] },
  ] },
  { type: 'subtotal', key: 'GROSS_PROFIT', label: 'Laba Kotor', amount: 200 },
  { type: 'section', key: 'OPERATING_EXPENSE', label: 'Beban Usaha', effect: 'SUBTRACT', total: 100, accounts: [
    { id: 'a61', name: 'Beban Internet', accountNumber: '6.1', balance: 100, kind: 'account', accountId: 'a61', selectable: true, children: [] },
  ] },
  { type: 'subtotal', key: 'OPERATING_PROFIT', label: 'Laba Usaha', amount: 100 },
  { type: 'section', key: 'OTHER_INCOME', label: 'Pendapatan Lain-lain', effect: 'ADD', total: 0, accounts: [] },
  { type: 'subtotal', key: 'PROFIT_BEFORE_TAX', label: 'Laba Sebelum Pajak', amount: 100 },
  { type: 'section', key: 'INCOME_TAX', label: 'Beban Pajak Penghasilan', effect: 'SUBTRACT', total: 25, accounts: [
    { id: 'a617', name: 'Beban Pajak Penghasilan', accountNumber: '6.17', balance: 25, kind: 'account', accountId: 'a617', selectable: true, children: [] },
  ] },
  { type: 'subtotal', key: 'NET_PROFIT', label: 'Laba Bersih', amount: 75 },
];

describe('plStatementRows', () => {
  afterAll(async () => {
    await i18n.changeLanguage('id');
  });

  it('flattens the statement in reading order with section totals and subtotals', () => {
    const rows = plStatementRows(PL_STATEMENT);
    expect(rows.map((r) => [r.kind, r.lineKey, r.code ?? null, r.level, r.amount])).toEqual([
      ['section', 'REVENUE', null, 0, null],
      ['group', 'REVENUE', '4', 1, 1000],
      ['item', 'REVENUE', '4.1', 2, 1000],
      ['sectionTotal', 'REVENUE', null, 0, 1000],
      ['section', 'COGS', null, 0, null],
      ['group', 'COGS', '5', 1, 800],
      ['item', 'COGS', '5.11', 2, 50],
      ['groupDirect', 'COGS', '5', 2, 750],
      ['sectionTotal', 'COGS', null, 0, 800],
      ['subtotal', 'GROSS_PROFIT', null, 0, 200],
      ['section', 'OPERATING_EXPENSE', null, 0, null],
      ['item', 'OPERATING_EXPENSE', '6.1', 1, 100],
      ['sectionTotal', 'OPERATING_EXPENSE', null, 0, 100],
      ['subtotal', 'OPERATING_PROFIT', null, 0, 100],
      ['section', 'OTHER_INCOME', null, 0, null],
      ['empty', 'OTHER_INCOME', null, 1, null],
      ['sectionTotal', 'OTHER_INCOME', null, 0, 0],
      ['subtotal', 'PROFIT_BEFORE_TAX', null, 0, 100],
      ['section', 'INCOME_TAX', null, 0, null],
      ['item', 'INCOME_TAX', '6.17', 1, 25],
      ['sectionTotal', 'INCOME_TAX', null, 0, 25],
      ['net', 'NET_PROFIT', null, 0, 75],
    ]);
  });

  it('drills into leaves and a group direct row, never into a group', () => {
    const rows = plStatementRows(PL_STATEMENT);
    const byCode = (kind: string, code: string) => rows.find((r) => r.kind === kind && r.code === code);
    expect(byCode('group', '5')?.accountId).toBeUndefined();
    expect(byCode('groupDirect', '5')?.accountId).toBe('g5');
    expect(byCode('item', '6.17')?.accountId).toBe('a617');
    expect(plStatementRows(undefined)).toEqual([]);
  });

  it('labels rows the same way in the page and the PDF namespaces, in both languages', async () => {
    const rows = plStatementRows(PL_STATEMENT);
    const pageLabels = (): PlLabels => {
      const t = i18n.getFixedT(null, 'reports');
      return {
        line: (key) => t(`profitLoss.lines.${key}`),
        sectionTotal: (section) => t('profitLoss.sectionTotal', { section }),
        empty: t('profitLoss.emptySection'),
        groupDirect: t('profitLoss.groupDirect'),
      };
    };
    await i18n.changeLanguage('id');
    expect(rows.slice(8, 10).map((r) => plRowLabel(r, pageLabels()))).toEqual(['Total Harga Pokok Penjualan', 'Laba Kotor']);
    expect(rows.slice(8, 10).map((r) => plRowLabel(r, plPdfLabels()))).toEqual(['Total Harga Pokok Penjualan', 'Laba Kotor']);
    expect(plRowLabel(rows[7], pageLabels())).toBe('Saldo Langsung Grup');
    expect(plRowLabel(rows[2], pageLabels())).toBe('Penjualan');
    await i18n.changeLanguage('en');
    expect(plRowLabel(rows[rows.length - 1], pageLabels())).toBe('Net Profit (Loss)');
    expect(plRowLabel(rows[15], plPdfLabels())).toBe('No balance');
  });
});
