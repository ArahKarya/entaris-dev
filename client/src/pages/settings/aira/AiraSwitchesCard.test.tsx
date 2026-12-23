import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, put } }));

import { AiraSwitchesCard } from './AiraSwitchesCard';

const NAME = 'Panggilan tulis wajib membawa kunci pengulangan';
const row = (key: string, over: object = {}) => ({ key, kind: 'pengaman', enabled: false, reason: null, changedAt: null, changedByName: null, ...over });
const view = (canChange: boolean, over: object = {}) => ({ data: { data: [row('wajib_kunci', over), row('tahan_sesudah_tak_pasti')], canChange } });
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AiraSwitchesCard /></QueryClientProvider>);
const WAIT = { timeout: 10_000 };

beforeEach(() => vi.clearAllMocks());

describe('AiraSwitchesCard', { timeout: 20_000 }, () => {
  it('switches an option on only after a reason of 10 characters and the typed word', async () => {
    get.mockResolvedValue(view(true));
    put.mockResolvedValue(view(true, { enabled: true, reason: 'Diminta direktur', changedAt: '2026-10-01T03:00:00Z', changedByName: 'Budi' }));
    show();
    expect(await screen.findAllByText('Mati', {}, WAIT)).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: `Nyalakan: ${NAME}` }));
    const confirm = () => screen.getByRole('button', { name: 'Nyalakan' });
    const [reason, word] = [screen.getByRole('textbox', { name: /Alasan/ }), screen.getByPlaceholderText('Ketik NYALAKAN')];
    fireEvent.change(word, { target: { value: 'NYALAKAN' } });
    fireEvent.change(reason, { target: { value: '  pendek   ' } });
    expect(confirm()).toBeDisabled();
    fireEvent.submit(word.closest('form')!);
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(reason, { target: { value: 'Diminta direktur' } });
    fireEvent.click(confirm());
    await waitFor(() => expect(put).toHaveBeenCalledWith('/ai/mcp/switches/wajib_kunci', { enabled: true, reason: 'Diminta direktur' }), WAIT);
    expect(await screen.findByText('Menyala', {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText(/Budi.*Diminta direktur/)).toBeInTheDocument();
  });

  it('shows the state without buttons to someone who is not a super-admin', async () => {
    get.mockResolvedValue(view(false));
    show();
    expect(await screen.findByText(NAME, {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText(/Hanya super-admin/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
