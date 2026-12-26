// PR-8.C4: the GA service log (which can post a journal) sends one Idempotency-Key per opening.
// PR-8.C6: the journal option is shown only to holders of payment_request edit (E7-R6).
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const perms = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('../../../../lib/api', () => ({ default: { get, post } }));
vi.mock('../../../../lib/permissions', () => ({
  can: (module: string, action = 'view') => perms.granted.has(`${module}:${action}`),
}));

import { ServiceLogModal } from './ServiceModals';

const te = i18n.getFixedT(null, 'eam') as unknown as (key: string) => string;
const KEY_RE = /^[A-Za-z0-9:._-]{1,200}$/;

function signIn(...granted: string[]) {
  perms.granted = new Set(granted);
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockResolvedValue({ data: [] });
  post.mockResolvedValue({ data: { id: 'svc-1' } });
  signIn('ga_vehicle:edit');
});

function openModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ServiceLogModal assetId="v1" onClose={vi.fn()} onSaved={vi.fn()} />
    </QueryClientProvider>,
  );
}

function fillAndSave() {
  fireEvent.change(screen.getByLabelText(new RegExp(`^${te('fleet.field.date')}`)), { target: { value: '01/12/2026' } });
  fireEvent.change(screen.getByLabelText(te('fleet.serviceModals.description'), { exact: false }), { target: { value: 'Ganti oli' } });
  fireEvent.click(screen.getByRole('button', { name: te('fleet.form.save') }));
}

const keyOf = (call: unknown[]) => (call[2] as { idempotencyKey?: string } | undefined)?.idempotencyKey;

describe('ServiceLogModal Idempotency-Key', () => {
  it('a retry after a lost response carries the same key; a new opening takes a new one', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }));
    const first = openModal();
    fillAndSave();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: te('fleet.form.save') })).toHaveProperty('disabled', false));
    // A new press, not the second half of a double click.
    fireEvent.click(document.body);
    fireEvent.click(screen.getByRole('button', { name: te('fleet.form.save') }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    const key = keyOf(post.mock.calls[0]);
    expect(post.mock.calls[0][0]).toBe('/ga/vehicle/assets/v1/services');
    expect(key).toMatch(KEY_RE);
    expect(keyOf(post.mock.calls[1])).toBe(key);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);

    // The parent mounts the modal only while open: a later opening is a new mount and a new key.
    first.unmount();
    openModal();
    fillAndSave();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(keyOf(post.mock.calls[2])).toMatch(KEY_RE);
    expect(keyOf(post.mock.calls[2])).not.toBe(key);
  });
});

const journalOption = () => screen.queryByRole('checkbox');

describe('ServiceLogModal: opsi posting jurnal (E7-R6)', () => {
  it('disembunyikan tanpa izin edit Pengajuan Dana', () => {
    signIn('ga_vehicle:edit');
    openModal();
    expect(journalOption()).toBeNull();
  });

  it('tampil untuk pemegang izin edit Pengajuan Dana', () => {
    signIn('ga_vehicle:edit', 'payment_request:edit');
    openModal();
    expect(journalOption()).not.toBeNull();
  });
});
