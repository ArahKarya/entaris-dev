// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest';
import { renderToBuffer } from '@react-pdf/renderer';
import type { ReactElement } from 'react';
import i18n from '@/i18n';
import SalesReturnPDF from './SalesReturnPDF';
import { salesReturnFigures, type SalesReturnDetail } from '../salesReturn';

const doc: SalesReturnDetail = {
  id: 'r1', returnNumber: 'RN-1', date: '2026-04-01T00:00:00.000Z', status: 'Submitted', reason: 'Rusak',
  subtotal: '900000', taxAmount: '99000', pphAmount: '18000', totalReturn: '981000', arReducedAmount: '600000', creditCreatedAmount: '381000',
  customer: { id: 'c1', name: 'CV Maju' }, salesInvoice: { id: 'i1', invoiceNumber: 'INV-2', date: '2026-03-01T00:00:00.000Z' },
  items: [{ id: 'l1', itemName: 'Beras', quantity: '10', unit: 'Kg', rate: '100000', discount: '0', amount: '1000000' }],
};

describe('SalesReturnPDF', () => {
  afterAll(async () => { await i18n.changeLanguage('id'); });

  it('splits the lines, the Invoice adjustment and the taxes so they add up to the total', () => {
    const f = salesReturnFigures(doc);
    expect(f.adjustment).toBe(-100000);
    expect(f.gross + f.adjustment + f.tax - f.pph).toBe(f.total);
  });

  it.each(['id', 'en'])('renders in %s, posted and cancelled', async (lng) => {
    await i18n.changeLanguage(lng);
    for (const status of ['Submitted', 'Cancelled']) {
      const pdf = await renderToBuffer(<SalesReturnPDF doc={{ ...doc, status }} company={{ name: 'PT Contoh' }} /> as ReactElement<never>);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    }
  }, 30_000);
});
