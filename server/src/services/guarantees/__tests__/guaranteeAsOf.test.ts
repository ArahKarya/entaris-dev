import Decimal from 'decimal.js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { openingHolding, type RoleTrail } from '../../ledger/roleAccountTrail';
import { guaranteeStanding, registerPerAccount, UNKNOWN_ACCOUNT, type GuaranteeFacts } from '../guaranteeAsOf';

const at = (day: string) => new Date(`${day}T03:00:00.000Z`);
const trail: RoleTrail = {
  role: 'PROJECT_GUARANTEE',
  steps: [{ fromAccountId: 'A', toAccountId: 'B', createdAt: at('2026-04-01'), day: '2026-04-01' }],
};

const guarantee = (over: Partial<GuaranteeFacts> = {}, day = '2026-02-01', writtenAt = '2026-02-01'): GuaranteeFacts => ({
  id: 'g', outFrom: day, isOpening: false, guaranteeAccountId: 'A',
  deposit: { day, writtenAt: at(writtenAt), amount: new Decimal(50), isCancelled: false, cancelledAt: null },
  settlements: [], ...over,
});
const settlement = (day: string, writtenAt: string, amount: number) => ({
  id: `s-${day}`, day, writtenAt: at(writtenAt), amount: new Decimal(-amount), returned: new Decimal(amount), forfeited: new Decimal(0),
  isCancelled: false, cancelledAt: null,
});
const figures = (facts: GuaranteeFacts[], asOf?: string) =>
  Object.fromEntries([...registerPerAccount(facts, trail, asOf)].map(([id, f]) => [id, [f.register.toNumber(), f.residue.toNumber()]]));

describe('registerPerAccount', () => {
  it('a guarantee dated after the day but moved before it leaves a residue on both accounts', () => {
    // Entered in February for June, moved in April: the reclass took it out of A before it came in.
    const future = guarantee({}, '2026-06-01');
    expect(figures([future], '2026-03-31')).toEqual({});
    expect(figures([future], '2026-05-31')).toEqual({ B: [0, 50], A: [0, -50] });
    expect(figures([future], '2026-06-01')).toEqual({ B: [50, 0] });
  });

  it('expects a settlement on the account that held the balance when it was written', () => {
    const g = guarantee({ settlements: [settlement('2026-03-15', '2026-05-01', 20)] });
    expect(figures([g], '2026-03-31')).toEqual({ A: [50, 0], B: [-20, 0] });
    expect(figures([g], '2026-05-31')).toEqual({ B: [30, 0] });
    expect(figures([g])).toEqual({ B: [30, 0] });
  });

  it('keeps guarantees without a stored account apart', () => {
    expect(figures([guarantee({ guaranteeAccountId: null })], '2026-12-31')).toEqual({ [UNKNOWN_ACCOUNT]: [50, 0] });
  });
});

describe('an opening guarantee', () => {
  // Registered in September, long after the move of April.
  const opening = (accountId: string, day = '2026-01-01') => guarantee({ isOpening: true, guaranteeAccountId: accountId }, day, '2026-09-01');

  it('starts on the stored account and follows the reclasses dated after its opening day', () => {
    expect(figures([opening('A')], '2026-03-31')).toEqual({ A: [50, 0] });
    expect(figures([opening('A')], '2026-04-01')).toEqual({ B: [50, 0] });
    expect(figures([opening('B')], '2026-03-31')).toEqual({ B: [50, 0] });
    expect(guaranteeStanding(opening('B'), trail, '2026-03-31')).toMatchObject({ holdingAccountId: 'B' });
    // The balance of the opening day already shows a move of that day.
    expect(openingHolding(trail, { accountId: 'A', day: '2026-04-01' })).toBe('A');
    expect(openingHolding(trail, { accountId: 'A', day: '2026-03-31' })).toBe('B');
  });

  it('follows a move of the opening day itself when the guarantee was registered before it', () => {
    const registered = (writtenAt: string) => guarantee({ isOpening: true }, '2026-04-01', writtenAt);
    expect(figures([registered('2026-03-31')])).toEqual({ B: [50, 0] });
    expect(figures([registered('2026-04-02')])).toEqual({ A: [50, 0] });
  });

  it('a settlement credits the account the balance was on when it was written', () => {
    const g = { ...opening('A'), settlements: [settlement('2026-03-15', '2026-09-02', 20)] };
    expect(figures([g], '2026-03-31')).toEqual({ A: [50, 0], B: [-20, 0] });
    expect(figures([g])).toEqual({ B: [30, 0] });
  });
});

describe('guaranteeStanding', () => {
  it('is null before the deposit and for a cancelled guarantee', () => {
    const g = guarantee();
    expect(guaranteeStanding(g, trail, '2026-01-31')).toBeNull();
    expect(guaranteeStanding({ ...g, deposit: { ...g.deposit, isCancelled: true } }, trail, '2026-12-31')).toBeNull();
    expect(guaranteeStanding(g, trail, '2026-12-31')).toMatchObject({ status: 'Disetor', holdingAccountId: 'B', comparedToGl: true });
  });
});
