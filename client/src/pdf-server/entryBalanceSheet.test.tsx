// @vitest-environment node
import React from 'react';
import { Text } from '@react-pdf/renderer';
import { describe, expect, it } from 'vitest';
import i18n from '../i18n';
import { BalanceSheetPDF } from '../lib/pdf/ReportPDF';
import { pdfRp } from '../lib/pdf/pdfFormat';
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

type Props = { children?: React.ReactNode };

/** The printed lines of a PDF element: per View, the strings of its direct Text children (function components expanded). */
function printedRows(root: React.ReactNode): string[][] {
  const rows: string[][] = [];
  const textOf = (el: React.ReactElement<Props>) =>
    React.Children.toArray(el.props.children).filter((c) => typeof c === 'string' || typeof c === 'number').join('');
  const visit = (node: React.ReactNode): void => {
    if (!React.isValidElement<Props>(node)) {
      if (Array.isArray(node)) node.forEach(visit);
      return;
    }
    if (typeof node.type === 'function') return visit((node.type as (p: unknown) => React.ReactNode)(node.props));
    const kids = React.Children.toArray(node.props.children);
    const texts = kids.filter((k): k is React.ReactElement<Props> => React.isValidElement(k) && (k.type as unknown) === Text).map(textOf);
    if (texts.length > 0 && (node.type as unknown) !== Text) rows.push(texts);
    kids.forEach(visit);
  };
  visit(root);
  return rows;
}

describe('BalanceSheetPDF: current / non-current group rows', () => {
  it('prints each group heading, its accounts and its subtotal with the group total', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces(['pdf']);
    // The route body as the server bundle passes it (entry.tsx spreads the same fields).
    const body = bsBody as unknown as Omit<React.ComponentProps<typeof BalanceSheetPDF>, 'company' | 'asOf'>;
    const rows = printedRows(<BalanceSheetPDF {...body} company={{ name: 'PT Contoh Pangan' }} asOf="2026-03-31" />);
    const at = (row: string[]) => rows.findIndex((r) => JSON.stringify(r) === JSON.stringify(row));
    const order = [
      ['Aset Lancar'], ['Petty Cash', pdfRp(100)], ['Piutang Usaha (Dagang)', pdfRp(40)], ['Total Aset Lancar', pdfRp(140)],
      ['Aset Tidak Lancar'], ['Aset Tetap', pdfRp(388)], ['Gedung', pdfRp(500)], ['Akumulasi Penyusutan Gedung', pdfRp(-120)],
      ['Saldo langsung grup', pdfRp(8)], ['Total Aset Tidak Lancar', pdfRp(388)],
      ['Liabilitas Jangka Pendek'], ['Hutang Usaha (Dagang)', pdfRp(70)], ['Total Liabilitas Jangka Pendek', pdfRp(70)],
      ['Liabilitas Jangka Panjang'], ['Tidak ada saldo'], ['Total Liabilitas Jangka Panjang', pdfRp(0)],
    ];
    const positions = order.map(at);
    for (const [i, row] of order.entries()) expect(positions[i], `${row.join(' | ')} in ${JSON.stringify(rows)}`).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // The plain legacy tree is not printed next to the groups.
    expect(at(['Petty Cash', pdfRp(528)])).toBe(-1);
  });
});
