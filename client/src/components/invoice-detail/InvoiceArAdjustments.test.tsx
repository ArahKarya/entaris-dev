import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { InvoiceArAdjustments, type ArAdjustmentEntry } from './InvoiceArAdjustments';
import { canCloseRemainder } from './useArAdjustments';

const active: ArAdjustmentEntry = { id: 'adj-1', adjustmentNumber: 'ARJ-202612-0001', date: '2026-12-01', amount: '6500.00', status: 'Submitted' };

describe('canCloseRemainder', () => {
  it('needs something open, at most the limit, on an invoice that is not cancelled', () => {
    expect(canCloseRemainder(6_500, 10_000, false)).toBe(true);
    expect(canCloseRemainder(10_000, 10_000, false)).toBe(true);
    expect(canCloseRemainder(15_000, 10_000, false)).toBe(false);
    expect(canCloseRemainder(0, 10_000, false)).toBe(false);
    expect(canCloseRemainder(6_500, 10_000, true)).toBe(false);
  });
});

describe('InvoiceArAdjustments: tutup sisa', () => {
  it('menutup sisa sebesar outstanding setelah konfirmasi', async () => {
    const onClose = vi.fn().mockResolvedValue(undefined);
    render(<InvoiceArAdjustments adjustments={[]} outstanding={6_500} limit={10_000} invoiceCancelled={false} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button'));
    fireEvent.click(await screen.findByRole('button', { name: /^(Tutup sisa|Close remainder)$/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(6_500));
  });

  it('mengunci tombol tutup selama pengajuan tutup sisa menunggu persetujuan', () => {
    const onClose = vi.fn();
    render(<InvoiceArAdjustments adjustments={[]} outstanding={6_500} limit={10_000} invoiceCancelled={false} onClose={onClose} pendingApproval />);
    const button = screen.getByRole('button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toMatch(/(menunggu persetujuan|awaiting approval)/i);
  });

  it('tidak menampilkan apa pun di atas batas tanpa penyesuaian', () => {
    const { container } = render(<InvoiceArAdjustments adjustments={[]} outstanding={15_000} limit={10_000} invoiceCancelled={false} onClose={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('menyembunyikan tombol tutup tanpa izin edit dan tombol batal tanpa doc.cancel', () => {
    render(<InvoiceArAdjustments adjustments={[active]} outstanding={0} limit={10_000} invoiceCancelled={false} />);
    expect(screen.getByText('ARJ-202612-0001')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('membatalkan penyesuaian aktif, tidak untuk yang sudah batal', async () => {
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const cancelled: ArAdjustmentEntry = { ...active, id: 'adj-0', adjustmentNumber: 'ARJ-202611-0009', status: 'Cancelled' };
    render(<InvoiceArAdjustments adjustments={[cancelled, active]} outstanding={0} limit={10_000} invoiceCancelled={false} onCancel={onCancel} />);
    const rowButtons = screen.getAllByRole('button');
    expect(rowButtons).toHaveLength(1);
    fireEvent.click(rowButtons[0]);
    fireEvent.click(await screen.findByRole('button', { name: /^(Batalkan penyesuaian|Cancel adjustment)$/ }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith('adj-1'));
  });
});
