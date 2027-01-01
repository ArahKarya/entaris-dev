import { describe, expect, it } from 'vitest';
import { parseOwnerItems, readOwnerItemsFile } from '../consignmentConversion';

describe('e12-consignment-conversion owner file', () => {
  it('keeps the goods of a Customer and leaves out the lines marked gratis', () => {
    expect(parseOwnerItems('# x\nTTP - 01;Customer A\nLAIN;gratis\nTTP - 01;Customer B\n')).toEqual([
      { code: 'TTP - 01', owner: 'Customer A' }, { code: 'TTP - 01', owner: 'Customer B' },
    ]);
  });

  it('refuses a line without a Customer and a run without the file', () => {
    expect(() => parseOwnerItems('TTP-01\n')).toThrow('items file line 1');
    expect(() => readOwnerItemsFile(undefined)).toThrow('needs --items <file>');
  });
});
