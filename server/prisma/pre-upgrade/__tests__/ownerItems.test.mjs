import { describe, expect, it } from 'vitest';
import { parseOwnerItems } from '../lib/zeroNotes.mjs';

describe('the owner file of items with Surat Jalan at Rp 0', () => {
  it('reads one decision per line: a Customer for goods of a Customer, gratis for free goods; comments and blank lines left out', () => {
    expect(parseOwnerItems('# pemilik\n\nTTP - 01 ; Customer A\nTTP - 01;Customer B\r\nLAIN-1;Gratis\n')).toEqual([
      { code: 'TTP - 01', owner: 'Customer A' }, { code: 'TTP - 01', owner: 'Customer B' }, { code: 'LAIN-1', owner: null },
    ]);
  });

  it('refuses a line it cannot read, naming it', () => {
    expect(() => parseOwnerItems('TTP-01;A\nTTP-02\n')).toThrow('baris 2');
    expect(() => parseOwnerItems('TTP-01;A;B\n')).toThrow('baris 1');
  });
});
