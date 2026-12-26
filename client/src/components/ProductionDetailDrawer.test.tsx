// The run detail writes the share of an output line as the summary writes the yield (86).
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get } }));
vi.mock('./PDFDownloadButton', () => ({ default: () => null }));
vi.mock('../lib/pdf/ProductionRunPDF', () => ({ default: () => null }));
vi.mock('../lib/pdf/useCompanyPDF', () => ({ useCompanyPDF: () => null }));
vi.mock('./production/run-pdf-props', () => ({ buildPdfProps: () => ({}) }));
vi.mock('@/hooks/usePendingApproval', () => ({ usePendingApproval: () => null }));

import ProductionDetailDrawer from './ProductionDetailDrawer';

it('prints both percentages with a comma', async () => {
  const item = (id: string, name: string) => ({ id, name, code: id, unit: 'kg' });
  get.mockResolvedValue({ data: {
    id: 'r1', runNumber: 'PR-202612-0007', date: '2026-12-07T00:00:00.000Z', yieldPct: '40', isCancelled: false,
    items: [
      { id: 'l1', lineType: 'Input', quantity: '1000', item: item('BB', 'Sekam') },
      { id: 'l2', lineType: 'Output', quantity: '400', unitPrice: '100', item: item('FG', 'Pellet') },
    ],
  } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><MemoryRouter><ProductionDetailDrawer runId="r1" onClose={vi.fn()} /></MemoryRouter></QueryClientProvider>);
  expect(await screen.findAllByText('40,0%')).toHaveLength(2);
  expect(screen.queryByText('40.0%')).toBeNull();
});
