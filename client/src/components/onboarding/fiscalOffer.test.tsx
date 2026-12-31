/** Screen check M7: the wizard of a new installation offers the fiscal year of today. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post, get: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FiscalStep } from './OnboardingSteps';
import { yearToOffer } from './onboarding-state';

const y2026 = { id: 'fy-26', name: '2026', startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-12-31T00:00:00.000Z', isClosed: false };
const show = (years: typeof y2026[], today: string) =>
  render(<QueryClientProvider client={new QueryClient()}><FiscalStep years={years} loading={false} today={today} /></QueryClientProvider>);

beforeEach(() => post.mockReset());

describe('fiscal year of today in the wizard', () => {
  it('is offered only while no year holds today', () => {
    expect(yearToOffer([y2026], '2027-01-01')).toEqual({ name: '2027', startDate: '2027-01-01', endDate: '2027-12-31' });
    expect(yearToOffer([y2026], '2026-12-31')).toBeNull();
    expect(yearToOffer([{ ...y2026, isClosed: true }], '2026-06-01')).toBeNull();
    expect(yearToOffer([], '2027-03-04')).toMatchObject({ name: '2027' });
    expect(yearToOffer(undefined, '2027-03-04')).toBeNull();
  });

  it('on 1 January 2027 beside 2026 it creates 2027 with one press', async () => {
    post.mockResolvedValue({ data: { id: 'fy-27' } });
    show([y2026], '2027-01-01');
    expect(screen.getByText(/Belum ada tahun buku untuk hari ini/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Buat tahun buku 2027' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fiscal-years', { name: '2027', startDate: '2027-01-01', endDate: '2027-12-31' }));
  });

  it('says nothing more while 2026 holds today', () => {
    show([y2026], '2026-12-30');
    expect(screen.queryByRole('button', { name: /Buat tahun buku/ })).toBeNull();
  });
});
