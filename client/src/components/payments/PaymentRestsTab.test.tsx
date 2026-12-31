// Tab Kelebihan Bayar (step 12 numbers 27 and 29): what waits, what was decided, and one decision per row.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get, post, rights } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), rights: { edit: true, cancel: true } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/lib/permissions', async (original) => ({
  ...(await original<object>()), can: () => rights.edit, cap: () => rights.cancel,
}));
vi.mock('@/components/PaymentDetailDrawer', () => ({ default: () => null }));
vi.mock('@/components/purchase-cash/OptionPicker', () => ({
  OptionPicker: ({ value, onChange, options, 'aria-label': label }: any) => (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">-</option>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

import { PaymentRestsTab } from './PaymentRestsTab';

const t = i18n.getFixedT(null, 'paymentRest') as unknown as (key: string, opts?: Record<string, unknown>) => string;
const payment = {
  id: 'pay-1', paymentNumber: 'PAY-2025-0009', date: '2025-03-10', amount: '10000000.00', side: 'sales', party: { id: 'c1', name: 'PT Pelanggan Setia' },
  account: { id: 'bank', accountNumber: '1.1.2', name: 'Bank Utama' }, fiscalYear: '2025', period: 'closed',
};
let open: object[];
const decided = [{
  id: 'dec-1', decision: 'leave', amount: '2000000.00', payment, target: null, resultPayment: null, bankMutationDate: null, bankReference: null,
  reason: 'Milik pihak lain', decidedBy: 'Akuntan', decidedAt: '2026-12-01T00:00:00.000Z', fromRepair: false,
}];

beforeEach(() => {
  Object.assign(rights, { edit: true, cancel: true });
  open = [{ payment, rest: '2000000.00', available: '2000000.00', cause: 'overpaid', correctBlocked: null }];
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string, config?: { params?: { status?: string } }) => {
    if (url === '/payments/rests') {
      const data = config?.params?.status === 'decided' ? decided : open;
      return { data: { data, total: data.length, page: 1, limit: 25, totalAmount: '2000000.00' } };
    }
    if (url === '/parties/c1/open-invoices') return { data: { data: [{ id: 'inv-b', invoiceNumber: 'INV-B', date: '2026-08-01', outstanding: '500000' }] } };
    return { data: { data: [{ id: 'bank', accountNumber: '1.1.2', name: 'Bank Utama', isGroup: false }] } };
  });
  post.mockResolvedValue({ data: { id: 'dec-9', resultPayment: null } });
});

const show = (url = '/payments?tab=rests') => render(
  <MemoryRouter initialEntries={[url]}>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PaymentRestsTab /></QueryClientProvider>
  </MemoryRouter>,
);
const openDialog = async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Putuskan PAY-2025-0009/ }));
  return within(await screen.findByRole('dialog'));
};
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

describe('PaymentRestsTab', () => {
  it('deposit is chosen already and is saved with one click', async () => {
    const dialog = await openDialog();
    expect((dialog.getByRole('radio', { name: t('decisions.deposit') }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(dialog.getByRole('button', { name: t('dialog.save') }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payments/pay-1/rest-decisions', { decision: 'deposit', amount: 2_000_000 }, expect.objectContaining({ idempotencyKey: expect.any(String) })));
  });

  it('move takes at most what the chosen Invoice has open, and asks for the bank mutation', async () => {
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole('radio', { name: t('decisions.move') }));
    await dialog.findByRole('option', { name: 'INV-B' });
    expect(get).toHaveBeenCalledWith('/parties/c1/open-invoices', { params: { side: 'sales' } });
    type(dialog.getByLabelText(t('dialog.target')), 'inv-b');
    fireEvent.click(dialog.getByRole('button', { name: t('dialog.save') }));
    expect(dialog.getByText(t('errors.bankDate'))).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
    type(dialog.getByLabelText(new RegExp(`^${t('dialog.bankDate')}`)), '01/12/2026');
    type(dialog.getByLabelText(new RegExp(t('dialog.bankReference'))), 'TRF-1');
    fireEvent.click(dialog.getByRole('button', { name: t('dialog.save') }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payments/pay-1/rest-decisions', {
      decision: 'move', amount: 500_000, targetInvoiceId: 'inv-b', bankMutationDate: '2026-12-01', bankReference: 'TRF-1',
    }, expect.objectContaining({ idempotencyKey: expect.any(String) })));
  });

  it('a rest the ledger does not show can only be left, with a reason', async () => {
    open = [{ payment, rest: '2000000.00', available: '0.00', cause: 'corrected-before', correctBlocked: null }];
    const dialog = await openDialog();
    expect(dialog.getByText(t('cause.used'))).toBeTruthy();
    expect(dialog.getAllByRole('radio').filter((r) => !(r as HTMLInputElement).disabled)).toEqual([dialog.getByRole('radio', { name: t('decisions.leave') })]);
    type(dialog.getByLabelText(new RegExp(`^${t('dialog.reason')}`)), 'Milik pihak lain');
    fireEvent.click(dialog.getByRole('button', { name: t('dialog.save') }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payments/pay-1/rest-decisions', { decision: 'leave', amount: 2_000_000, reason: 'Milik pihak lain' }, expect.objectContaining({ idempotencyKey: expect.any(String) })));
  });

  it('correcting an entry of an open period needs the right to cancel; a closed one does not', async () => {
    rights.cancel = false;
    open = [{ payment: { ...payment, period: 'open' }, rest: '2000000.00', available: '2000000.00', cause: 'overpaid', correctBlocked: null }];
    const dialog = await openDialog();
    expect((dialog.getByRole('radio', { name: t('decisions.correct') }) as HTMLInputElement).disabled).toBe(true);
  });

  it('a retry after a lost answer sends the same Idempotency-Key, the next opening another one', async () => {
    const keyOf = (n: number) => (post.mock.calls[n][2] as { idempotencyKey: string }).idempotencyKey;
    post.mockRejectedValueOnce(new Error('Network Error'));
    const dialog = await openDialog();
    const save = () => fireEvent.click(dialog.getByRole('button', { name: t('dialog.save') }));
    save();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((dialog.getByRole('button', { name: t('dialog.save') }) as HTMLButtonElement).disabled).toBe(false));
    save();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).toBe(keyOf(0));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /Putuskan PAY-2025-0009/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: t('dialog.save') }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it('refreshes the Invoices, deposits and parties a decision changes', async () => {
    const refresh = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole('button', { name: t('dialog.save') }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const keys = refresh.mock.calls.map(([filter]) => filter?.queryKey?.[0]);
    expect(keys).toEqual(expect.arrayContaining(['payments', 'sales-invoices', 'purchase-invoices', 'open-invoices', 'parties', 'customer-deposits', 'vendor-deposits', 'dashboard-metrics']));
    refresh.mockRestore();
  });

  it.each([
    ['split', 'closed', 'hints.correctSplitClosed'], ['split', 'open', 'hints.correctSplitOpen'], ['decided', 'open', 'hints.correctDecided'],
  ])('correcting the entry is off for a payment that is %s (%s), and says what to do', async (correctBlocked, period, hint) => {
    open = [{ payment: { ...payment, period }, rest: '2000000.00', available: '2000000.00', cause: 'overpaid', correctBlocked }];
    const dialog = await openDialog();
    expect((dialog.getByRole('radio', { name: t('decisions.correct') }) as HTMLInputElement).disabled).toBe(true);
    expect(dialog.getByText(t(hint))).toBeTruthy();
  });

  it('without the right to edit payments there is nothing to decide', async () => {
    rights.edit = false;
    show();
    expect(await screen.findAllByText('PT Pelanggan Setia')).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Putuskan/ })).toBeNull();
  });

  it('a decision in force is listed with its reason and cancelled with one', async () => {
    show('/payments?tab=rests&view=decided');
    expect(await screen.findByText('Milik pihak lain')).toBeTruthy();
    const trigger = screen.getByRole('button', { name: t('rowActions', { number: 'PAY-2025-0009' }) });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', { name: t('cancelDecision') }));
    const dialog = within(await screen.findByRole('alertdialog'));
    type(dialog.getByRole('textbox'), 'keliru');
    fireEvent.click(dialog.getByRole('button', { name: t('cancelDialog.confirm') }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payments/rest-decisions/dec-1/cancel', { reason: 'keliru' }, expect.objectContaining({ idempotencyKey: expect.any(String) })));
  });
});
