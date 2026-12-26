import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/i18n';
import { ReconciliationSummary } from '@/components/reconciliation/ReconciliationSummary';
import type { ReconciliationDetail } from '@/components/reconciliation/useReconciliationDetail';
import { StatCard } from './stat-card';

/** jsdom has no layout: these check the size steps, the browser run checks that nothing is cut (UI audit finding 18). */
describe('StatCard value', () => {
  const size = (value: React.ReactNode) => {
    const { container, unmount } = render(<StatCard label="Piutang" value={value} />);
    const { className } = container.querySelector('p.font-heading')!;
    unmount();
    return className;
  };

  it('keeps the full size for a short value and shrinks a long one in a narrow card', () => {
    expect(size('12')).toMatch(/(^| )text-\[28px\]/);
    expect(size('Rp 404,03 jt')).toMatch(/(^| )text-xl.*@\[11rem\]:text-\[28px\]/);
    expect(size('Rp 1.287.654.322')).toMatch(/(^| )text-lg.*@\[17rem\]:text-\[28px\]/);
    expect(size(<span className="text-warning-text">Rp 1.287.654.322</span>)).toBe(size('Rp 1.287.654.322'));
    expect(size('Rp 1.287.654.322')).toContain('[overflow-wrap:anywhere]');
  });
});

describe('ReconciliationSummary difference', () => {
  const show = (difference: number) => {
    const detail = { status: 'Draft', items: [], statementDate: '2026-12-01', bookBalance: 0, statementBalance: 0, difference } as unknown as ReconciliationDetail;
    render(<ReconciliationSummary detail={detail} />);
  };

  it('is short on the card with the exact amount under it', () => {
    show(404_032_000);
    expect(screen.getByText('Rp 404,03 jt')).toBeInTheDocument();
    expect(screen.getAllByText('Rp 404.032.000,00').length).toBeGreaterThan(0);
  });

  it('never reads as zero when cents are open', () => {
    show(0.4);
    expect(screen.getByText('Rp 0,4')).toBeInTheDocument();
  });
});
