// Audit 25 on real screens: a page that is not a dialog asks before its input is lost, and only then.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, Route, Routes } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn(), delete: vi.fn(), defaults: {} } }));

import appSource from '../App.tsx?raw';
import { PaymentRequestForm } from '@/pages/PaymentRequestForm';
import { StockOpnameCountForm } from '@/components/stock-opname/StockOpnameCountForm';
import { SaveBar } from '@/components/settings/SaveBar';
import { AppRouter } from './UnsavedChangesGate';

const SLOW = 30_000;
const QUESTION = 'Buang perubahan?';
const WAREHOUSES = [{ id: 'wh-1', code: 'GU', name: 'Gudang Utama', isDefault: true }, { id: 'wh-2', code: 'GB', name: 'Gudang Barat', isDefault: false }];

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  window.history.replaceState(null, '', '/form');
  post.mockReset();
  get.mockReset().mockImplementation(async (url: string) => {
    if (url.startsWith('/warehouses')) return { data: { data: WAREHOUSES } };
    if (url === '/stock-opname/system-stock') return { data: { warehouseId: 'wh-1', items: [{ itemId: 'i-1', code: 'GKP', name: 'Gabah', unit: 'Kg', systemStock: 100 }] } };
    if (url === '/payment-requests/meta') return { data: { me: { id: 'u-1', fullName: 'Staff', supervisor: null }, lastPayee: null, openAdvances: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, oldestDays: 0 }, overdueDays: 14 } };
    return { data: [] };
  });
});

function show(page: React.ReactNode) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AppRouter>
        <Link to="/lain">Keluar</Link>
        <Routes>
          <Route path="/form" element={page} />
          <Route path="/lain" element={<p>Halaman lain</p>} />
        </Routes>
      </AppRouter>
    </QueryClientProvider>,
  );
}
const leave = () => fireEvent.click(screen.getByRole('link', { name: 'Keluar' }));

it('the app runs inside the guard', () => {
  expect(appSource).toContain("import { AppRouter as Router } from './app/UnsavedChangesGate'");
});

describe('payment request form', () => {
  it('leaves at once when untouched', async () => {
    show(<PaymentRequestForm />);
    await screen.findByRole('textbox', { name: /Nomor rekening/ });
    leave();
    expect(await screen.findByText('Halaman lain')).toBeInTheDocument();
  }, SLOW);

  it('asks once something is typed', async () => {
    show(<PaymentRequestForm />);
    fireEvent.change(await screen.findByRole('textbox', { name: /Nomor rekening/ }), { target: { value: '123' } });
    leave();
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(screen.queryByText('Halaman lain')).not.toBeInTheDocument();
  }, SLOW);
});

it('the stock count asks on leaving and before another warehouse empties the counts', async () => {
  show(<StockOpnameCountForm breadcrumb={null} canPost onBack={vi.fn()} onSuccess={vi.fn()} onDraft={vi.fn()} />);
  const count = await screen.findByLabelText('Stok aktual Gabah');
  fireEvent.change(count, { target: { value: '90' } });
  fireEvent.click(screen.getAllByRole('combobox')[0]);
  fireEvent.click(await screen.findByRole('option', { name: /Gudang Barat/ }));
  expect(await screen.findByText(QUESTION)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Kembali mengisi' }));
  await waitFor(() => expect(screen.queryByText(QUESTION)).not.toBeInTheDocument());
  expect(screen.getByLabelText('Stok aktual Gabah')).toHaveValue('90');
  leave();
  expect(await screen.findByText(QUESTION)).toBeInTheDocument();
}, SLOW);

it.each([[true, 1], [false, 0]])('a settings section with dirty=%s asks %i time(s)', async (dirty, times) => {
  show(<SaveBar dirty={dirty} saving={false} onSave={vi.fn()} onReset={vi.fn()} />);
  leave();
  await waitFor(() => expect(screen.queryAllByText(times ? QUESTION : 'Halaman lain')).toHaveLength(1));
  expect(screen.queryAllByText(QUESTION)).toHaveLength(times);
});
