import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post, put, toast } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('../lib/api', () => ({ default: { get, post, put } }));
vi.mock('sonner', () => ({ toast }));
const perms = vi.hoisted(() => ({ caps: [] as string[] }));
vi.mock('../lib/permissions', async (orig) => ({
  ...(await orig<typeof import('../lib/permissions')>()),
  cap: (name: string) => perms.caps.includes(name),
}));

vi.mock('@/hooks/useSettled', () => ({ useSettled: () => true }));

import { ProductionRunModal } from './ProductionRunModal';

const items = [
  { id: 'i1', name: 'GKP', sku: 'GKP', unit: 'Kg', currentStock: 1000, averageCost: 100, type: 'RAW' },
  { id: 'i2', name: 'Beras', sku: 'BRS', unit: 'Kg', currentStock: 0, averageCost: 0, type: 'FINISHED' },
];
const payload = {
  date: '2026-10-14',
  warehouseId: 'w1',
  inputs: [{ itemId: 'i1', quantity: 100 }],
  outputs: [{ itemId: 'i2', quantity: 60, unitPrice: 0, isByProduct: false }],
  costs: [],
};

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  for (const m of [get, post, put, toast.success, toast.error, toast.warning]) m.mockReset();
  perms.caps = [];
  get.mockResolvedValue({ data: [] });
});

function renderModal(onClose = vi.fn(), over: Record<string, unknown> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ProductionRunModal
          isOpen
          onClose={onClose}
          items={items as never}
          prefillPayload={{ ...payload, ...over }}
          draft={{ id: 'd1', draftNumber: 'DPR-1' }}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return Object.assign(onClose, { invalidate });
}

describe('ProductionRunModal: Simpan & Posting', () => {
  it('menyimpan draft lalu memposting, dan menutup dialog', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
    post.mockResolvedValue({ data: { runNumber: 'PR-202610-0009' } });
    const onClose = renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /simpan & posting|save & post/i }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/inventory/production-runs/drafts/d1/post', undefined, { idempotencyKey: expect.stringMatching(/:post:d1$/) }));
    expect(put).toHaveBeenCalledTimes(1); // simpan dulu, baru posting
    expect(put.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
    expect(onClose).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalled();
  });

  it('jika posting gagal, draft tetap tersimpan dan user diberi tahu (bukan sukses palsu)', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
    post.mockRejectedValue({ response: { data: { error: 'Stok tidak cukup.' } } });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /simpan & posting|save & post/i }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(String(toast.error.mock.calls[0][0])).toContain('Stok tidak cukup.');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('"Simpan Draft" biasa tetap tidak memposting', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /^simpan draft$|^save draft$/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(post).not.toHaveBeenCalled();
  });

  it('jam shift yang belum lengkap (dibaca browser sebagai kosong) tidak ikut disimpan sebagai kosong', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /OEE/ }));
    const start = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    const validity = vi.spyOn(start, 'validity', 'get').mockReturnValue({ badInput: true } as ValidityState);
    const save = screen.getByRole('button', { name: /^simpan draft$|^save draft$/i });
    fireEvent.click(save);
    expect(start).toHaveFocus();
    expect(put).not.toHaveBeenCalled();
    save.focus();
    fireEvent.click(screen.getByRole('button', { name: /OEE/ })); // closing the panel would drop the field
    expect(start).toBeInTheDocument();
    expect(start).toHaveFocus();
    validity.mockRestore();
    fireEvent.click(save);
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
  });
});

describe('ProductionRunModal: the draft list after posting (21)', () => {
  it.each([
    ['sent', () => post.mockResolvedValue({ data: { pendingApproval: true } })],
    ['refused', () => post.mockRejectedValue({ response: { data: { error: 'Stok tidak cukup.' } } })],
  ])('is read again when the post is %s, so the row does not offer Posting any more', async (_name, answer) => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
    answer();
    const onClose = renderModal();
    fireEvent.click(await screen.findByRole('button', { name: 'Simpan & Posting' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const calls = onClose.invalidate.mock.calls.map(([f], i) => ({ key: f?.queryKey?.[0], order: onClose.invalidate.mock.invocationCallOrder[i] }));
    expect(Math.max(...calls.filter((c) => c.key === 'production-runs').map((c) => c.order))).toBeGreaterThan(post.mock.invocationCallOrder[0]);
  });
});

describe('ProductionRunModal: warnings before posting (79)', () => {
  const shortage = "Stok 'GKP' di gudang Utama saat ini 1.000 Kg, dibutuhkan 99.999 Kg. Dicek ulang saat posting.";
  const saveAndPost = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Simpan & Posting' }));
    return screen.findByRole('alertdialog');
  };

  it('a shortage is shown before the draft is posted, and posting needs a second yes', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' }, warnings: [shortage] } });
    post.mockResolvedValue({ data: { pendingApproval: true } });
    const onClose = renderModal();
    const dialog = await saveAndPost();
    expect(dialog).toHaveTextContent(shortage);
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tetap posting' }));
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('stopping there keeps the saved draft and posts nothing', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' }, warnings: [shortage] } });
    const onClose = renderModal();
    const dialog = await saveAndPost();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan sebagai draft saja' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post).not.toHaveBeenCalled();
  });

  it('more main output than input is a warning too, on saving a draft as well', async () => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' }, warnings: [] } });
    renderModal(vi.fn(), { outputs: [{ itemId: 'i2', quantity: 600, isByProduct: false }] });
    const text = 'Hasil utama 600 kg lebih banyak dari bahan 100 kg. Periksa lagi jumlahnya.';
    expect(await saveAndPost()).toHaveTextContent(text);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['equal weights (100.1 + 200.2 against 300.3) post without a question', 300.3, false],
    ['one gram more is still a warning', 300.301, true],
  ])('%s', async (_name, quantity, warned) => {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' }, warnings: [] } });
    post.mockResolvedValue({ data: { pendingApproval: true } });
    renderModal(vi.fn(), {
      inputs: [{ itemId: 'i1', quantity: 100.1 }, { itemId: 'i1', quantity: 200.2 }],
      outputs: [{ itemId: 'i2', quantity, isByProduct: false }],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Simpan & Posting' }));
    if (warned) {
      expect(await screen.findByRole('alertdialog')).toHaveTextContent('Hasil utama 300,301 kg lebih banyak dari bahan 300,3 kg.');
      expect(post).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(post).toHaveBeenCalledOnce());
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    }
  });
});

describe('ProductionRunModal: resubmit dengan bypass stok minus tersimpan', () => {
  const bypassPayload = { ...payload, allowNegativeStock: true, negativeStockReason: 'Stok fisik sudah ada, belum diinput' };

  function renderResubmit() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ProductionRunModal isOpen onClose={vi.fn()} items={items as never} prefillPayload={bypassPayload} resubmitRequestId="r1" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('tanpa capability, bypass dari payload lama dibuang agar resubmit tidak 403 terus', async () => {
    put.mockResolvedValue({ data: {} });
    renderResubmit();
    fireEvent.click(await screen.findByRole('button', { name: /^kirim ulang$|^resubmit$/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const [url, body] = put.mock.calls[0];
    expect(url).toBe('/approvals/requests/r1/resubmit');
    expect(body.payload.allowNegativeStock).toBe(false);
    expect(body.payload.negativeStockReason).toBeNull();
  });

  it('pemegang inventory.negative_stock tetap mengirim bypass beserta alasannya', async () => {
    perms.caps = ['inventory.negative_stock'];
    put.mockResolvedValue({ data: {} });
    renderResubmit();
    fireEvent.click(await screen.findByRole('button', { name: /^kirim ulang$|^resubmit$/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const body = put.mock.calls[0][1];
    expect(body.payload.allowNegativeStock).toBe(true);
    expect(body.payload.negativeStockReason).toBe('Stok fisik sudah ada, belum diinput');
  });
});

describe('ProductionRunModal: basis kg dan rendemen (E6-R5)', () => {
  it('karung (Pcs) keluar dari basis: rendemen 65% dari 10.000 kg, baris karung ditandai', async () => {
    const massItems = [...items, { id: 'i3', name: 'Karung', sku: 'KRG', unit: 'Pcs', currentStock: 400, averageCost: 1000, type: 'PACKAGING' }];
    const massPayload = {
      ...payload,
      inputs: [{ itemId: 'i1', quantity: 10000 }, { itemId: 'i3', quantity: 400 }],
      outputs: [{ itemId: 'i2', quantity: 6500, unitPrice: 0, isByProduct: false }],
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ProductionRunModal isOpen onClose={vi.fn()} items={massItems as never} prefillPayload={massPayload} draft={{ id: 'd1', draftNumber: 'DPR-1' }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const yieldStatus = await screen.findByText((_, el) => el?.getAttribute('role') === 'status' && /65,0%/.test(el.textContent ?? ''));
    expect(yieldStatus.textContent).toMatch(/6[.,]500 \/ 10[.,]000 kg/);
    expect(screen.getAllByText(/bukan satuan massa|not a mass unit/i)).toHaveLength(1);
  });
});

describe('ProductionRunModal: tarif dari master standar biaya (E6-R6)', () => {
  const standard = { id: 's1', name: 'Listrik', description: null, costSide: 'InputSide', basis: 'InputQty', defaultRate: 300, costAccountId: null, itemId: null };
  const costPayload = {
    ...payload,
    costs: [
      { standardId: 's1', description: 'Listrik', costSide: 'InputSide', basis: 'InputQty', rate: 300 },
      { standardId: null, description: 'Sewa genset', costSide: 'InputSide', basis: 'Fixed', rate: 250000 },
    ],
  };

  function renderCosts() {
    get.mockImplementation(async (url: string) => (url === '/inventory/production-cost-standards' ? { data: { data: [standard] } } : { data: [] }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ProductionRunModal isOpen onClose={vi.fn()} items={items as never} prefillPayload={costPayload} draft={{ id: 'd1', draftNumber: 'DPR-1' }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  const rateInput = (n: number) => screen.findByLabelText(new RegExp(`(Tarif biaya .* baris ${n}|cost rate, row ${n})$`, 'i'));

  it('tarif baris berstandar tidak bisa diubah; baris ad-hoc terkunci tanpa hak production.cost_adhoc', async () => {
    renderCosts();
    expect(await rateInput(1)).toBeDisabled();
    expect(await rateInput(2)).toBeDisabled();
  });

  it('pemegang production.cost_adhoc boleh mengubah baris ad-hoc, tidak baris berstandar', async () => {
    perms.caps = ['production.cost_adhoc'];
    renderCosts();
    expect(await rateInput(1)).toBeDisabled();
    expect(await rateInput(2)).toBeEnabled();
  });
});

describe('ProductionRunModal: HPP manual (E6-R7)', () => {
  function renderWith(p: Record<string, unknown>) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ProductionRunModal isOpen onClose={vi.fn()} items={items as never} prefillPayload={{ ...payload, ...p }} resubmitRequestId="r1" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  const typed = { outputs: [{ itemId: 'i2', quantity: 60, unitPrice: 150, isByProduct: false }] };

  it('a typed main price without a reason is refused in the form, not sent', async () => {
    perms.caps = ['production.hpp_override'];
    renderWith(typed);
    fireEvent.click(await screen.findByRole('button', { name: /^kirim ulang$|^resubmit$/i }));
    expect(await screen.findByText(/wajib disertai alasan|needs a reason/i)).toBeTruthy();
    expect(put).not.toHaveBeenCalled();
  });

  it('sends the reason with an override, and none without a manual valuation', async () => {
    perms.caps = ['production.hpp_override'];
    put.mockResolvedValue({ data: {} });
    renderWith({ hppOverride: 150, hppOverrideReason: 'Harga pasar beras turun' });
    fireEvent.click(await screen.findByRole('button', { name: /^kirim ulang$|^resubmit$/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].payload).toMatchObject({ hppOverride: 150, hppOverrideReason: 'Harga pasar beras turun' });
  });

  it('shows a refused manual valuation from the server in the form error list', async () => {
    perms.caps = ['production.hpp_override'];
    const error = 'HPP manual 150.00 melebihi HPP hitungan sistem 100.00 per satuan hasil utama.';
    put.mockRejectedValue({ response: { data: { error, code: 'PRODUCTION_HPP_ABOVE_COST' } } });
    renderWith({ hppOverride: 150, hppOverrideReason: 'Harga pasar beras turun' });
    fireEvent.click(await screen.findByRole('button', { name: /^kirim ulang$|^resubmit$/i }));
    expect(await screen.findByText(new RegExp(error.slice(0, 30)))).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('without production.hpp_override the override cannot be ticked', async () => {
    renderWith({});
    const box = await screen.findByRole('checkbox', { name: /isi hpp manual|enter cogs by hand/i });
    expect(box.hasAttribute('disabled') || box.getAttribute('data-disabled') !== null).toBe(true);
  });

  describe('editing a posted run', () => {
    const run = (over: Record<string, unknown>) => ({
      id: 'run1', runNumber: 'PR-1', date: '2026-10-14', notes: '', computedHpp: '120.000000', hppOverrideReason: 'Harga pasar beras turun',
      items: [
        { itemId: 'i1', lineType: 'Input', quantity: '100.000', warehouseId: 'w1' },
        { itemId: 'i2', lineType: 'Output', quantity: '60.000', unitPrice: '110.000000', priceIsManual: true, isByProduct: false, warehouseId: 'w1' },
      ],
      runCosts: [],
      ...over,
    });
    function renderEdit(editRun: Record<string, unknown>) {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <ProductionRunModal isOpen onClose={vi.fn()} items={items as never} editRun={editRun} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    }
    const overrideBox = () => screen.findByRole('checkbox', { name: /isi hpp manual|enter cogs by hand/i });

    it('a run with only typed main prices opens with the override unticked', async () => {
      perms.caps = ['production.hpp_override'];
      renderEdit(run({ hppManualOverride: true, hppOverridden: false }));
      expect((await overrideBox()).getAttribute('aria-checked')).toBe('false');
    });

    it('a run with a stored override opens with it ticked', async () => {
      perms.caps = ['production.hpp_override'];
      renderEdit(run({ hppManualOverride: true, hppOverridden: true, computedHpp: '100.000000' }));
      expect((await overrideBox()).getAttribute('aria-checked')).toBe('true');
    });
  });
});

// Audit #3: lines without an item, quantity, machine, duration or description were left out of the draft.
describe('ProductionRunModal: incomplete lines', () => {
  const save = () => fireEvent.click(screen.getByRole('button', { name: /^simpan draft$/i }));
  function renderWith(over: Record<string, unknown>) {
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <ProductionRunModal isOpen onClose={vi.fn()} items={items as never} prefillPayload={{ ...payload, ...over }} draft={{ id: 'd1', draftNumber: 'DPR-1' }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('says per section which line lacks what, and saves nothing', async () => {
    renderWith({
      inputs: [...payload.inputs, { itemId: 'i1', quantity: '' }],
      outputs: [...payload.outputs, { itemId: '', quantity: 5, isByProduct: false }],
      runMachines: [{ machineId: '', startAt: '2026-10-14T01:00:00.000Z', endAt: '2026-10-14T05:00:00.000Z' }],
      downtimes: [{ machineId: '', category: 'Setup', durationMin: null, reason: 'Ganti saringan' }],
      costs: [{ standardId: null, description: '', costSide: 'InputSide', basis: 'Fixed', rate: 5000 }],
    });
    await screen.findByRole('dialog');
    save();
    const alert = await screen.findByText(/Belum disimpan\. Lengkapi/);
    const text = alert.parentElement!.textContent;
    expect(text).toContain('Bahan Input');
    expect(text).toMatch(/baris 2: isi Qty\./);
    expect(text).toMatch(/baris 2: isi Item\./);
    expect(text).toMatch(/Mesin.*baris 1: isi Mesin\./);
    expect(text).toMatch(/Downtime.*baris 1: isi Durasi/);
    expect(text).toMatch(/Biaya.*baris 1: isi /);
    expect(put).not.toHaveBeenCalled();
  });

  it('skips blank lines, and names a by-product by its own line number', async () => {
    renderWith({
      inputs: [...payload.inputs, { itemId: '', quantity: '' }],
      outputs: [{ itemId: '', quantity: '', isByProduct: false }, ...payload.outputs, { itemId: 'i1', quantity: 5, isByProduct: true }],
    });
    await screen.findByRole('dialog');
    save();
    expect(await screen.findByText(/#?3/, { selector: '[role=alert] li' })).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it('a downtime with only a category still needs its minutes; an untouched one is skipped', async () => {
    renderWith({ downtimes: [
      { machineId: '', category: 'Breakdown', durationMin: null, reason: '' },
      { machineId: '', category: 'Setup', durationMin: null, reason: '' },
    ] });
    await screen.findByRole('dialog');
    save();
    expect(await screen.findByText(/^Downtime.*baris 2: isi Durasi/)).toBeInTheDocument();
    expect(screen.queryByText(/^Downtime.*baris 1/)).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('a manual cost needs its rate; a typed 0 is allowed, and a standard brings its own', async () => {
    perms.caps = ['production.cost_adhoc'];
    const cost = { costSide: 'InputSide', basis: 'Fixed', rate: null };
    renderWith({ costs: [
      { ...cost, standardId: null, description: 'Upah borongan' },
      { ...cost, standardId: 's1', description: 'Listrik' },
    ] });
    await screen.findByRole('dialog');
    save();
    expect(await screen.findByText(/baris 1: isi Tarif\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/baris 2: isi/)).toBeNull();
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/^Tarif biaya .* baris 1$/), { target: { value: '0' } });
    save();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1].costs).toHaveLength(2);
  });
});

describe('ProductionRunModal: a number that cannot be read (2)', () => {
  const save = () => fireEvent.click(screen.getByRole('button', { name: /^simpan draft$/i }));
  const panel = () => screen.getByRole('button', { name: /Data Produksi & OEE/ });
  const openWithDowntimes = async (count: number) => {
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /Data Produksi & OEE/ }));
    for (let i = 0; i < count; i += 1) fireEvent.click(screen.getByRole('button', { name: 'Tambah Downtime' }));
  };
  const minutes = (n: number) => screen.getByLabelText(`Durasi downtime ${n} (menit)`);
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('the OEE panel does not close over it', async () => {
    await openWithDowntimes(1);
    fireEvent.change(minutes(1), { target: { value: '1.190.5' } });
    fireEvent.click(panel());
    expect(minutes(1)).toHaveFocus();
    save();
    await settle();
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(minutes(1), { target: { value: '30' } });
    fireEvent.click(panel());
    expect(screen.queryByLabelText('Durasi downtime 1 (menit)')).not.toBeInTheDocument();
  });

  it('removing the line above it does not empty it', async () => {
    await openWithDowntimes(2);
    fireEvent.change(minutes(1), { target: { value: '30' } });
    fireEvent.change(minutes(2), { target: { value: '1.190.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hapus downtime 1' }));
    expect(minutes(1)).toHaveValue('1.190.5');
    save();
    await settle();
    expect(put).not.toHaveBeenCalled();
  });

  it('nor in the inputs, outputs and costs', async () => {
    perms.caps = ['production.cost_adhoc'];
    renderModal();
    await screen.findByRole('button', { name: /^simpan draft$/i });
    for (const [add, remove, field] of [
      ['Tambah Input', 'Hapus input 1', /^Qty/], ['Tambah Output', 'Hapus output 1', /^Qty/],
    ] as const) {
      const section = screen.getByRole('button', { name: add }).closest('section')!;
      fireEvent.click(within(section).getByRole('button', { name: add }));
      fireEvent.change(within(section).getAllByLabelText(field)[1], { target: { value: '1.190.5' } });
      fireEvent.click(within(section).getByRole('button', { name: new RegExp(remove, 'i') }));
      expect(within(section).getByLabelText(field)).toHaveValue('1.190.5');
    }
    const add = screen.getAllByRole('button', { name: 'Tambah Biaya' })[0];
    const section = add.closest('section')!;
    fireEvent.click(add);
    fireEvent.click(add);
    fireEvent.change(within(section).getAllByLabelText(/^Tarif biaya/)[1], { target: { value: '1.190.5' } });
    fireEvent.click(within(section).getAllByRole('button', { name: /Hapus/ })[0]);
    expect(within(section).getByLabelText(/^Tarif biaya/)).toHaveValue('1.190.5');
  });
});

describe('ProductionRunModal: a run for a Customer (step 12, rule 21)', () => {
  const PADDY_X = { id: 'px', baseItemId: 'i1', consignmentOwnerId: 'cust-x', code: 'GKP-T1', name: 'GKP (Titipan: Customer X)', unit: 'Kg', currentStock: 500, averageCost: 0 };
  const PADDY_B = { id: 'pb', baseItemId: 'i1', consignmentOwnerId: 'cust-b', code: 'GKP-T2', name: 'GKP (Titipan: Customer B)', unit: 'Kg', currentStock: 500, averageCost: 0 };
  beforeEach(() => {
    get.mockImplementation(async (url: string, config?: { params?: { ownerId?: string } }) => {
      if (url === '/inventory/items') {
        const rows = [PADDY_X, PADDY_B].filter((i) => i.consignmentOwnerId === config?.params?.ownerId);
        return { data: { data: rows, total: rows.length } };
      }
      if (url === '/parties') return { data: { data: [{ id: 'cust-x', name: 'Customer X', partyType: 'Customer' }], total: 1 } };
      return { data: [] };
    });
    put.mockResolvedValue({ data: { draft: { id: 'd1', draftNumber: 'DPR-1' } } });
  });

  const options = async (name: string) => {
    fireEvent.click(screen.getByRole('combobox', { name }));
    const found = (await screen.findAllByRole('option')).map((o) => o.textContent);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    return found.join('|');
  };

  it('offers that Customer goods and own goods, never those of another; the outputs are our own items', async () => {
    renderModal();
    const input = await screen.findByRole('combobox', { name: 'Item input 1' });
    expect(input).toBeInTheDocument();
    expect(await options('Item input 1')).not.toContain('Titipan');
    fireEvent.click(screen.getByRole('combobox', { name: 'Jasa maklon untuk Customer' }));
    fireEvent.click(await screen.findByText('Customer X'));
    fireEvent.click(screen.getByRole('combobox', { name: 'Item input 1' }));
    expect(await screen.findByRole('option', { name: new RegExp(PADDY_X.code) })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    const inputs = await options('Item input 1');
    expect(inputs).not.toContain(PADDY_B.name);
    expect(await options('Item output 1')).not.toContain('Titipan');
  });

  it('sends the Customer; a by-product goes out at Rp 0 and nothing can be priced', async () => {
    renderModal(vi.fn(), {
      consignmentOwnerId: 'cust-x', inputs: [{ itemId: 'px', quantity: 100 }],
      outputs: [{ itemId: 'i2', quantity: 60, isByProduct: false }, { itemId: 'i1', quantity: 5, isByProduct: true }],
    });
    expect(await screen.findByText('Milik Customer, bernilai Rp 0.')).toBeInTheDocument();
    expect(screen.queryByLabelText(/NRV/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^simpan draft$/i }));
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(put.mock.calls[0][1]).toMatchObject({
      consignmentOwnerId: 'cust-x', hppOverride: null,
      inputs: [{ itemId: 'px', quantity: 100 }], outputs: [{ itemId: 'i2', unitPrice: null }, { itemId: 'i1', unitPrice: 0, isByProduct: true }],
    });
  });

  it('shows a refusal about the owner in the form', async () => {
    put.mockRejectedValue({ response: { data: { code: 'CONSIGNMENT_INPUT_REQUIRED', error: 'Produksi untuk Customer X harus memakai minimal satu bahan titipan Customer itu.' } } });
    renderModal(vi.fn(), { consignmentOwnerId: 'cust-x' });
    fireEvent.click(await screen.findByRole('button', { name: /^simpan draft$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('minimal satu bahan titipan');
  });
});
