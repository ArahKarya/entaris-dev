import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const perms = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('../../../../lib/api', () => ({ default: { get: vi.fn(async () => ({ data: [] })), post: vi.fn() } }));
vi.mock('../../../../lib/permissions', () => ({
  can: (module: string, action = 'view') => perms.granted.has(`${module}:${action}`),
}));

import { ServiceLogModal } from './ServiceModals';

function signIn(...granted: string[]) {
  perms.granted = new Set(granted);
}

function renderModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ServiceLogModal assetId="v1" onClose={vi.fn()} onSaved={vi.fn()} />
    </QueryClientProvider>,
  );
}

const journalOption = () => screen.queryByRole('checkbox');

describe('ServiceLogModal: opsi posting jurnal (E7-R6)', () => {
  it('disembunyikan tanpa izin edit Pengajuan Dana', () => {
    signIn('ga_vehicle:edit');
    renderModal();
    expect(journalOption()).toBeNull();
  });

  it('tampil untuk pemegang izin edit Pengajuan Dana', () => {
    signIn('ga_vehicle:edit', 'payment_request:edit');
    renderModal();
    expect(journalOption()).not.toBeNull();
  });
});
