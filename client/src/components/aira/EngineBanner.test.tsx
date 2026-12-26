import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { signInAs } from '@/test/asUser';
import { EngineBanner } from './EngineBanner';
import type { EngineHealth } from './types';

const ok: EngineHealth = { configured: true, online: true, agenticEnabled: true, airaAccess: true, latencyMs: 1, acceptsPdf: false, checkedAt: '' };
const show = (over: Partial<EngineHealth>) => render(<MemoryRouter><EngineBanner health={{ ...ok, ...over }} checking={false} isAdmin onRetry={vi.fn()} /></MemoryRouter>);
const NO_ACCESS = /belum punya akses AIRA/;

describe('EngineBanner without AIRA access (102)', () => {
  it('says so on opening, with the way to User Management for who may edit users', () => {
    signInAs({ edit: ['users'] });
    show({ airaAccess: false });
    expect(screen.getByRole('alert')).toHaveTextContent(NO_ACCESS);
    expect(screen.getByRole('link', { name: 'Buka Manajemen Pengguna' })).toHaveAttribute('href', '/users');
  });

  it('gives no link to who may not, also while the engine is offline', () => {
    signInAs({ view: ['users'] });
    show({ airaAccess: false, online: false });
    expect(screen.getByRole('alert')).toHaveTextContent(NO_ACCESS);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('stays away when everything works, also with an older server that does not send it', () => {
    show({ airaAccess: undefined });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('names the switched-off service first', () => {
    show({ airaAccess: false, agenticEnabled: false });
    expect(screen.getByRole('alert')).toHaveTextContent('dinonaktifkan');
  });
});
