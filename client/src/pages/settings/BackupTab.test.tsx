import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, rights } = vi.hoisted(() => ({ get: vi.fn(), rights: { superAdmin: false } }));
vi.mock('../../lib/api', () => ({ default: { get } }));
vi.mock('../../lib/permissions', () => ({ can: () => true, cap: () => true, isSuperAdmin: () => rights.superAdmin }));
vi.mock('../../components/settings/DemoDataCard', () => ({ DemoDataCard: () => null }));

import { BackupTab } from './BackupTab';

const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BackupTab /></QueryClientProvider>);
const WAIT = { timeout: 10_000 };
const ACTIONS = [/^Buat Cadangan$/, /^Unggah/, /^Pulihkan uji/, /^Reset Data$/];

beforeEach(() => get.mockReset().mockResolvedValue({ data: [{ filename: 'uji.sql.gz', size: 1, date: '2026-10-01T03:00:00Z' }] }));

describe('BackupTab', { timeout: 20_000 }, () => {
  it('offers a super-admin every backup action', async () => {
    rights.superAdmin = true;
    show();
    expect(await screen.findByRole('button', { name: /^Unduh uji/ }, WAIT)).toBeInTheDocument();
    for (const name of ACTIONS) expect(screen.getAllByRole('button', { name }), String(name)).toHaveLength(1);
  });

  it('tells everyone else who may use it, without asking the server', async () => {
    rights.superAdmin = false;
    show();
    expect(await screen.findByText('Hanya Super Admin yang dapat membuka dan mengelola cadangan.', {}, WAIT)).toBeInTheDocument();
    expect(screen.queryByText(/akan muncul di sini/)).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(get).not.toHaveBeenCalled();
  });
});
