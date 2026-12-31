/** The release-day check of the fiscal years: the next year must exist, cover the whole calendar year and be open. */
import { describe, expect, it } from 'vitest';
import { yearGates } from '../lib/gates.mjs';

const year = (name, first, last, closed = false) => ({ name, first, last, closed });
const Y2025 = year('2025', '2025-01-01', '2025-12-31', true);
const Y2026 = year('2026', '2026-01-01', '2026-12-31');
const nextYearGate = (years) => yearGates(years, 2026)[1];

describe('yearGates, the year after', () => {
  it('passes when 2027 runs from 1 January to 31 December and is open', () => {
    const gate = nextYearGate([Y2025, Y2026, year('2027', '2027-01-01', '2027-12-31')]);
    expect(gate.ok).toBe(true);
    expect(gate.text).toContain('2027-01-01 s.d. 2027-12-31');
  });

  it('fails while 2027 is missing', () => {
    const gate = nextYearGate([Y2025, Y2026]);
    expect(gate.ok).toBe(false);
    expect(gate.text).toContain('Tahun buku 2027 belum ada');
  });

  it('fails when 2027 does not cover the whole calendar year', () => {
    const gate = nextYearGate([Y2025, Y2026, year('2027', '2027-01-01', '2027-06-30')]);
    expect(gate.ok).toBe(false);
    expect(gate.text).toContain('2027-01-01 s.d. 2027-06-30');
    expect(gate.text).toContain('1 Januari s.d. 31 Desember 2027');
  });

  it('fails when 2027 is closed', () => {
    const gate = nextYearGate([Y2025, Y2026, year('2027', '2027-01-01', '2027-12-31', true)]);
    expect(gate.ok).toBe(false);
    expect(gate.text).toContain('sudah ditutup');
  });
});
