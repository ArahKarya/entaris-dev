import { describe, it, expect, vi, beforeAll } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { ReviewTable, type AttachmentProps, type LedgerAckProps } from './ReviewTable';
import type { DraftRow } from './cash-book';

const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: 'r1', idx: 1, rowDate: '2026-10-10', description: 'Terima transfer', amount: 15_000_000, direction: 'masuk', txnType: 'pemasukan',
  accountId: 'a-inc', accountCode: '7.4', accountLabel: '7.4 Pendapatan Lain', confidence: 1, needsReview: true, reason: null, isDuplicate: false,
  duplicateRef: 'JV-PAY-2610-0001', duplicateAckAt: null, duplicateAckByName: null, skip: false, userEdited: false,
  employeeId: null, employeeName: null, suggestedEmployee: null, paymentRequestId: null, paymentRequestNumber: null,
  journalEntryId: null, journalNumber: null, postedAt: null, error: null, ...over,
});

const noFiles: AttachmentProps = { counts: new Map(), onOpen: vi.fn() };

function renderTable(rows: DraftRow[], ledgerAck: LedgerAckProps, editable = true, attachments = noFiles) {
  return render(
    <MemoryRouter>
      <ReviewTable
        rows={rows}
        editable={editable}
        options={[]}
        optionsReady
        selected={new Set()}
        allSelected={false}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onEdit={vi.fn()}
        unreadable={{}}
        onUnreadable={vi.fn()}
        onInvalidDate={vi.fn()}
        ledgerAck={ledgerAck}
        advances={{ inDraft: new Map(), onAssign: null }}
        attachments={attachments}
      />
    </MemoryRouter>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage('id');
});

describe('ReviewTable ledger duplicates (E7-R8)', () => {
  it('names the ledger entry and confirms the row', () => {
    const onAck = vi.fn();
    renderTable([row()], { onAck, busyId: null });
    expect(screen.getByText('Sudah di buku besar? JV-PAY-2610-0001')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tegaskan baris 1 bukan transaksi JV-PAY-2610-0001' }));
    expect(onAck).toHaveBeenCalledWith({ rowId: 'r1', duplicateRef: 'JV-PAY-2610-0001' });
  });

  it('asks to save first while there are unsaved edits', () => {
    renderTable([row()], { onAck: null, busyId: null });
    const button = screen.getByRole('button', { name: /Tegaskan baris 1/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('Simpan perubahan dulu sebelum mengonfirmasi.');
  });

  it('shows who confirmed, and offers no button on a read-only or skipped row', () => {
    renderTable([
      row({ duplicateAckAt: '2026-10-10T03:00:00Z', duplicateAckByName: 'Staf Kas' }),
      row({ id: 'r2', idx: 2, skip: true }),
      row({ id: 'r3', idx: 3, duplicateRef: null }),
    ], { onAck: vi.fn(), busyId: null });
    expect(screen.getByText(/Dikonfirmasi bukan duplikat \(Staf Kas\)/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Tegaskan baris/ })).toBeNull();
  });
});

describe('ReviewTable attachments (13.F2)', () => {
  it('shows how many files a row has, and offers to attach only where the row can be edited', () => {
    const onOpen = vi.fn();
    const rows = [row({ id: 'a', idx: 1 }), row({ id: 'b', idx: 2 }), row({ id: 'c', idx: 3, journalEntryId: 'j', journalNumber: 'JV-1' }), row({ id: 'd', idx: 4, journalEntryId: 'k', journalNumber: 'JV-2' })];
    renderTable(rows, { onAck: null, busyId: null }, true, { counts: new Map([['a', 2], ['c', 1]]), onOpen });
    const button = (n: number) => screen.queryByRole('button', { name: new RegExp(`^Lampiran baris ${n} `) });
    expect([1, 2, 3, 4].map((n) => button(n)?.textContent ?? null)).toEqual(['2', 'Lampirkan', '1', null]);
    fireEvent.click(button(3)!);
    expect(onOpen).toHaveBeenCalledWith(rows[2]);
  });
});
