// What AIRA shows for a Surat Jalan of goods given away: the same figures the approval request is valued at
// (services/givenAwayValue.ts), read outside a transaction.

import { prisma } from '../lib/prisma';
import { givenAwayValue as valueIn, type GivenAwayValue, type NoteLine } from '../services/givenAwayValue';

export type { GivenAwayValue };

/** Cost and VAT of the lines delivered on `day`; the journal debits their sum to the expense of the note type. */
export async function givenAwayValue(lines: readonly NoteLine[], day: string): Promise<GivenAwayValue> {
  return valueIn(prisma, lines, day);
}
