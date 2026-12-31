import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@/i18n';
import { SalesReturnApprovalSummary } from './SalesReturnApprovalSummary';

const view = { invoiceNumber: 'SJ-2026-0001', customerName: 'PT Pelanggan', reason: null, lines: [], values: null, problem: null };

describe('SalesReturnApprovalSummary', () => {
  it('names the source of a return before billing a Surat Jalan', () => {
    render(<SalesReturnApprovalSummary view={{ ...view, deliveryReturn: true }} loading={false} amount={null} />);
    expect(screen.getByText(/Surat Jalan/)).toBeInTheDocument();
    expect(screen.queryByText(/Invoice/)).toBeNull();
  });

  it('names the source of a return after billing an Invoice', () => {
    render(<SalesReturnApprovalSummary view={view} loading={false} amount={null} />);
    expect(screen.getByText(/Invoice/)).toBeInTheDocument();
    expect(screen.queryByText(/Surat Jalan/)).toBeNull();
  });
});
