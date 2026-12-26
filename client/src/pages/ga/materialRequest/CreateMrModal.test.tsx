import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import { CreateMrModal } from './CreateMrModal';

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: [] });
  post.mockReset();
});

it('a quantity that cannot be read stays when the item above it is removed, and stops the save (2)', async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CreateMrModal onClose={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Tambah baris' }));
  const quantities = () => screen.getAllByLabelText<HTMLInputElement>(/^Qty/);
  fireEvent.change(quantities()[1], { target: { value: '1.190.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Hapus barang #1' }));
  expect(quantities().map((el) => el.value)).toEqual(['1.190.5']);
  fireEvent.click(screen.getByRole('button', { name: 'Simpan MR' }));
  await new Promise((r) => setTimeout(r, 20));
  expect(post).not.toHaveBeenCalled();
});
