import { describe, expect, it } from 'vitest';
import en from '@/locales/en/yearRepair.json';
import id from '@/locales/id/yearRepair.json';
import { readableCode } from './repairRequests';

const labelIn = (codes: Record<string, string>) => (key: string, fallback: string) => codes[key.replace('approvals.codes.', '')] ?? fallback;
const time = (iso: string) => `time ${iso.slice(0, 10)}`;

describe('readableCode (screen check M3)', () => {
  it('names the steps, causes and settings of a repair in both languages', () => {
    expect(readableCode('post-note-cost', labelIn(id.approvals.codes), time)).toBe('Jurnal HPP Surat Jalan');
    expect(readableCode('post-note-cost', labelIn(en.approvals.codes), time)).toBe('Post the cost of the Delivery Order');
    expect(readableCode('delivery_accrual_from', labelIn(en.approvals.codes), time)).toBe('First accrued month of Delivery Orders');
    expect(readableCode('accrual-not-started', labelIn(id.approvals.codes), time)).toBe('Akrual belum dimulai');
    expect(readableCode('apply', labelIn(id.approvals.codes), time)).toBe('Jalankan');
  });

  it('keeps document numbers and text, spaces an unknown code and formats a time', () => {
    expect(readableCode('DO-202612-0015', labelIn(id.approvals.codes), time)).toBe('DO-202612-0015');
    expect(readableCode('5 Kg ke Gudang A', labelIn(id.approvals.codes), time)).toBe('5 Kg ke Gudang A');
    expect(readableCode('void-only-old', labelIn(id.approvals.codes), time)).toBe('void only old');
    expect(readableCode('2027-01-01T05:14:00.000Z', labelIn(id.approvals.codes), time)).toBe('time 2027-01-01');
  });

  it('both languages know the same codes', () => {
    expect(Object.keys(en.approvals.codes).sort()).toEqual(Object.keys(id.approvals.codes).sort());
  });
});
