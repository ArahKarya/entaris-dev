import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const vat = { ppnKeluaran: 183_920, ppnMasukan: 528_000, pph: null, net: -344_080 };
vi.mock('@/lib/api', () => ({ default: { get: vi.fn(async () => ({ data: { months: [{ month: '2026-11', ...vat }], totals: vat } })) } }));

import TaxReport from './TaxReport';

const show = () => render(
  <MemoryRouter>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TaxReport />
    </QueryClientProvider>
  </MemoryRouter>,
);

describe('TaxReport: PPh (S14 #8)', () => {
  beforeAll(async () => { await i18n.loadNamespaces('reports'); });

  it.each([['id', 'PPh belum dihitung'], ['en', 'PPh not calculated']])('%s: says PPh is not calculated instead of Rp 0', async (lang, text) => {
    await i18n.changeLanguage(lang);
    show();
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'PPh' })).toBeNull();
    expect(screen.queryByText(/^Rp\s*0$/)).toBeNull();
    await i18n.changeLanguage('id');
  });
});
