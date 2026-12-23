import { describe, it, expect } from 'vitest';
import {
  PaymentRequestLineSchema,
  PaymentRequestPaySchema,
  PaymentRequestSettlementLineSchema,
  PaymentRequestSettlementPostSchema,
  PaymentRequestSettlementPreviewSchema,
} from '../schemas';

// The day decides the month an expense is booked in, so a day that does not exist must not roll over.

const LINE = { description: 'Tiket', amount: 1000 };
const DAY_FIELDS = [
  ['settlement preview', (d: string) => PaymentRequestSettlementPreviewSchema.safeParse({ settlementDate: d })],
  ['settlement post', (d: string) => PaymentRequestSettlementPostSchema.safeParse({ settlementDate: d })],
  ['settlement line', (d: string) => PaymentRequestSettlementLineSchema.safeParse({ ...LINE, expenseDate: d })],
  ['request line', (d: string) => PaymentRequestLineSchema.safeParse({ ...LINE, expenseDate: d })],
  ['payment', (d: string) => PaymentRequestPaySchema.safeParse({ cashAccountId: 'cash', paymentDate: d })],
] as const;

describe.each(DAY_FIELDS)('payment request days: %s', (_name, parse) => {
  it.each(['2026-13-45', '2026-02-31', '2026-02-29', '2026-04-31', '2026-01-00'])('refuses %s', (day) => {
    expect(parse(day).error?.issues.map((i) => i.message)).toEqual(['Tanggal tidak valid.']);
  });

  it('names the format first when it is not YYYY-MM-DD', () => {
    expect(parse('31/12/2026').error?.issues[0]?.message).toBe('Format tanggal harus YYYY-MM-DD.');
  });

  it.each(['2026-12-31', '2028-02-29'])('accepts %s', (day) => {
    expect(parse(day).success).toBe(true);
  });
});

it('the preview still takes no date (today)', () => {
  expect(PaymentRequestSettlementPreviewSchema.safeParse({}).success).toBe(true);
  expect(PaymentRequestSettlementPreviewSchema.safeParse({ settlementDate: null }).success).toBe(true);
});
