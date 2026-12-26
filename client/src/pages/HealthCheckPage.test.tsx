import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const check = (name: string, status: string, count: number, details: object[] = []) => ({ name, status, count, details, message: `pesan ${name}`, fixable: false });
const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import HealthCheckPage from './HealthCheckPage';

describe('HealthCheckPage (99)', () => {
  beforeAll(async () => { await i18n.loadNamespaces(['auth', 'common']); });

  it('lists problems first, counts findings beside the overall status and names the columns', async () => {
    get.mockResolvedValue({ data: { data: { status: 'error', checks: [
      check('Unbalanced Journal Entries', 'ok', 0),
      check('Inventory vs GL', 'warning', 5, [{ account: '1.4.1 Bahan Baku', gl: 10, book_value: 8, do_uninvoiced: 2, closed_year: true, brand_new_field: 1 }]),
      check('Reports Agree', 'error', 1),
    ] } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><HealthCheckPage /></QueryClientProvider>
      </MemoryRouter>,
    );
    await screen.findByText('Laporan keuangan saling cocok');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Laporan keuangan saling cocok', 'Akun persediaan vs nilai buku persediaan', 'Jurnal tidak seimbang',
    ]);
    expect(screen.getByText('1 dari 3 lolos · 6 temuan')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Lihat detail' }));
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Akun', 'Saldo Buku Besar', 'Nilai Buku Persediaan', 'Surat Jalan Belum Ditagih', 'Tahun Sudah Ditutup', 'Brand New Field',
    ]);
    expect(screen.getByRole('cell', { name: 'Ya' })).toBeInTheDocument();
  });
});
