import { describe, expect, it } from 'vitest';
import { buildPaymentWhere } from '../paymentWhere';

describe('buildPaymentWhere', () => {
  it('lists every payment without filters', () => {
    expect(buildPaymentWhere({ page: '1', limit: '50' })).toEqual({ ok: true, where: {} });
  });

  it('builds party, type, status and number filters', () => {
    expect(buildPaymentWhere({ partyId: 'p1', paymentType: 'Receive', status: 'Submitted', search: ' PAY-7 ' })).toEqual({
      ok: true,
      where: {
        partyId: 'p1', paymentType: 'Receive', status: 'Submitted',
        OR: [{ paymentNumber: { contains: 'PAY-7', mode: 'insensitive' } }, { referenceNo: { contains: 'PAY-7', mode: 'insensitive' } }],
      },
    });
  });

  it('refuses an unknown type or status', () => {
    expect(buildPaymentWhere({ paymentType: 'Terima' })).toEqual({ ok: false, error: 'Tipe pembayaran tidak dikenal.' });
    expect(buildPaymentWhere({ status: 'x' })).toEqual({ ok: false, error: 'Status pembayaran tidak dikenal.' });
  });
});
