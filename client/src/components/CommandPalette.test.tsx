import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { CommandPalette } from './CommandPalette';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, patch: vi.fn(), post: vi.fn() } }));

const RECORDS = [
  { type: 'sales', id: '1', title: 'INV-001', subtitle: 'PT A', url: '/sales' },
  { type: 'sales', id: '2', title: 'INV-002', subtitle: 'PT B', url: '/sales' },
];

function stubStorage(user: object) {
  const data = new Map<string, string>([['user', JSON.stringify(user)]]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  });
}

const Path = () => { const l = useLocation(); return <p data-testid="path">{l.pathname + l.search}</p>; };

function open(user: object = { role: 'Admin', isSuperAdmin: true }) {
  stubStorage(user);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ThemeProvider><CommandPalette isOpen onClose={() => {}} /><Path /></ThemeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByRole('combobox');
}

const selected = () => screen.getAllByRole('option').filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent);
const later = { timeout: 5000 };

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  get.mockReset();
});

describe('CommandPalette: which row Enter opens', () => {
  it('selects the first document when the search answers, not AIRA', async () => {
    get.mockResolvedValue({ data: RECORDS });
    const input = await open();
    fireEvent.change(input, { target: { value: 'INV-00' } });
    await screen.findByRole('option', { name: /INV-001/ }, later);
    await waitFor(() => expect(selected()).toEqual([expect.stringContaining('INV-001')]));
    expect(document.getElementById(input.getAttribute('aria-activedescendant') ?? '')).toHaveTextContent('INV-001');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/sales?q=INV-001'));
  });

  // Addresses as server/src/services/globalSearch.ts sends them.
  it.each([
    ['purchase', 'PI/2026/001', '/purchase', '/purchase?q=PI%2F2026%2F001'],
    ['journal', 'JV-009', '/gl', '/gl?q=JV-009'],
    ['party', 'PT Maju & Jaya', '/parties', '/parties?q=PT%20Maju%20%26%20Jaya'],
    ['account', '1-1100 Kas Besar', '/coa', '/coa?q=1-1100'],
    ['item', 'BRS-01 Beras Premium', '/inventory', '/inventory?tab=items&q=BRS-01'],
    ['payment_request', 'PR-001', '/payment-requests/abc', '/payment-requests/abc'],
  ])('opens the screen of a %s with that record on it', async (type, title, url, target) => {
    get.mockResolvedValue({ data: [{ type, id: 'abc', title, subtitle: null, url }] });
    const input = await open();
    fireEvent.change(input, { target: { value: 'zzz-001' } });
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(title.split(' ')[0]) }, later));
    expect(screen.getByTestId('path').textContent).toBe(target);
  });

  it('keeps the row the person moved to when documents arrive later', async () => {
    let answer: (v: unknown) => void = () => {};
    get.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const input = await open();
    fireEvent.change(input, { target: { value: 'inv' } });
    await waitFor(() => expect(get).toHaveBeenCalled(), later);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const [mine] = selected();
    answer({ data: RECORDS });
    await screen.findByRole('option', { name: /INV-001/ }, later);
    expect(selected()).toEqual([mine]);
  });

  it('a pointer that only passes over the search field does not count as a choice', async () => {
    get.mockResolvedValue({ data: RECORDS });
    const input = await open();
    fireEvent.pointerMove(input);
    fireEvent.change(input, { target: { value: 'INV-00' } });
    await screen.findByRole('option', { name: /INV-001/ }, later);
    await waitFor(() => expect(selected()).toEqual([expect.stringContaining('INV-001')]));
  });

  it('does not open AIRA on Enter while documents are still being searched', async () => {
    get.mockImplementation(() => new Promise(() => {}));
    const input = await open();
    fireEvent.change(input, { target: { value: 'zzz-001' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('path')).toHaveTextContent(/^\/$/);
  });

  it('still asks AIRA when nothing is found', async () => {
    get.mockResolvedValue({ data: [] });
    const input = await open();
    fireEvent.change(input, { target: { value: 'zzz-001' } });
    await screen.findByText(/Tidak ada halaman atau data/, undefined, later);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/aira'));
  });
});

describe('CommandPalette: settings sections', () => {
  it.each([
    ['cadangan', 'Cadangan & Pemulihan', '/settings?tab=backup'],
    ['backup', 'Cadangan & Pemulihan', '/settings?tab=backup'],
    ['token', 'AIRA (MCP)', '/settings?tab=agentic'],
    ['tahun buku', 'Tahun Buku', '/settings?tab=fiscal'],
    ['ppn', 'Pajak', '/settings?tab=tax'],
  ])('"%s" finds the section %s', async (query, label, path) => {
    get.mockResolvedValue({ data: [] });
    const input = await open();
    fireEvent.change(input, { target: { value: query } });
    const row = (await screen.findAllByRole('option')).find((o) => o.textContent?.startsWith(label));
    expect(row).toBeDefined();
    fireEvent.click(row!);
    expect(screen.getByTestId('path')).toHaveTextContent(path);
  });

  it('shows no section the user cannot open', async () => {
    get.mockResolvedValue({ data: [] });
    const input = await open({ role: 'Staff', permissions: { settings: { view: true, edit: false } } });
    fireEvent.change(input, { target: { value: 'token' } });
    expect(screen.queryByRole('option', { name: /AIRA \(MCP\)/ })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'backup' } });
    expect(await screen.findByRole('option', { name: /Cadangan & Pemulihan/ })).toBeInTheDocument();
  });

  it('shows none without access to settings', async () => {
    get.mockResolvedValue({ data: [] });
    const input = await open({ role: 'Staff', permissions: { sales_invoice: { view: true, edit: false } } });
    fireEvent.change(input, { target: { value: 'backup' } });
    expect(screen.queryByRole('option', { name: /Cadangan/ })).not.toBeInTheDocument();
  });
});
