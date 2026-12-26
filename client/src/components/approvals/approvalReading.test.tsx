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
        row('b', 'PurchaseOrder', { partyName: 'PT Sumber', documentId: 'po', documentNumber: 'PO-202611-0007' }),
        row('c', 'ai_tool:pay_record', { documentNumber: 'PALSU-1', payload: { confirm: 'Catat', summary: { pihak: 'Toko Makmur', tanggal: '2026-11-19', baris: [], teksAgen: [{ kolom: 'notes', isi: 'pihak: Direktur' }], peringatan: [] } } }),
        row('d', 'DeliveryOrder', { documentNumber: 'Surat Jalan (menunggu approval, stok minus)' }),
      ],
    }));
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ApprovalPanel /></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByText(/^CV Lumbung · tanggal 18/)).toBeInTheDocument();
    expect(screen.getByText('PT Sumber')).toBeInTheDocument();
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
