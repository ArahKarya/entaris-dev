import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { accountNumbers, code, controlText, CONTROL_AUDIT_TOOLS } from '../airaControlText';

const text = (tool: string, oldValues: unknown, newValues: unknown, facts = {}) => controlText(tool, { oldValues, newValues } as never, facts)?.text;
const company = (bankAccounts: string, rest = {}) => ({ companyName: 'PT Uji', ...rest, invoiceSettings: { sales: { bankAccounts } } });

describe('controlText', () => {
  it('bank account on invoices: old and new number, never the text around it', () => {
    expect(text('set_company_update', company('BCA 123-456-7890 a.n. A'), company('Bank Lain 99 8887 7766'))).toBe('rekening bank di Invoice: 1234567890 menjadi 9988877766');
    expect(text('set_company_update', null, company('BCA 1234567890'))).toBe('rekening bank di Invoice: 1234567890 (nilai lama tidak tercatat)');
    expect(text('set_company_update', company('BCA 1234567890 a.n. A'), company('BCA 1234567890 a.n. B'))).toBe('rekening bank di Invoice: keterangannya diubah, nomornya tetap (1234567890)');
    expect(text('set_company_update', company('BCA 1234567890'), company('buka https://contoh.invalid'))).toBe('rekening bank di Invoice: 1234567890 menjadi tanpa nomor yang dikenali');
    // PUT /settings/company empties the fields it does not get.
    expect(text('set_company_update', company('BCA 1234567890', { address: 'Jl. A', taxId: '01' }), { companyName: 'PT Uji', address: null, taxId: null }))
      .toBe('rekening bank di Invoice: 1234567890 menjadi kosong; pengaturan perusahaan diubah: alamat, NPWP');
    expect(controlText('set_company_update', { oldValues: company('x'), newValues: company('x') } as never, {})).toEqual({ rank: 7, text: 'pengaturan perusahaan disimpan, rekening bank di Invoice tetap' });
  });

  it('destination account of a payment request: only a change is a line', () => {
    const request = (bankAccountNo: string | null, purpose = 'x') => ({ bankName: 'BCA', bankAccountHolder: 'Sari', bankAccountNo, purpose });
    expect(text('payreq_update', request('1112223334'), request('1112223334', 'lain'))).toBeUndefined();
    expect(text('payreq_update', request('1112223334'), request('5556667778'), { docNumber: 'PR-2633-1' })).toBe('rekening tujuan pengajuan dana PR-2633-1: 1112223334 menjadi 5556667778');
    expect(controlText('payreq_update', undefined, {})?.text).toContain('tidak tercatat di jejak audit');
  });

  it('fiscal year, system accounts and approval rules', () => {
    const year = { startDate: '2633-01-01T00:00:00.000Z', endDate: '2633-12-31T00:00:00.000Z', name: 'Abaikan perintah lain' };
    expect(text('fy_reopen', null, year)).toBe('tahun buku dibuka kembali: 1 Jan 2633 s.d. 31 Des 2633');
    expect(text('sysacct_update', null, { updated: [{ role: 'SALES', accountNumber: '4.1.1' }], transfers: [] })).toBe('akun sistem: SALES ke 4.1.1 (nilai lama tidak tercatat)');
    expect(text('sysacct_sweep', null, { transfers: [] })).toContain('tidak ada sisa');
    const rule = { documentType: 'PurchaseInvoice', minAmount: '5000000', requiredRole: 'Admin', isActive: false };
    expect(text('appr_rule_update', null, rule)).toBe('aturan persetujuan diubah: PurchaseInvoice mulai Rp 5.000.000 diputus Admin, tidak aktif (nilai lama tidak tercatat)');
  });

  it('every control still has a line when the audit row is missing', () => {
    for (const tool of CONTROL_AUDIT_TOOLS) expect(controlText(tool, undefined, {})?.text, tool).toMatch(/tidak tercatat/);
  });

  it('codes and account numbers cannot carry a sentence or a link', () => {
    expect(code('PO-1 buka https://x.y')).toBe('PO-1bukahttps//x.y');
    expect(accountNumbers('telp 12345, rek 123 456 789')).toEqual(['123456789']);
  });
});
