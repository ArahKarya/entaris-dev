// PR-8.P1: split and payment account pickers ask the server for rule-filtered accounts (E5-R4).
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import PaymentModal from './PaymentModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/coa/flat')) return { data: [] };
    if (url.startsWith('/parties')) return { data: { data: [], hasMore: false } };
    return { data: [] };
  });
});

function renderModal(defaultType: 'Receive' | 'Pay') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PaymentModal isOpen onClose={vi.fn()} defaultType={defaultType} />
    </QueryClientProvider>,
  );
}

const ruleCalls = () => get.mock.calls.filter(([url, cfg]) => url === '/coa/flat' && cfg?.params?.rule).map(([, cfg]) => cfg.params.rule);

const splitRuleCalls = () => ruleCalls().filter((rule) => rule !== 'payment_account');

describe('PaymentModal — akun split (E5-R4)', () => {
  it('akun kas/bank hanya dari rule=payment_account (dipetakan Kas & Bank, bukan awalan nomor)', async () => {
    renderModal('Pay');
    await waitFor(() => expect(ruleCalls()).toEqual(['payment_account']));
  });

  it('Pay: baris split hanya menawarkan akun rule=payment_split, dimuat saat split dinyalakan', async () => {
    renderModal('Pay');
    expect(splitRuleCalls()).toEqual([]);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Split ke beberapa akun/ }));
    await waitFor(() => expect(splitRuleCalls()).toEqual(['payment_split']));
  });

  it('Receive: baris split memakai rule=payment_split_receive (termasuk PPh 23 dipotong Customer)', async () => {
    renderModal('Receive');
    fireEvent.click(await screen.findByRole('checkbox', { name: /Split ke beberapa akun/ }));
    await waitFor(() => expect(splitRuleCalls()).toEqual(['payment_split_receive']));
  });

  it('a split amount that cannot be read stays when the row above it is removed (2)', async () => {
    renderModal('Pay');
    fireEvent.click(await screen.findByRole('checkbox', { name: /Split ke beberapa akun/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Tambah baris' }));
    fireEvent.change(screen.getByLabelText('Jumlah baris split 2'), { target: { value: '1.190.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hapus baris split 1' }));
    expect(screen.getByLabelText('Jumlah baris split 1')).toHaveValue('1.190.5');
  });
});
