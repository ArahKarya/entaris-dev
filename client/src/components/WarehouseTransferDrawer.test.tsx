import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get } }));
vi.mock('../lib/pdf/useCompanyPDF', () => ({ useCompanyPDF: () => ({ name: 'PT' }) }));
vi.mock('@react-pdf/renderer', async (orig) => ({ ...(await orig<object>()), PDFDownloadLink: () => null }));

import WarehouseTransferDrawer from './WarehouseTransferDrawer';

describe('WarehouseTransferDrawer', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('id');
    get.mockResolvedValue({
      data: {
        transferNumber: 'ST-1', status: 'Submitted', date: '2026-12-01',
        items: [{ id: 'l1', quantity: '150.5', item: { code: 'BRS', name: 'Beras', unit: 'Kg' }, description: 'rak depan' }],
      },
    });
    render(
      <QueryClientProvider client={new QueryClient()}><WarehouseTransferDrawer transferId="t1" onClose={vi.fn()} /></QueryClientProvider>,
    );
    await screen.findByText('ST-1');
  });

  it('has the same status as the list: the stock has already moved (93)', () => {
    expect(screen.getByText('Diposting')).toBeInTheDocument();
    expect(screen.queryByText('Diajukan')).not.toBeInTheDocument();
  });

  it('keeps the quantity with its unit next to the name on a phone, the rest under the name (37)', () => {
    const cells = within(screen.getByText('150,5', { exact: false }).closest('tr')!).getAllByRole('cell');
    const phone = cells.filter((c) => !/(^| )hidden( |$)/.test(c.className));
    expect(phone).toHaveLength(2);
    expect(phone[0]).toHaveTextContent('BerasBRSrak depan');
    expect(phone[1]).toHaveTextContent('150,5 Kg');
  });
});
