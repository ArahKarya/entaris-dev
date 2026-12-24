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
const DANGEROUS = [/^Unggah/, /^Pulihkan uji/, /^Reset Data$/];

beforeEach(() => get.mockResolvedValue({ data: [{ filename: 'uji.sql.gz', size: 1, date: '2026-10-01T03:00:00Z' }] }));

describe('BackupTab', { timeout: 20_000 }, () => {
  it.each([true, false])('offers upload, restore and data reset to a super-admin only (super-admin: %s)', async (superAdmin) => {
    rights.superAdmin = superAdmin;
    show();
    expect(await screen.findByRole('button', { name: /^Unduh uji/ }, WAIT)).toBeInTheDocument();
    for (const name of DANGEROUS) expect(screen.queryAllByRole('button', { name }), String(name)).toHaveLength(superAdmin ? 1 : 0);
  });
});
