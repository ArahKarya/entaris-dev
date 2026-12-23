// Pure rules of the employee advance sub-ledger (E8-R11): open cash book amounts, the account an advance
// stands on per day, and the standing of each employee.
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { advancesPerAccount, advanceStandings, openAmounts, type AdvanceFacts, type RequestAdvance } from '../employeeAdvanceLedger';
import type { AdvanceOpening, PostedAdvanceRow } from '../cashBookEmployee';
import type { RoleTrail } from '../ledger/roleAccountTrail';

const at = (day: string) => new Date(`${day}T09:00:00+07:00`);
const amounts = (...list: number[]) => list.map((a) => new Decimal(a));

function request(over: Partial<RequestAdvance> & { cleared?: Array<{ day: string; amount: Decimal }> } = {}): RequestAdvance {
  const day = over.day ?? '2472-12-20';
  return {
    id: 'r1', number: 'PP-1', employeeId: 'andi', description: 'Dinas', settlementStatus: 'OPEN', accountId: 'old', journalEntryId: 'j1',
    postedAt: at(day), day, amount: new Decimal(5), cleared: [], ...over,
  };
}
function row(amount: number, day: string, over: Partial<PostedAdvanceRow> = {}): PostedAdvanceRow {
  return {
    id: `row-${day}`, number: 'DKB-1 #1', employeeId: 'budi', description: 'Kasbon', accountId: 'old', journalEntryId: `j-${day}`,
    postedAt: at(day), day, amount: new Decimal(amount), ...over,
  };
}
const opening = (amount: number, day: string, createdAt = at('2473-02-01')): AdvanceOpening =>
  ({ id: `op-${day}`, employeeId: 'budi', notes: 'Kasbon lama', accountId: 'old', day, createdAt, amount: new Decimal(amount) });
const facts = (requests: RequestAdvance[], cashBook: PostedAdvanceRow[] = [], openings: AdvanceOpening[] = []): AdvanceFacts =>
  ({ requests, cashBook, openings });
const moved = (day: string): RoleTrail => ({ role: 'EMPLOYEE_ADVANCE', steps: [{ fromAccountId: 'old', toAccountId: 'new', createdAt: at(day), day }] });
const STAYS: RoleTrail = { role: 'EMPLOYEE_ADVANCE', steps: [] };
const perAccount = (f: AdvanceFacts, trail: RoleTrail, asOf: string) =>
  Object.fromEntries([...advancesPerAccount(f, trail, asOf)].map(([id, a]) => [id, a.toNumber()]));

describe('openAmounts', () => {
  it.each([
    ['nothing returned', [2, 3], [2, 3]],
    ['a return closes the oldest advance first', [2, 3, -2.5], [0, 2.5, 0]],
    ['everything returned', [2, -2], [0, 0]],
    ['returned more than advanced', [2, -1, -3], [0, 0, -2]],
    ['no rows', [], []],
  ])('%s', (_label, given, open) => {
    expect(openAmounts(amounts(...given)).map((a) => a.toNumber())).toEqual(open);
  });
});

describe('advancesPerAccount', () => {
  it('moves an advance with its role from the day of the reclass', () => {
    const f = facts([request()], [row(2, '2472-12-28')]);
    expect(perAccount(f, moved('2473-01-05'), '2472-12-31')).toEqual({ old: 7 });
    expect(perAccount(f, moved('2473-01-05'), '2473-01-05')).toEqual({ new: 7 });
  });

  it('counts a settlement where its advance stands that day, also one written after the move and dated before it', () => {
    const f = facts([request({ cleared: [{ day: '2472-12-24', amount: new Decimal(5) }] })]);
    expect(perAccount(f, moved('2473-01-05'), '2472-12-23')).toEqual({ old: 5 });
    expect(perAccount(f, moved('2473-01-05'), '2472-12-31')).toEqual({ old: 0 });
    expect(perAccount(f, moved('2473-01-05'), '2473-01-10')).toEqual({ new: 0 });
  });

  it('keeps a cash book row written after the move on the account it posted to', () => {
    const f = facts([], [row(2, '2472-12-28', { accountId: 'new', postedAt: at('2473-01-06') })]);
    expect(perAccount(f, moved('2473-01-05'), '2472-12-31')).toEqual({ new: 2 });
  });

  it('follows an opening balance only over the moves after its day', () => {
    const f = facts([], [], [opening(3, '2473-01-05')]);
    expect(perAccount(f, moved('2473-01-10'), '2473-01-04')).toEqual({});
    expect(perAccount(f, moved('2473-01-10'), '2473-01-09')).toEqual({ old: 3 });
    expect(perAccount(f, moved('2473-01-10'), '2473-01-10')).toEqual({ new: 3 });
    expect(perAccount(f, moved('2473-01-05'), '2473-01-10')).toEqual({ old: 3 });
  });

  it('follows a move of its own day when the opening was registered before it', () => {
    const f = facts([], [], [opening(3, '2473-01-05', new Date('2473-01-05T08:00:00+07:00'))]);
    expect(perAccount(f, moved('2473-01-05'), '2473-01-05')).toEqual({ new: 3 });
  });

  it('leaves out what is dated later', () => {
    expect(perAccount(facts([request()], [row(2, '2472-12-28')]), STAYS, '2472-12-19')).toEqual({});
  });
});

describe('advanceStandings', () => {
  it('lists open documents per employee, the largest balance first', () => {
    const f = facts(
      [request({ cleared: [{ day: '2473-01-10', amount: new Decimal(5) }] })],
      [row(2, '2472-12-01'), row(4, '2472-12-11'), row(-3, '2472-12-15')],
    );
    expect(advanceStandings(f, '2472-12-31')).toMatchObject([
      { employeeId: 'andi', oldestDays: 11, documents: [{ source: 'REQUEST', number: 'PP-1' }] },
      { employeeId: 'budi', oldestDays: 20, documents: [{ source: 'CASH_BOOK', day: '2472-12-11' }] },
    ]);
    const [budi, ...others] = advanceStandings(f, '2473-01-10');
    expect(others).toEqual([]);
    expect([budi.balance, budi.requestBalance, budi.cashBookBalance, budi.documents[0].remaining].map(Number)).toEqual([3, 0, 3, 3]);
  });

  it('a cash book return closes the opening balance before a later advance', () => {
    const f = facts([], [row(2, '2472-12-11'), row(-4, '2472-12-15')], [opening(3, '2472-12-01')]);
    const [budi] = advanceStandings(f, '2472-12-31');
    expect([budi.balance, budi.cashBookBalance].map(Number)).toEqual([1, 1]);
    expect(budi.documents).toMatchObject([{ source: 'CASH_BOOK', day: '2472-12-11' }]);
    expect(advanceStandings(f, '2472-12-10')).toMatchObject([
      { employeeId: 'budi', documents: [{ source: 'OPENING', number: null, journalEntryId: null, description: 'Kasbon lama' }] },
    ]);
  });

  it('puts rows without an employee first, each on its own', () => {
    const nobody = { employeeId: null };
    const f = facts([request()], [row(2, '2472-12-01', nobody), row(-2, '2472-12-05', nobody)]);
    const [first] = advanceStandings(f, '2472-12-31');
    expect(first.employeeId).toBeNull();
    expect(Number(first.balance)).toBe(0);
    expect(first.documents.map((d) => Number(d.remaining))).toEqual([2, -2]);
  });
});
