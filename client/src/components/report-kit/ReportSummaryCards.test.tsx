import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { formatPercentPoints } from '@/lib/format';
import { ReportSummaryCards } from './ReportSummaryCards';

it('86: a card prints its value once, percentages in the Indonesian number style', () => {
  render(<ReportSummaryCards items={[{ label: 'Kas', value: 12_500_000_000 }, { label: 'OEE', value: 88, formatted: formatPercentPoints(88) }]} />);
  expect(screen.getAllByText(/12\.500\.000\.000/)).toHaveLength(1);
  expect(screen.getAllByText('88,0%')).toHaveLength(1);
});
