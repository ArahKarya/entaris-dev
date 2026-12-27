import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post } = vi.hoisted(() => ({ post: vi.fn(async () => ({ data: {} })) }));
vi.mock('@/lib/api', () => ({ default: { post, defaults: {} } }));
vi.mock('@/components/fixed-assets/AccountPicker', () => ({
  AccountPicker: ({ label, onChange }: { label: string; onChange: (v: string) => void }) => <button onClick={() => onChange('a-kas')}>{label}</button>,
}));

import { PayDialog } from './PayDialog';
import { accruedReimbursement, advanceDetail, duplicateVendorBill, invoicePayment } from './testFixtures';

const open = (request: ReturnType<typeof advanceDetail>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PayDialog request={request} cashAccounts={[]} advanceAccountLabel="1.5.6" onClose={() => undefined} onPaid={() => undefined} />
    </QueryClientProvider>,
  );

describe('PayDialog of a reimbursement', () => {
  it('booked on approval: debits the payable and names the earliest payment date', () => {
    open(advanceDetail(accruedReimbursement));
    expect(screen.getByText('2.2.8 · Hutang Reimburse Karyawan')).toBeInTheDocument();
    expect(screen.queryByText('6.1 · Perjalanan Dinas')).not.toBeInTheDocument();
    expect(screen.getByText('Mulai 30 Sep 2026, tanggal hutang reimburse dibukukan.')).toBeInTheDocument();
  });

  it('not booked yet: debits the expense account', () => {
    open(advanceDetail({ ...accruedReimbursement, accrual: null }));
    expect(screen.getByText('6.1 · Perjalanan Dinas')).toBeInTheDocument();
    expect(screen.queryByText(/hutang reimburse dibukukan/)).not.toBeInTheDocument();
  });
});

it('PayDialog of a purchase invoice debits the payable, not an expense', () => {
  open(advanceDetail(invoicePayment));
  expect(screen.getByText('Hutang Usaha · PI-202609-0003')).toBeInTheDocument();
  expect(screen.queryByText('Akun biaya belum diisi')).not.toBeInTheDocument();
});

it('PayDialog names the owner of the bank account', () => {
  open(advanceDetail({ ...invoicePayment, bankName: 'BCA', bankAccountNo: '1112223334', bankAccountHolder: 'Staff Keuangan' }));
  expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/CV Angkut Jaya · BCA 1112223334 · a\.n\. Staff Keuangan · Rp/);
});

describe('PayDialog of a possible duplicate bill', () => {
  it('lists the open invoice and pays only with a reason', async () => {
    open(advanceDetail(duplicateVendorBill));
    expect(screen.getByText(/PI-202609-0003 · 20 Sep 2026/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Sumber dana (kas/bank)'));
    fireEvent.click(screen.getByRole('button', { name: 'Bayar & Posting' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Isi alasan ini tagihan yang berbeda');
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /Alasan ini tagihan yang berbeda/ }), { target: { value: 'Rit kedua' } });
    fireEvent.click(screen.getByRole('button', { name: 'Bayar & Posting' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(
      '/payment-requests/pr-1/pay',
      expect.objectContaining({ cashAccountId: 'a-kas', duplicateReason: 'Rit kedua', duplicateInvoices: ['PI-202609-0003'] }),
      expect.anything(),
    ));
  });
});

it('PayDialog asks about a payment date in the future (28)', async () => {
  open(advanceDetail(invoicePayment));
  fireEvent.click(screen.getByText('Sumber dana (kas/bank)'));
  const date = screen.getByLabelText(/^Tanggal bayar/);
  fireEvent.change(date, { target: { value: '31/12/2097' } });
  fireEvent.blur(date);
  post.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Bayar & Posting' }));
  expect(await screen.findByRole('alertdialog')).toHaveTextContent(/31 Des 2097/);
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Sudah benar, simpan' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
});
