/** Tax form: repeated tax (14.68) and a scan that did not arrive (14.67). Inspection form: incomplete (14.70). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, patch, error } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error, warning: vi.fn() } }));

import { INSPECTION_CATEGORY_FALLBACK } from '../constants';
import { InspectionModal } from './InspectionModal';
import { FuelModal } from './LogModals';
import { InsuranceModal, TaxModal, TaxRequestModal } from './TaxInsuranceModals';

const onSaved = vi.fn();
const show = (ui: React.ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const duplicate = { response: { data: { code: 'GA_VEHICLE_TAX_DUPLICATE', error: 'KIR 2026 sudah tercatat.' } } };
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const dueDate = () => fireEvent.change(screen.getByLabelText(/Jatuh tempo/), { target: { value: '10082026' } });

beforeEach(() => {
  [get, post, patch, error, onSaved].forEach((fn) => fn.mockReset());
  get.mockResolvedValue({ data: [] });
});

describe('the same tax twice', { timeout: 20_000 }, () => {
  it.each([
    ['record', <TaxModal assetId="v1" onClose={() => {}} onSaved={onSaved} />, 'Simpan'],
    ['request', <TaxRequestModal assetId="v1" onClose={() => {}} onSaved={onSaved} />, 'Kirim pengajuan'],
  ])('%s: asks, and sends again only after the answer', async (_name, ui, submit) => {
    post.mockRejectedValueOnce(duplicate).mockResolvedValueOnce({ data: { id: 't1' } });
    show(ui);
    dueDate();
    click(submit);
    expect(await screen.findByText('KIR 2026 sudah tercatat.')).toBeInTheDocument();
    expect(post.mock.calls[0][1]).not.toHaveProperty('confirmDuplicate');
    expect(error).not.toHaveBeenCalled();
    click('Ya, ini tagihan lain');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(post.mock.calls[1][1]).toMatchObject({ confirmDuplicate: true });
  });
});

describe('tax with a scan', { timeout: 20_000 }, () => {
  it('a retry after a failed upload creates neither a second record nor a second document', async () => {
    let uploads = 0;
    get.mockResolvedValue({ data: [{ id: 'dt', code: 'STNK' }] });
    patch.mockResolvedValue({ data: {} });
    post.mockImplementation(async (url: string) => {
      if (!url.endsWith('/versions')) return { data: { id: url === '/ga/documents' ? 'd1' : 't1' } };
      uploads += 1;
      if (uploads === 1) throw { response: { data: { error: 'File ditolak.' } } };
      return { data: {} };
    });
    show(<TaxModal assetId="v1" onClose={() => {}} onSaved={onSaved} />);
    dueDate();
    fireEvent.change(screen.getByLabelText(/Scan dokumen/), { target: { files: [new File(['%PDF-1.7'], 'stnk.pdf', { type: 'application/pdf' })] } });
    await screen.findByText('stnk.pdf');
    click('Simpan');
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('File ditolak.')));
    fireEvent.click(document.body); // the person looks at the message first
    click('Simpan');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const created = post.mock.calls.map(([url]) => url).filter((url: string) => !url.endsWith('/versions'));
    expect(created).toEqual(['/ga/vehicle/assets/v1/taxes', '/ga/documents']);
    expect(patch).toHaveBeenLastCalledWith('/ga/vehicle/assets/v1/taxes/t1', { documentId: 'd1' });
  });

  it('refuses a file that is not a PDF at once', async () => {
    show(<TaxModal assetId="v1" onClose={() => {}} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText(/Scan dokumen/), { target: { files: [new File(['x'], 'foto.png', { type: 'image/png' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/PDF/);
    expect(screen.queryByText('foto.png')).toBeNull();
  });
});

describe('an inspection that is not complete', { timeout: 20_000 }, () => {
  const total = INSPECTION_CATEGORY_FALLBACK.flatMap((c) => c.items).length;
  it('asks before it is saved', async () => {
    post.mockResolvedValue({ data: { id: 'i1' } });
    show(<InspectionModal assetId="v1" onClose={() => {}} onSaved={onSaved} />);
    const first = INSPECTION_CATEGORY_FALLBACK[0].items.length;
    fireEvent.click((await screen.findAllByRole('button', { name: /^(OK|Baik)$/ }))[0]);
    click('Simpan');
    expect(await screen.findByText(new RegExp(`Baru (1|${first}) dari ${total} titik`))).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    click('Simpan apa adanya');
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });
});

describe('dates (28)', { timeout: 20_000 }, () => {
  const setDate = (label: RegExp, value: string) => {
    const field = screen.getByLabelText(label);
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  };
  const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it('a policy does not end before it starts', () => {
    show(<InsuranceModal assetId="v1" onClose={() => {}} onSaved={onSaved} />);
    type(/^Penyedia asuransi/, 'Asuransi Uji');
    setDate(/Tanggal mulai/, '01/01/2027');
    setDate(/Tanggal berakhir/, '01/01/2026');
    expect(screen.getByText('Tanggal berakhir tidak boleh sebelum tanggal mulai.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Simpan' })).toBeDisabled();
    setDate(/Tanggal berakhir/, '01/01/2028');
    expect(screen.getByRole('button', { name: 'Simpan' })).toBeEnabled();
  });

  it('a fuel log in the future is asked about, and saved after the answer', async () => {
    post.mockResolvedValue({ data: {} });
    show(<FuelModal assetId="v1" onClose={() => {}} onSaved={onSaved} />);
    setDate(/^Tanggal/, '23/12/2097');
    type(/^Liter/, '10');
    type(/^Total/, '100000');
    click('Simpan');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/23 Des 2097/);
    expect(post).not.toHaveBeenCalled();
    click('Sudah benar, simpan');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });
});
