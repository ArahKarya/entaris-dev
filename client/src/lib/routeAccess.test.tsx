/** UI/UX 32: a page without the right says so, and links to it are not links. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import i18n from '@/i18n';
import { StatCard } from '@/components/shared/stat-card';
import { PermRowLink } from '@/components/shared/perm-link';
import { PermRoute } from '@/components/shared/perm-route';
import { signInAs } from '@/test/asUser';
import { canOpen } from './routeAccess';

afterEach(async () => { vi.unstubAllGlobals(); await i18n.changeLanguage('id'); });

const visit = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/" element={<p>Dasbor</p>} />
      <Route path="/sales" element={<PermRoute module="sales_invoice"><p>Daftar Invoice</p></PermRoute>} />
      <Route path="/stock-opname" element={<PermRoute module="stock_opname" orModule="stock_opname_draft"><p>Opname</p></PermRoute>} />
    </Routes>
  </MemoryRouter>,
);

describe('access to pages', () => {
  it('names the page and stays there, in both languages', async () => {
    signInAs({ view: ['inventory'] });
    const { unmount } = visit('/sales');
    expect(screen.getByText('Anda tidak punya akses ke halaman ini')).toBeInTheDocument();
    expect(screen.getByText(/Invoice Penjualan/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ke Dasbor' })).toHaveAttribute('href', '/');
    unmount();
    await i18n.changeLanguage('en');
    visit('/sales');
    expect(screen.getByText('You do not have access to this page')).toBeInTheDocument();
  });

  it('opens it with the right, and the count page with the right on drafts alone', () => {
    signInAs({ view: ['sales_invoice'], edit: ['stock_opname_draft'] });
    visit('/sales').unmount();
    visit('/stock-opname');
    expect(screen.getByText('Opname')).toBeInTheDocument();
    expect([canOpen('/sales?partyId=1'), canOpen('/purchase'), canOpen('/stock-opname?tab=drafts'), canOpen('/payment-requests/1')]).toEqual([true, false, true, true]);
  });

  it('cards and rows lose their link, not their content', () => {
    signInAs({ view: ['reports'] });
    render(
      <MemoryRouter>
        <StatCard label="Uang Muka Supplier" value="Rp 5" href="/vendor-deposits" />
        <StatCard label="Laba" value="Rp 7" href="/reports/profit-loss" />
        <PermRowLink to="/purchase" className="row">PI-1</PermRowLink>
      </MemoryRouter>,
    );
    expect(screen.getByText('Rp 5')).toBeInTheDocument();
    expect(screen.getByText('PI-1').tagName).toBe('DIV');
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/reports/profit-loss']);
  });
});
