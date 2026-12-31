/** Screen check M1: a Non PKP company types no PPN on a Surat Jalan, in the form nor in "Isi Harga". */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, company } = vi.hoisted(() => ({ get: vi.fn(), company: { value: null as Record<string, unknown> | null } }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn() } }));
vi.mock('@/lib/permissions', () => ({ cap: () => true, can: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => company.value }));

import DeliveryOrderModal from '../DeliveryOrderModal';
import { DeliveryPricesDialog } from './DeliveryPricesDialog';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;
Element.prototype.hasPointerCapture ??= () => false;

const PKP = { taxStatus: 'PKP', pkpSince: '2020-01-01', pkpUntil: null, defaultVatPct: '11' };
const NON_PKP = { taxStatus: 'NON_PKP', pkpSince: null, pkpUntil: null, defaultVatPct: null };
const show = (node: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const line = (priceTaxPct: string | null) => ({ id: 'l-1', itemName: 'Beras', quantity: '40', unit: 'Kg', salesOrderItemId: null, price: '90000', priceDiscount: null, priceTaxPct });
const prices = (taxPct: string | null) => show(<DeliveryPricesDialog noteId="do-1" doNumber="DO-1" noteDate="2026-12-10T00:00:00.000Z" items={[line(taxPct)]} onClose={vi.fn()} />);

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: { data: [] } });
});

describe('PPN of a Surat Jalan line', () => {
  it('the form of a PKP company has it, a Non PKP one does not', async () => {
    company.value = PKP;
    const { unmount } = show(<DeliveryOrderModal onClose={() => undefined} />);
    expect(await screen.findByRole('textbox', { name: 'PPN baris 1' })).toBeInTheDocument();
    unmount();
    company.value = NON_PKP;
    show(<DeliveryOrderModal onClose={() => undefined} />);
    expect(await screen.findByRole('textbox', { name: 'Harga baris 1' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'PPN baris 1' })).toBeNull();
  });

  it('"Isi Harga" drops the field and its hint at a Non PKP company, unless a rate is still on the line', () => {
    company.value = NON_PKP;
    const { unmount } = prices(null);
    expect(screen.getByRole('textbox', { name: 'Harga baris 1' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'PPN baris 1' })).toBeNull();
    expect(screen.queryByText(/PPN kosong mengikuti/)).toBeNull();
    unmount();
    prices('11');
    expect(screen.getByRole('textbox', { name: 'PPN baris 1' })).toHaveValue('11');
  });

  it('"Isi Harga" of a PKP company keeps the field and its hint', () => {
    company.value = PKP;
    prices(null);
    expect(screen.getByRole('textbox', { name: 'PPN baris 1' })).toBeInTheDocument();
    expect(screen.getByText(/PPN kosong mengikuti/)).toBeInTheDocument();
  });
});
