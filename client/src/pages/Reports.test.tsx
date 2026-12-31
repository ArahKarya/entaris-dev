/** The hub of reports: every card has a page behind it, and shows only with the right that page asks for. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { can } = vi.hoisted(() => ({ can: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ can }));

import appSource from '../App.tsx?raw';
import { matchRoute } from '@/app/routes';
import Reports from './Reports';

const show = () => render(<MemoryRouter><Reports /></MemoryRouter>);
const cards = () => screen.getAllByRole('link').map((a) => a.getAttribute('href')!);

describe('all reports', () => {
  beforeEach(() => can.mockReset().mockReturnValue(true));

  it('every card opens a page of the app under the right of its route', () => {
    show();
    expect(cards()).toContain('/reports/asset-disposals');
    for (const path of cards()) {
      expect(appSource, path).toContain(`<Route path="${path}" element={<PermRoute module="${matchRoute(path)!.module}">`);
    }
  });

  it('the asset disposals follow the right of Aset Tetap, not the one of the reports', () => {
    can.mockImplementation((module: string) => module !== 'fixed_assets');
    show();
    expect(cards()).toContain('/reports/tax');
    expect(cards()).not.toContain('/reports/asset-disposals');
  });
});
