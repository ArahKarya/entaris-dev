import { Prisma } from '@prisma/client';

/** Sum of money columns with two decimals, as text like a Decimal column in JSON. */
export function sumMoney(values: readonly Prisma.Decimal[]): string {
  return values.reduce((sum, v) => sum.plus(v), new Prisma.Decimal(0)).toFixed(2);
}
