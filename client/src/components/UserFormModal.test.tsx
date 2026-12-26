import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn() } }));
vi.mock('../lib/api', () => ({ default: { get, post, put: vi.fn() } }));

import UserFormModal from './UserFormModal';

describe('UserFormModal', { timeout: 30_000 }, () => {
  it('starts a new user without a role and does not save until one is chosen (106)', async () => {
    get.mockImplementation(async (url: string) => ({ data: url === '/roles/assignable' ? [{ key: 'Accountant', name: 'Akuntan' }] : { data: [] } }));
    render(<QueryClientProvider client={new QueryClient()}><UserFormModal isOpen onClose={vi.fn()} /></QueryClientProvider>);
    expect(await screen.findByRole('combobox', { name: /^Peran/ })).toHaveTextContent('Pilih peran');
    const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type(/^Nama lengkap/i, 'Budi Uji');
    type(/^(Username|Nama pengguna)/i, 'budi.uji');
    type(/^Email/i, 'budi@contoh.id');
    type(/^(Password|Kata sandi)/i, 'Rahasia1!');
    fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
    expect(await screen.findByText('Peran wajib dipilih.')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});
