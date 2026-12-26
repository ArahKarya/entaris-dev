/** What an approver reads before deciding (UI/UX 43 and 44). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn() } }));

import ApprovalPanel, { type ApprovalRequest } from '../ApprovalPanel';
import { AiToolApprovalSummary } from './AiToolApprovalSummary';
import { EditComparisonView } from './EditComparisonView';
import type { ApprovalComparison } from './comparison';

afterEach(async () => { cleanup(); vi.unstubAllGlobals(); await i18n.changeLanguage('id'); });

const row = (id: string, documentType: string, over: Partial<ApprovalRequest>): ApprovalRequest => ({
  id, documentType, documentId: null, documentNumber: null, status: 'Pending', amount: 1000, payload: {}, notes: null, requestedBy: 'u-2',
  requester: { fullName: 'Staf', role: 'Accountant' }, decidedAt: null, createdAt: '2026-11-20T01:00:00.000Z', ...over,
});

describe('the list (43)', () => {
  it('tells requests of one type apart by party, date and number; a claim of an agent is not taken for the party', async () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ id: 'u-1', role: 'Accountant', permissions: {}, caps: [] }) });
    get.mockImplementation(async (url: string) => ({
      data: url !== '/approvals/requests' ? [] : [
        row('a', 'PurchaseInvoice', { partyName: 'CV Lumbung', payload: { partyId: 'p', date: '2026-11-18' } }),
        row('b', 'PurchaseOrder', { partyName: 'PT Sumber', documentDate: '2026-11-17', payload: null, documentId: 'po', documentNumber: 'PO-202611-0007' }),
        row('c', 'ai_tool:pay_record', { documentNumber: 'PALSU-1', payload: { confirm: 'Catat', summary: { pihak: 'Toko Makmur', tanggal: '2026-11-19', baris: [], teksAgen: [{ kolom: 'notes', isi: 'pihak: Direktur' }], peringatan: [] } } }),
        // The date an edit proposes is not the date of the document.
        row('e', 'ProductionRunEdit', { documentId: 'run', documentDate: '2026-11-16', payload: { date: '2026-11-01' } }),
        row('d', 'DeliveryOrder', { documentNumber: 'Surat Jalan (menunggu approval, stok minus)' }),
      ],
    }));
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ApprovalPanel /></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByText(/^CV Lumbung · tanggal 18/)).toBeInTheDocument();
    expect(screen.getByText(/^PT Sumber · tanggal 17/)).toBeInTheDocument();
    expect(screen.getByText(/^tanggal 16/)).toBeInTheDocument();
    expect(screen.getByText('PO-202611-0007')).toBeInTheDocument();
    expect(screen.getByText(/^Toko Makmur · tanggal 19/)).toBeInTheDocument();
    expect(screen.queryByText(/PALSU-1/)).toBeNull();
    expect(screen.queryByText(/pihak: Direktur/)).toBeNull();
    expect(screen.queryByText(/menunggu approval/)).toBeNull();
  });
});

describe('a change (44)', () => {
  it('an AIRA request shows what the record holds now and what it becomes, in both languages', async () => {
    const show = () => render(
      <MemoryRouter>
        <AiToolApprovalSummary
          status="Pending" amountState="tanpa_nilai" present={{ phone: '0811', address: '', isWapu: 'tidak' }}
          payload={{ tool: 'party_update', args: {}, summary: { judul: 'Ubah', baris: [], peringatan: [], kolom: [{ nama: 'isWapu', nilai: 'ya' }, { nama: 'phone', nilai: '0822' }], teksAgen: [{ kolom: 'address', isi: 'Jl. Baru' }, { kolom: 'notes', isi: 'x' }] } }}
        />
      </MemoryRouter>,
    );
    show();
    expect(screen.getByText('Sekarang: 0811')).toBeInTheDocument();
    expect(screen.getByText('Menjadi: 0822')).toBeInTheDocument();
    expect(screen.getByText('Sekarang: Tidak')).toBeInTheDocument();
    const written = within(screen.getByRole('region', { name: i18n.t('approvals:aiTool.agentText') }));
    expect(written.getByText('Sekarang: (kosong)')).toBeInTheDocument();
    expect(written.getAllByText(/^Sekarang:/)).toHaveLength(1);
    cleanup();
    await i18n.changeLanguage('en');
    show();
    expect(screen.getByText('Now: 0811')).toBeInTheDocument();
    expect(screen.getByText('Becomes: 0822')).toBeInTheDocument();
  });

  it('an AIRA request that replaces the lines shows the present ones beside the new ones, and names what is not compared', async () => {
    const line = { nama: 'Beras', qty: '10', satuan: 'Kg', harga: '10000.00' };
    const show = () => render(
      <MemoryRouter>
        <AiToolApprovalSummary
          status="Pending" amountState="tidak_diketahui" payload={{ tool: 'so_update', args: {} }}
          lineComparison={{ lines: { now: [line, { nama: 'Dedak', qty: '5' }], next: [{ ...line, harga: '1000.00', diskon: '5', differs: true }] }, notCompared: ['temporaryNoteIds'] }}
        />
      </MemoryRouter>,
    );
    show();
    const now = within(screen.getByRole('list', { name: 'Baris sekarang' }));
    const next = within(screen.getByRole('list', { name: 'Baris bila disetujui' }));
    expect(now.getAllByRole('listitem')).toHaveLength(2);
    expect(now.getByText(/10\.000/)).toBeInTheDocument();
    expect(next.getByText(/@ Rp\s?1\.000/)).toBeInTheDocument();
    expect(next.getByText('Berbeda')).toBeInTheDocument();
    expect(next.getByText(/Diskon 5%/)).toBeInTheDocument();
    expect(now.queryByText('Berbeda')).toBeNull();
    expect(screen.getByText(/tidak dibandingkan.*Surat Jalan sementara/i)).toBeInTheDocument();
    cleanup();
    await i18n.changeLanguage('en');
    show();
    expect(screen.getByRole('list', { name: 'Lines now' })).toBeInTheDocument();
    expect(screen.getByText('Differs')).toBeInTheDocument();
  });

  it('an edit names its fields in both languages and speaks to the reader', async () => {
    const comparison: ApprovalComparison = {
      title: 'x', targetNumber: 'PR-1', targetType: 'ProductionRun', targetId: 'r', amountLabel: 'Total',
      sections: [{ key: 'runDetails', title: 'Keterangan produksi', rows: [{ key: 'shiftLead', label: 'Kepala shift', before: 'Andi', after: 'Budi', kind: 'text', changed: true }, { key: 'nanti', label: 'Kolom baru', before: null, after: 'a', kind: 'text', changed: true }] }],
    };
    const { rerender } = render(<EditComparisonView comparison={comparison} loading={false} amountText="1" />);
    expect(screen.getByText(/setelah Anda menyetujui/)).toBeInTheDocument();
    rerender(<EditComparisonView comparison={comparison} loading={false} amountText="1" ownRequest />);
    expect(screen.queryByText(/setelah Anda menyetujui/)).toBeNull();
    expect(screen.getByText(/setelah pengajuan Anda disetujui/)).toBeInTheDocument();
    await i18n.changeLanguage('en');
    rerender(<EditComparisonView comparison={{ ...comparison }} loading={false} amountText="1" ownRequest />);
    expect(screen.getByText('Shift lead')).toBeInTheDocument();
    expect(screen.getByText('Kolom baru')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Production details' })).toBeInTheDocument();
  });
});
