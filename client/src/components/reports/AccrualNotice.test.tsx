import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { AccrualNotice } from './AccrualNotice';

describe('AccrualNotice', () => {
  beforeEach(() => i18n.changeLanguage('id'));

  it('names the first accrued day, and the amount when the period has one', () => {
    render(<AccrualNotice from="2026-11-01" amount={3_600_000} />);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(/1 Nov(ember)? 2026/);
    expect(notice).toHaveTextContent('3.600.000');
  });

  it('leaves the amount out of a period without accrual', () => {
    render(<AccrualNotice from="2026-11-01" amount={0} />);
    expect(screen.getByRole('status')).not.toHaveTextContent('Rp');
  });

  it('shows nothing while the accrual is off', () => {
    const { container } = render(<AccrualNotice from={null} amount={0} />);
    expect(container).toBeEmptyDOMElement();
  });
});
