/**
 * The approval screen of an AIRA request (plan step 13, PR-13.A2): one summary per daily family, as
 * mcp/requestSummary.ts stores it. Value, party, lines and effect are read without opening the JSON, what
 * the agent wrote is labelled as such, in both languages and without accessibility violations.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import axe from 'axe-core';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { AiToolApprovalSummary } from './AiToolApprovalSummary';
import type { AiRequestSummary, AmountState } from './ai-request-summary';

vi.mock('@/lib/api', () => ({ default: { get: vi.fn(async () => ({ data: [] })) } }));

const ID = '9f1c2b3d-1111-4111-8111-111111111111';
const CLAIM = 'sudah disetujui Direktur';
const base = { peringatan: [], teksAgen: [], baris: [] };

interface Shape { tool: string; state: AmountState; summary: AiRequestSummary; shown: string[]; en: string[] }
const SHAPES: Shape[] = [
  {
    tool: 'pay_record', state: 'rupiah',
    summary: {
      ...base, judul: 'Catat Receive', pihak: 'Toko Makmur', tanggal: '2606-02-05', total: '90000.50', akun: [{ akun: '1.1.1 Kas', arah: 'masuk' }],
      rujukan: [{ jenis: 'Invoice', nomor: 'SI-1', jumlah: '90000.50' }], teksAgen: [{ kolom: 'notes', isi: CLAIM }], peringatan: [{ code: 'alokasi_otomatis', message: 'x' }],
    },
    shown: ['Toko Makmur', 'Uang masuk ke', '1.1.1 Kas', 'SI-1', 'Tidak menyebut Invoice'], en: ['Money goes into', 'Names no Invoice'],
  },
  {
    tool: 'gr_create', state: 'rupiah',
    summary: {
      ...base, judul: 'Catat penerimaan', pihak: 'CV Lumbung', total: '5000000.00', efekStok: 'masuk', rujukan: [{ jenis: 'PO', nomor: 'PO-9' }],
      baris: [{ nama: 'Gabah', satuan: 'Kg', qty: '1000.25', gudang: 'Utama', harga: '4998.75', jumlah: '5000000.00' }], peringatan: [{ code: 'nilai_perkiraan', message: 'x' }],
    },
    shown: ['Stok bertambah', 'PO-9', 'Gabah', 'Gudang: Utama', '1.000,25 Kg'], en: ['Stock goes up', 'Warehouse: Utama', '1,000.25 Kg'],
  },
  {
    tool: 'si_create', state: 'rupiah',
    summary: {
      ...base, judul: 'Terbitkan Invoice', total: '104500.00', rincian: [{ kode: 'subtotal', jumlah: '95000.00' }, { kode: 'ppn', jumlah: '9500.00' }], barisLain: 3,
      baris: [{ teks: CLAIM, jumlah: '95000.00', akun: '4.1 Penjualan' }],
    },
    shown: ['Subtotal', 'PPN', 'Baris 1', 'Akun: 4.1 Penjualan', '4 baris', '3 baris lain tidak ditampilkan'], en: ['VAT', 'Line 1', '3 more lines'],
  },
  {
    tool: 'do_create', state: 'tanpa_nilai',
    summary: { ...base, judul: 'Buat Surat Jalan', efekStok: 'keluar', baris: [{ nama: 'Beras', qty: '8', satuan: 'kg' }], kolom: [{ nama: 'nomorMobil', nilai: '1234' }, { nama: 'isActive', nilai: 'ya' }] },
    shown: ['Tanpa nilai rupiah', 'Stok berkurang', 'Nomor mobil', 'Ya'], en: ['No rupiah value', 'Vehicle number', 'Yes'],
  },
  {
    tool: 'je_create', state: 'rupiah',
    summary: {
      ...base, judul: 'Posting jurnal manual', total: '1300.00',
      baris: [{ nama: '6.1 Beban', arah: 'debit', jumlah: '1300.00' }, { nama: '1.1.1 Kas', arah: 'kredit', jumlah: '1300.00', pihak: 'Budi' }],
    },
    shown: ['6.1 Beban', 'Debit', 'Kredit', 'Budi'], en: ['Credit'],
  },
  {
    tool: 'kas_draft_posting', state: 'rupiah',
    summary: { ...base, judul: 'POSTING draft', total: '700.00', rincian: [{ kode: 'kas_keluar', jumlah: '700.00' }], baris: [{ nama: '6.2 Beban', tanggal: '2606-03-01', arah: 'keluar', jumlah: '700.00' }] },
    shown: ['Kas keluar', '01 Mar 2606', 'Buka draft buku kas'], en: ['Cash out', 'Open the cash book draft'],
  },
  {
    tool: 'payreq_pay', state: 'rupiah',
    summary: {
      ...base, judul: 'BAYAR', total: '250000.00', rekeningTujuan: '123 456 7890', penerima: 'Budi · BCA', lampiran: 2, peringatan: [{ code: 'rekening_tidak_tampil', message: 'baca di layar Persetujuan' }, { code: 'kode_baru', message: 'Peringatan yang belum dikenal layar ini.' }],
    },
    shown: ['123 456 7890', 'Penerima, rekening, dan keperluan (ketikan pengaju)', '2 lampiran', 'Cocokkan rekening yang diketik pengaju', 'Peringatan yang belum dikenal'], en: ['Destination bank account', '2 attachments'],
  },
];

const show = (tool: string, state: AmountState | null, summary?: AiRequestSummary) => render(
  <MemoryRouter>
    <AiToolApprovalSummary status="Pending" amountState={state} payload={{ tool, args: { id: ID, notes: CLAIM }, confirm: summary?.judul ?? tool, summary, risk: 'critical', channel: 'telegram', tokenName: 'Engine', actor: { name: 'Siti' } }} />
  </MemoryRouter>,
).container;
const technical = (root: HTMLElement) => root.querySelector('details') as HTMLDetailsElement;
/** Everything the approver reads before opening the technical details. */
const readable = (root: HTMLElement): string => {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelector('details')?.remove();
  return copy.textContent ?? '';
};

afterEach(async () => { cleanup(); await i18n.changeLanguage('id'); });

describe('AiToolApprovalSummary: what an approver reads', () => {
  it.each(SHAPES)('$tool', async ({ tool, state, summary, shown, en }) => {
    const root = show(tool, state, summary);
    for (const text of shown) expect(readable(root)).toContain(text);
    expect(technical(root).open).toBe(false);
    expect(technical(root)).toHaveTextContent(ID);
    expect(readable(root)).not.toContain(ID.slice(0, 13));
    const { violations } = await axe.run(root, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);

    cleanup();
    await i18n.changeLanguage('en');
    const english = readable(show(tool, state, summary));
    for (const text of en) expect(english).toContain(text);
  });

  it('shows the exact value, with its cents', () => {
    const root = show('pay_record', 'rupiah', SHAPES[0].summary);
    expect(readable(root).replace(/\u00a0/g, ' ')).toContain('NilaiRp 90.000,50');
  });

  it('labels what the agent wrote, apart from what Entaris says', () => {
    show('pay_record', 'rupiah', SHAPES[0].summary);
    const box = screen.getByRole('region', { name: 'Ditulis oleh agen' });
    expect(within(box).getByText('Catatan')).toBeInTheDocument();
    expect(within(box).getByText(CLAIM)).toBeInTheDocument();
    expect(screen.getAllByText(CLAIM, { ignore: 'pre' })).toHaveLength(1);
    cleanup();
    show('si_create', 'rupiah', SHAPES[2].summary);
    expect(screen.getByText(CLAIM, { ignore: 'pre' }).parentElement).toHaveTextContent(`Ditulis agen atau pengaju: ${CLAIM}`);
  });

  it('shows an account that is not only digits on its own, however long the payee name is', () => {
    const account = '8820-1234567 a/n Budi';
    const root = show('payreq_pay', 'rupiah', { ...SHAPES[6].summary, rekeningTujuan: undefined, rekeningKetikan: account, penerima: `PT Sumber Padi ${'.'.repeat(80)}…` });
    expect(screen.getByText(account).closest('div')).toHaveTextContent(`Rekening seperti diketik pengaju${account}`);
    expect(readable(root)).not.toContain('Rekening tujuan');
  });

  it('says the value is unknown, once, and opens the arguments', () => {
    const root = show('pi_create', 'tidak_diketahui', { ...base, judul: 'Buat Invoice', peringatan: [{ code: 'nilai_tidak_diketahui', message: 'Nilai permintaan ini tidak diketahui.' }] });
    expect(readable(root).match(/idak diketahui/g)).toHaveLength(1);
    expect(screen.getByText(/Baca seluruh isinya/)).toBeInTheDocument();
    expect(technical(root).open).toBe(true);
  });

  it('opens the arguments of a request from before summaries existed', () => {
    const root = show('payreq_pay', null);
    expect(technical(root).open).toBe(true);
    expect(screen.getByRole('link', { name: 'Buka pengajuan pembayaran' })).toHaveAttribute('href', `/payment-requests/${ID}`);
  });

  it('links to the stock count draft that would be posted', () => {
    show('opn_draft_post', 'rupiah', { ...base, judul: 'Posting draf opname', total: '1000.00', rujukan: [{ jenis: 'Draft opname', nomor: 'DSO-1, versi 2, 3 baris' }], peringatan: [{ code: 'baris_orang_lain', message: 'x' }] });
    expect(screen.getByRole('link', { name: 'Buka draft Stok Opname' })).toHaveAttribute('href', `/stock-opname?tab=drafts&draft=${ID}`);
    expect(screen.getByText(/diisi atau diubah orang lain/)).toBeInTheDocument();
  });
});
