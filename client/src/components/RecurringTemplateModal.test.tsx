import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { put, get, post } = vi.hoisted(() => ({ put: vi.fn(), get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { put, get, post } }));

import RecurringTemplateModal from './RecurringTemplateModal';

const template = (dayOfMonth: number, nextRunDate: string, endDate: string | null = null) => ({
  id: 'tpl-1', name: 'Sewa gudang', templateType: 'journal', frequency: 'monthly', dayOfMonth, isActive: true,
  nextRunDate: `${nextRunDate}T00:00:00.000Z`, endDate: endDate && `${endDate}T00:00:00.000Z`,
  templateData: {
    narration: 'Sewa gudang',
    items: [
      { accountId: 'a-1', debit: '7500000.00', credit: '0.00' },
      { accountId: 'a-2', debit: '0.00', credit: '7500000.00' },
    ],
  },
});

beforeEach(() => {
  put.mockReset().mockResolvedValue({ data: {} });
  get.mockReset().mockImplementation(async (url: string) =>
    ({ data: url === '/recurring/schedule-preview' ? { dueDays: [], ends: false } : { data: [] } }));
});

function renderModal(editTemplate: ReturnType<typeof template> | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <RecurringTemplateModal isOpen onClose={vi.fn()} editTemplate={editTemplate} />
    </QueryClientProvider>,
  );
}

const renderEdit = (dayOfMonth: number, nextRunDate: string, endDate: string | null = null) =>
  renderModal(template(dayOfMonth, nextRunDate, endDate));

const typeDate = (from: string, to: string) => fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });

async function saved() {
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Perubahan' }));
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  return put.mock.calls[0][1];
}

describe('RecurringTemplateModal (edit): day of month', () => {
  it('follows the new next date when only the date is changed', async () => {
    renderEdit(10, '2455-01-10');
    typeDate('10/01/2455', '25/02/2455');
    expect(await saved()).toMatchObject({ nextRunDate: '2455-02-25', dayOfMonth: 25 });
  });

  it('keeps the 31st when the new date is the last day of a shorter month', async () => {
    renderEdit(31, '2455-01-31');
    typeDate('31/01/2455', '30/06/2455');
    expect(await saved()).toMatchObject({ nextRunDate: '2455-06-30', dayOfMonth: 31 });
  });

  it('keeps the day the user typed', async () => {
    renderEdit(10, '2455-01-10');
    fireEvent.change(screen.getByPlaceholderText('1-31'), { target: { value: '15' } });
    typeDate('10/01/2455', '25/02/2455');
    expect(await saved()).toMatchObject({ nextRunDate: '2455-02-25', dayOfMonth: 15 });
  });

  it('restores the stored day when the date is put back', async () => {
    renderEdit(10, '2455-02-25');
    typeDate('25/02/2455', '03/03/2455');
    typeDate('03/03/2455', '25/02/2455');
    const body = await saved();
    expect(body.dayOfMonth).toBe(10);
    expect(body).not.toHaveProperty('nextRunDate');
  });
});

describe('RecurringTemplateModal: end date and preview', () => {
  const endField = () => screen.getByLabelText('Tanggal Akhir');

  it('sends the end date only when it changed, and null when it is cleared', async () => {
    renderEdit(10, '2455-01-10', '2455-06-30');
    expect(endField()).toHaveValue('30/06/2455');
    expect(await saved()).not.toHaveProperty('endDate');
    put.mockClear();
    fireEvent.change(endField(), { target: { value: '' } });
    expect(await saved()).toMatchObject({ endDate: null });
    put.mockClear();
    fireEvent.change(endField(), { target: { value: '31/12/2455' } });
    expect(await saved()).toMatchObject({ endDate: '2455-12-31' });
  });

  it.each(['31/06/2455', '30/06/245'])('does not save %s as a cleared end date', async (typed) => {
    renderEdit(10, '2455-01-10', '2455-06-30');
    fireEvent.change(endField(), { target: { value: typed } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Perubahan' }));
    expect(await screen.findByText('Tanggal tidak valid. Isi dd/mm/yyyy.')).toBeInTheDocument();
    expect(endField()).toHaveValue(typed);
    expect(endField()).toBeInvalid();
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(endField(), { target: { value: '30/09/2455' } });
    expect(await saved()).toMatchObject({ endDate: '2455-09-30' });
  });

  it('does not create a template without an end when the typed end date is incomplete', async () => {
    renderModal(null);
    fireEvent.change(screen.getByLabelText(/^Nama/), { target: { value: 'Sewa gudang' } });
    fireEvent.change(screen.getByLabelText(/^Jadwal Berikutnya/), { target: { value: '10/01/2455' } });
    fireEvent.change(endField(), { target: { value: '30/06' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buat Template' }));
    expect(await screen.findByText('Tanggal tidak valid. Isi dd/mm/yyyy.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('previews the due days the server computes for the form as it stands', async () => {
    get.mockImplementation(async (url: string, config?: { params?: { endDate?: string } }) => {
      if (url !== '/recurring/schedule-preview') return { data: { data: [] } };
      return { data: config?.params?.endDate ? { dueDays: ['2455-01-31'], ends: true } : { dueDays: ['2455-01-31', '2455-02-28'], ends: false } };
    });
    renderEdit(31, '2455-01-31');
    const preview = within(screen.getByRole('region', { name: 'Jatuh tempo berikutnya' }));
    await waitFor(() => expect(preview.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['31 Jan 2455', '28 Feb 2455']));
    expect(get).toHaveBeenCalledWith('/recurring/schedule-preview', {
      params: { templateId: 'tpl-1', frequency: 'monthly', dayOfMonth: 31, nextRunDate: '2455-01-31', endDate: undefined },
    });
    fireEvent.change(endField(), { target: { value: '15/02/2455' } });
    expect(await preview.findByText('Sesudah itu template nonaktif otomatis.')).toBeInTheDocument();
    expect(preview.getAllByRole('listitem')).toHaveLength(1);
  });
});

// Audit #3: a journal line without an account or an amount was left out of the template.
it('stops on an incomplete journal line and says what it lacks', async () => {
  const incomplete = template(10, '2455-01-10');
  incomplete.templateData.items.push({ accountId: '', debit: '250000.00', credit: '0.00' }, { accountId: '', debit: '0.00', credit: '0.00' });
  renderModal(incomplete);
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Perubahan' }));
  expect(await screen.findByText('Baris 3: isi Akun.')).toBeInTheDocument();
  expect(put).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Hapus baris 3' }));
  expect((await saved()).templateData.items).toHaveLength(2);
});

describe('RecurringTemplateModal: cents of the journal lines (19)', () => {
  it('one cent apart is not saved', async () => {
    const tpl = template(10, '2455-01-10');
    tpl.templateData.items[0].debit = '100.10';
    tpl.templateData.items[1].credit = '100.09';
    renderModal(tpl);
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Perubahan' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(put).not.toHaveBeenCalled();
  });
});

// GET /coa answers the account tree, where a detail account sits under its group (47).
it('names the account of a stored line that sits under a group', async () => {
  const child = { id: 'a-1', accountNumber: '5.12', name: 'Biaya Konversi', isGroup: false, isActive: true };
  get.mockImplementation(async (url: string) => ({
    data: url === '/coa' ? [{ id: 'g-5', accountNumber: '5', name: 'Beban Pokok', isGroup: true, isActive: true, children: [child] }]
      : url === '/coa/flat' ? [{ id: 'g-5', accountNumber: '5', name: 'Beban Pokok', isGroup: true, isActive: true }, child]
      : { dueDays: [], ends: false },
  }));
  renderEdit(10, '2455-01-10');
  await waitFor(() => expect(screen.getByRole('combobox', { name: /akun baris 1/i })).toHaveTextContent('5.12 - Biaya Konversi'));
});
