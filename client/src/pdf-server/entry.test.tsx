// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { companyFromSettings, renderDoc } from './entry';

const company = companyFromSettings({ companyName: 'PT Contoh Pangan' });
const params = { startDate: '2026-01-01', endDate: '2026-03-31' };
const account = (id: string, name: string, accountNumber: string, balance: number, extra: Record<string, unknown> = {}) => (
  { id, name, accountNumber, isGroup: false, balance, children: [], kind: 'account', accountId: id, selectable: true, ...extra });

/** GET /reports/profit-loss as the server PDF path receives it: statement with a group's direct posting, plus legacy fields. */
const plBody = {
  revenue: [account('a41', 'Penjualan', '4.1', 15000000)],
  expense: [account('g5', 'Beban Pokok Penjualan', '5', 4000000, { isGroup: true })],
  totalRevenue: 15000000, totalExpense: 4000000, netProfit: 11000000,
  statement: [
    { type: 'section', key: 'REVENUE', label: 'Pendapatan Usaha', effect: 'ADD', total: 15000000, accounts: [account('a41', 'Penjualan', '4.1', 15000000)] },
    { type: 'section', key: 'COGS', label: 'Harga Pokok Penjualan', effect: 'SUBTRACT', total: 4000000, accounts: [
      account('g5', 'Beban Pokok Penjualan', '5', 4000000, { isGroup: true, selectable: false, children: [
        account('a511', 'Selisih Harga Pembelian', '5.11', 1000000),
        account('g5:direct', 'Saldo Langsung Grup', '5', 3000000, { kind: 'detail', detail: 'groupDirect', accountId: 'g5' }),
      ] }),
    ] },
    { type: 'subtotal', key: 'GROSS_PROFIT', label: 'Laba Kotor', amount: 11000000 },
    { type: 'subtotal', key: 'NET_PROFIT', label: 'Laba Bersih', amount: 11000000 },
  ],
};

describe('server PDF entry: report_profit_loss', () => {
  it('draws the statement from the route body (a group direct row included), not only header and footer', async () => {
    const full = await renderDoc('report_profit_loss', plBody, company, 'id', params);
    const empty = await renderDoc('report_profit_loss', { ...plBody, statement: [] }, company, 'id', params);
    const legacyOnly = await renderDoc('report_profit_loss', { ...plBody, statement: undefined }, company, 'id', params);
    expect(full.fileName).toBe('Laba-Rugi-2026-01-01-sd-2026-03-31.pdf');
    expect(new TextDecoder().decode(full.buffer.subarray(0, 5))).toBe('%PDF-');
    expect(full.buffer.length).toBeGreaterThan(empty.buffer.length);
    expect(full.buffer.length).toBeGreaterThan(legacyOnly.buffer.length);
  }, 60_000);
});
