import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, user } = vi.hoisted(() => ({ get: vi.fn(), user: { sales: true } }));
vi.mock('../lib/api', () => ({ default: { get } }));
vi.mock('@/lib/routeAccess', () => ({ canOpen: (href: string) => user.sales || !href.startsWith('/sales') }));

import JournalDetailDrawer from './JournalDetailDrawer';

const journal = (reversedBy: { id: string; entryNumber: string } | null) => ({
  id: 'je-1',
  entryNumber: 'JV-STT-209901-0001',
  date: '2099-01-10T03:00:00.000Z',
  status: 'Submitted',
  narration: 'STT',
  items: [],
  user: { fullName: 'Ani' },
  reversedBy,
});

function renderDrawer(body: unknown, attachments: object[] = []) {
  get.mockImplementation(async (url?: string) => ({ data: String(url).startsWith('/attachments') ? attachments : body }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter><JournalDetailDrawer journalEntryId="je-1" onClose={() => {}} /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('JournalDetailDrawer', () => {
  beforeEach(() => get.mockReset());

  it('names the reversing journal of a paired legacy STT cancel', async () => {
    renderDrawer(journal({ id: 'je-2', entryNumber: 'JV-STT-209901-0001-CXL' }));
    expect(await screen.findByText(/(Dibalik oleh|Reversed by) JV-STT-209901-0001-CXL/)).toBeInTheDocument();
  });

  it('shows the reason and the corrected year of a journal on a control account', async () => {
    renderDrawer({ ...journal(null), controlReason: 'Tagihan 2025 baru datang', originFiscalYear: { id: 'y1', name: '2025' } });
    expect(await screen.findByText('Alasan: Tagihan 2025 baru datang · Koreksi tahun 2025')).toBeInTheDocument();
  });

  it('shows no reversal note for an ordinary journal', async () => {
    renderDrawer(journal(null));
    expect(await screen.findByText('STT')).toBeInTheDocument();
    expect(screen.queryByText(/Dibalik oleh|Reversed by/)).toBeNull();
  });

  it.each([['MANUAL', 'Jurnal manual'], ['SYSTEM_DOC', 'Jurnal otomatis dari dokumen'], [null, 'Jurnal (asal tidak tercatat)']])(
    '48: a journal from %s is headed "%s" and its status reads as in the list',
    async (sourceType, heading) => {
      renderDrawer({ ...journal(null), sourceType });
      expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
      expect(screen.getByText('Diposting')).toBeInTheDocument();
    },
  );

  it('48: a journal without a source type that names its document is not of unknown origin', async () => {
    renderDrawer({ ...journal(null), sourceType: null, sourceDocument: { type: 'SalesReturn', id: 'rn-1', number: 'RN-209901-0001' } });
    expect(await screen.findByRole('heading', { name: 'Jurnal otomatis dari dokumen' })).toBeInTheDocument();
    expect(screen.queryByText(/asal tidak tercatat/)).toBeNull();
  });

  it('48: links to the document it was posted for, and closes on the way there', async () => {
    user.sales = true;
    get.mockImplementation(async (url?: string) => ({
      data: String(url).startsWith('/attachments') ? [] : { ...journal(null), sourceDocument: { type: 'SalesInvoice', id: 'si-1', number: 'INV-209901-0007' } },
    }));
    const onClose = vi.fn();
    const drawer = (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><JournalDetailDrawer journalEntryId="je-1" onClose={onClose} /></MemoryRouter>
      </QueryClientProvider>
    );
    const { unmount } = render(drawer);
    const link = await screen.findByRole('link', { name: 'INV-209901-0007' });
    expect(link).toHaveAttribute('href', '/sales?q=INV-209901-0007');
    expect(link.parentElement).toHaveTextContent('Dokumen asal: INV-209901-0007');
    fireEvent.click(link);
    expect(onClose).toHaveBeenCalled();
    unmount();

    user.sales = false;
    render(drawer);
    expect(await screen.findByText('INV-209901-0007')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'INV-209901-0007' })).toBeNull();
  });

  it('names its attachments', async () => {
    renderDrawer(journal(null), [{ id: 'f-1', fileName: 'nota bensin.jpg', mimeType: 'image/webp', fileSize: 2048 }]);
    expect(await screen.findByText('nota bensin.jpg')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /nota bensin\.jpg/ })).toHaveAttribute('href', '/api/attachments/file/f-1');
  });
});
