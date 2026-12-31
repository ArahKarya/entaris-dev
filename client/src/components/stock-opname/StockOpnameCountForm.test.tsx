import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError, info: vi.fn() } }));

// The pause before the confirm button works has its own test (OpnamePostDialog.test.tsx).
vi.mock('@/hooks/useSettled', () => ({ useSettled: () => true }));

import { StockOpnameCountForm } from './StockOpnameCountForm';

const GKP = { itemId: 'item-gkp', code: 'GKP', name: 'Gabah Kering Panen', unit: 'Kg', systemStock: 10000 };
const BRS = { itemId: 'item-brs', code: 'BRS', name: 'Beras', unit: 'Kg', systemStock: 500 };

/** System stock answers, one per GET /stock-opname/system-stock call (the last one repeats). */
let stockAnswers: (typeof GKP)[][] = [];
const systemStockCalls = () => get.mock.calls.filter(([url]) => url === '/stock-opname/system-stock');

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  toastError.mockReset();
  stockAnswers = [[GKP, BRS]];
  post.mockResolvedValue({ data: {} });
  get.mockImplementation(async (url: string, config?: { params?: { date?: string } }) => {
    if (url.startsWith('/warehouses')) return { data: { data: [{ id: 'wh-1', code: 'GU', name: 'Gudang Utama', isDefault: true }] } };
    if (url === '/stock-opname/system-stock') {
      const items = stockAnswers.length > 1 ? stockAnswers.shift()! : stockAnswers[0];
      return { data: { warehouseId: 'wh-1', date: config?.params?.date, items } };
    }
    if (url === '/parties') return { data: { data: [], total: 0 } };
    return { data: {} };
  });
});

function renderForm(onSuccess = vi.fn(), onDraft = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <StockOpnameCountForm breadcrumb={null} canPost onBack={vi.fn()} onSuccess={onSuccess} onDraft={onDraft} />
    </QueryClientProvider>,
  );
  return { onSuccess, onDraft };
}

const countInput = (name: string) => screen.findByLabelText(`Stok aktual ${name}`);
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Simpan & Proses' }));
/** Submits and answers the question the form asks before it posts. */
const submitAndConfirm = async () => {
  submit();
  fireEvent.click(await screen.findByRole('button', { name: 'Ya, posting' }));
};
const rowOf = (name: string) => screen.getByText(name).closest('tr')!;

describe('StockOpnameCountForm: stock as of the count date (E3-R11)', () => {
  it('loads the system stock of the warehouse for the count date, without a unit cost column', async () => {
    renderForm();
    await countInput(GKP.name);
    const [, config] = systemStockCalls()[0];
    expect(config.params).toMatchObject({ warehouseId: 'wh-1', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(screen.getByText('Stok Sistem per Tanggal')).toBeInTheDocument();
    expect(screen.queryByText(/Nilai\/Satuan/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Nilai per satuan/)).not.toBeInTheDocument();
  });

  it('reloads the system stock when the date changes', async () => {
    renderForm();
    await countInput(GKP.name);
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2117-06-30' } });
    await waitFor(() => expect(systemStockCalls().some(([, c]) => c.params.date === '2117-06-30')).toBe(true));
  });

  it('sends only the lines the user filled in, each with the system stock the form showed', async () => {
    const { onSuccess } = renderForm();
    fireEvent.change(await countInput(GKP.name), { target: { value: '9990' } });
    await submitAndConfirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/stock-opname');
    expect(body).toMatchObject({ warehouseId: 'wh-1' });
    expect(body.items).toEqual([{ itemId: GKP.itemId, actualStock: 9990, expectedSystemStock: 10000 }]);
    expect(body.items[0]).not.toHaveProperty('unitCost');
    // The stock as of the date was loaded again right before the post.
    expect(systemStockCalls().length).toBe(2);
    expect(onSuccess).toHaveBeenCalled();
  });

  it('untouched lines are not a difference: with nothing filled in nothing is sent', async () => {
    renderForm();
    await countInput(GKP.name);
    submit();
    expect(toastError).toHaveBeenCalledWith('Isi stok aktual minimal satu item.');
    expect(post).not.toHaveBeenCalled();
  });

  it('a stock that moved before submit marks the line in place and does not send', async () => {
    stockAnswers = [[GKP, BRS], [{ ...GKP, systemStock: 8000 }, BRS]];
    renderForm();
    fireEvent.change(await countInput(GKP.name), { target: { value: '9990' } });
    submit();
    expect(await screen.findByText('Stok sistem berubah dari 10.000 ke 8.000. Periksa lagi hitungannya.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    // The row now shows the reloaded system stock; the next submit sends it as the expected stock.
    expect(within(rowOf(GKP.name)).getByText('8.000')).toBeInTheDocument();
    await submitAndConfirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].items).toEqual([{ itemId: GKP.itemId, actualStock: 9990, expectedSystemStock: 8000 }]);
  });

  it('409 OPNAME_STOCK_CHANGED marks the listed lines in place and reloads the system stock', async () => {
    post.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          error: 'Stok sistem 1 item berubah sejak form dibuka (Gabah Kering Panen).',
          code: 'OPNAME_STOCK_CHANGED',
          items: [{ itemId: GKP.itemId, itemName: GKP.name, expectedSystemStock: '10000', systemStock: '8000' }],
        },
      },
    });
    // Before submit: unchanged (10.000); after the 409: the reload sees 8.000.
    stockAnswers = [[GKP, BRS], [GKP, BRS], [{ ...GKP, systemStock: 8000 }, BRS]];
    const { onSuccess } = renderForm();
    fireEvent.change(await countInput(GKP.name), { target: { value: '9990' } });
    await submitAndConfirm();
    expect(await screen.findByText('Stok sistem berubah dari 10.000 ke 8.000. Periksa lagi hitungannya.')).toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('1 item berubah'));
    await waitFor(() => expect(within(rowOf(GKP.name)).getByText('8.000')).toBeInTheDocument());
    expect(systemStockCalls().length).toBe(3);
    expect(onSuccess).not.toHaveBeenCalled();
    // Editing the marked line clears the mark.
    fireEvent.change(await countInput(GKP.name), { target: { value: '7990' } });
    expect(screen.queryByText(/Stok sistem berubah dari/)).not.toBeInTheDocument();
  });

  it('other errors show the server message', async () => {
    post.mockRejectedValueOnce({ response: { status: 409, data: { error: 'Ada opname lebih baru.', code: 'OPNAME_LATER_COUNT_EXISTS' } } });
    renderForm();
    fireEvent.change(await countInput(BRS.name), { target: { value: '0' } });
    await submitAndConfirm();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Ada opname lebih baru.'));
    expect(post.mock.calls[0][1].items).toEqual([{ itemId: BRS.itemId, actualStock: 0, expectedSystemStock: 500 }]);
  });

  it('saves an unfinished count as a draft; a line whose stock moved keeps the stock it was counted against', async () => {
    stockAnswers = [[GKP, BRS], [{ ...GKP, systemStock: 8000 }, BRS]];
    const { onDraft, onSuccess } = renderForm();
    fireEvent.change(await countInput(GKP.name), { target: { value: '9990' } });
    submit();
    await screen.findByText('Stok sistem berubah dari 10.000 ke 8.000. Periksa lagi hitungannya.');
    post.mockResolvedValueOnce({ data: { id: 'draft-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Draft' }));
    await waitFor(() => expect(onDraft).toHaveBeenCalledWith('draft-1'));
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/stock-opname/drafts');
    expect(body).toMatchObject({ warehouseId: 'wh-1', items: [{ itemId: GKP.itemId, actualStock: 9990, expectedSystemStock: 10000 }] });
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('points to the open draft of the warehouse', async () => {
    const answer = get.getMockImplementation()!;
    get.mockImplementation(async (url: string, config) => (url === '/stock-opname/drafts' ? { data: { data: [{ id: 'draft-1', draftNumber: 'DSO-1' }] } } : answer(url, config)));
    const { onDraft } = renderForm();
    expect(await screen.findByText(/masih punya draft terbuka \(DSO-1\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Buka draft' }));
    expect(onDraft).toHaveBeenCalledWith('draft-1');
  });
});

describe('StockOpnameCountForm: the question before posting (63)', () => {
  const typo = async () => {
    const done = renderForm();
    fireEvent.change(await countInput(GKP.name), { target: { value: '3' } });
    fireEvent.change(await countInput(BRS.name), { target: { value: '510' } });
    submit();
    return { ...done, dialog: await screen.findByRole('alertdialog') };
  };

  it('shows what goes up and down, marks the large difference, and posts nothing yet', async () => {
    const { dialog } = await typo();
    expect(dialog).toHaveTextContent('2 baris dihitung: 1 lebih, 1 kurang, 0 sesuai.');
    const [first, second] = within(dialog).getAllByRole('listitem');
    expect(first).toHaveTextContent('Gabah Kering Panen');
    expect(first).toHaveTextContent('10.000 → 3 Kg');
    expect(first).toHaveTextContent('-9.997 Kg');
    expect(first).toHaveTextContent('Selisih besar');
    expect(second).toHaveTextContent('+10 Kg');
    expect(second).not.toHaveTextContent('Selisih besar');
    expect(post).not.toHaveBeenCalled();
  });

  it('back to the count: nothing is posted and the counts are still there', async () => {
    const { dialog } = await typo();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Periksa lagi' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(post).not.toHaveBeenCalled();
    expect(await countInput(GKP.name)).toHaveValue('3');
  });
});

describe('StockOpnameCountForm: a count that cannot be read (2)', () => {
  const search = (text: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } });
  const unreadable = async () => {
    renderForm();
    fireEvent.change(await countInput(GKP.name), { target: { value: '1.190.5' } });
  };

  it('stays on the screen when the user searches for the next item, and stops both saves', async () => {
    await unreadable();
    search('Beras');
    expect(await countInput(GKP.name)).toHaveValue('1.190.5');
    expect(screen.getByRole('alert')).toHaveTextContent('tidak terbaca');
    fireEvent.change(await countInput(BRS.name), { target: { value: '490' } });
    submit();
    fireEvent.click(screen.getByRole('button', { name: 'Simpan Draft' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(post).not.toHaveBeenCalled();
    expect(await countInput(GKP.name)).toHaveFocus();
  });

  it('does not leave while it is being corrected, only at the next search', async () => {
    await unreadable();
    search('Beras');
    fireEvent.change(await countInput(GKP.name), { target: { value: '1190' } });
    expect(await countInput(GKP.name)).toHaveValue('1.190');
    search('Bera');
    expect(screen.queryByLabelText(`Stok aktual ${GKP.name}`)).not.toBeInTheDocument();
    await submitAndConfirm();
    await waitFor(() => expect(post.mock.calls[0]?.[1].items).toEqual([{ itemId: GKP.itemId, actualStock: 1190, expectedSystemStock: 10000 }]));
  });

  it('is still there with its error after the stock of another date was loaded', async () => {
    await unreadable();
    fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: '2117-06-30' } });
    expect(screen.queryByLabelText(`Stok aktual ${GKP.name}`)).not.toBeInTheDocument();
    expect(await countInput(GKP.name)).toHaveValue('1.190.5');
    expect(screen.getByRole('alert')).toHaveTextContent('tidak terbaca');
    fireEvent.change(await countInput(BRS.name), { target: { value: '490' } });
    submit();
    await new Promise((r) => setTimeout(r, 20));
    expect(post).not.toHaveBeenCalled();
  });
});

describe('StockOpnameCountForm: consigned goods of a Customer (step 12, rule 22)', () => {
  const PADDY = { itemId: 'item-x', code: 'GKP-T1', name: 'Gabah (Titipan: Customer X)', unit: 'Kg', systemStock: 4000 };
  const chooseOwner = async () => {
    fireEvent.click(screen.getByRole('combobox', { name: 'Barang yang dihitung' }));
    fireEvent.click(await screen.findByText('Customer X'));
  };

  beforeEach(() => {
    get.mockImplementation(async (url: string, config?: { params?: { ownerPartyId?: string } }) => {
      if (url.startsWith('/warehouses')) return { data: { data: [{ id: 'wh-1', code: 'GU', name: 'Gudang Utama', isDefault: true }] } };
      if (url === '/parties') return { data: { data: [{ id: 'cust-x', name: 'Customer X', partyType: 'Customer' }], total: 1 } };
      if (url === '/stock-opname/system-stock') return { data: { items: config?.params?.ownerPartyId === 'cust-x' ? [PADDY] : [GKP] } };
      if (url === '/stock-opname/shrinkage') {
        return { data: { months: 12, reasonMin: 10, items: [{ itemId: PADDY.itemId, ratePct: 6, basis: 'ITEM', runCount: 3, takenQty: 0, limitQty: 240 }] } };
      }
      if (url === '/stock-opname/drafts') {
        return { data: { data: [{ id: 'd-own', draftNumber: 'DSO-1', ownerParty: null }, { id: 'd-b', draftNumber: 'DSO-2', ownerParty: { id: 'cust-b', name: 'B' } }] } };
      }
      return { data: {} };
    });
  });

  it('counts the goods of the chosen Customer alone; a small difference needs a reason too', async () => {
    renderForm();
    await countInput(GKP.name);
    expect(await screen.findByText(/DSO-1/)).toBeInTheDocument();
    await chooseOwner();
    const input = await countInput(PADDY.name);
    expect(screen.queryByText(GKP.name)).not.toBeInTheDocument();
    // The open drafts are of our own goods and of another Customer.
    expect(screen.queryByText(/DSO-/)).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '3950' } });
    expect(await screen.findByText(/Setiap selisih barang titipan wajib diberi alasan/)).toBeInTheDocument();
    submit();
    expect(toastError).toHaveBeenCalledWith(`Isi alasan setiap selisih barang titipan: ${PADDY.name}.`);
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(`Alasan selisih ${PADDY.name}`), { target: { value: 'tercecer saat bongkar' } });
    await submitAndConfirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({
      ownerPartyId: 'cust-x', items: [{ itemId: PADDY.itemId, actualStock: 3950, expectedSystemStock: 4000, reason: 'tercecer saat bongkar' }],
    });
  });
});
