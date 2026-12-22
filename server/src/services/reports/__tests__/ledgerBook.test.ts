import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';

const q = vi.hoisted(() => ({ accountTrial: vi.fn(), ledgerLines: vi.fn(), ledgerFirstPages: vi.fn() }));
vi.mock('../../ledger/ledgerQueries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ledger/ledgerQueries')>()),
  accountTrial: q.accountTrial,
  ledgerLines: q.ledgerLines,
  ledgerFirstPages: q.ledgerFirstPages,
}));

import {
  LEDGER_LIMIT_INVALID,
  compareBookOrder,
  computeLedgerBook,
  computeLedgerDetail,
  cursorParam,
  decodeAccountCursor,
  encodeAccountCursor,
  parsePageLimit,
} from '../ledgerBook';
import { LEDGER_CURSOR_INVALID } from '../../ledger/ledgerQueries';

const D = (v: number) => new Prisma.Decimal(v);
const signed = (debit: number, credit: number, balance: number) => ({ debit: D(debit), credit: D(credit), balance: D(balance) });

function trialRow(opening: number, debit: number, credit: number) {
  return {
    rootType: 'ASSET', opening: signed(opening > 0 ? opening : 0, opening < 0 ? -opening : 0, opening),
    debit: D(debit), credit: D(credit), closing: signed(0, 0, opening + debit - credit),
  };
}

function page(opening: number, debit: number, credit: number, truncated = false) {
  return {
    rootType: 'ASSET', opening: D(opening), pageOpening: D(opening), debit: D(debit), credit: D(credit),
    closing: D(opening + debit - credit), truncated, nextCursor: truncated ? 'next' : null,
    lines: [{
      id: 'l1', date: new Date('2405-03-10T03:00:00.000Z'), day: '2405-03-10', createdAt: new Date(), debit: D(debit), credit: D(0),
      balance: D(opening + debit), description: 'x', referenceType: 'JournalEntry', referenceId: 'je1',
      partyId: null, partyName: null, entryNumber: 'JV-1', sourceType: 'MANUAL',
    }],
  };
}

const account = (id: string, accountNumber: string, extra: Partial<{ isGroup: boolean; isActive: boolean }> = {}) => ({
  id, name: `Akun ${accountNumber}`, accountNumber, rootType: 'ASSET', isGroup: false, isActive: true, ...extra,
});

describe('parsePageLimit / cursorParam', () => {
  it('defaults a blank value and accepts whole numbers up to the max', () => {
    expect(parsePageLimit(undefined, 500, 5000)).toBe(500);
    expect(parsePageLimit('', 500, 5000)).toBe(500);
    expect(parsePageLimit('1', 500, 5000)).toBe(1);
    expect(parsePageLimit(' 5000 ', 500, 5000)).toBe(5000);
  });

  it.each(['0', '-1', '1.5', 'abc', '5001', ['1', '2']])('rejects %j with LEDGER_LIMIT_INVALID', (v) => {
    expect(() => parsePageLimit(v, 500, 5000)).toThrow(expect.objectContaining({ code: LEDGER_LIMIT_INVALID }));
  });

  it('reads one cursor string and rejects a repeated one', () => {
    expect(cursorParam(undefined)).toBeNull();
    expect(cursorParam('')).toBeNull();
    expect(cursorParam('abc')).toBe('abc');
    expect(() => cursorParam(['a', 'b'])).toThrow(expect.objectContaining({ code: LEDGER_CURSOR_INVALID }));
  });
});

describe('book order and account cursor', () => {
  it('orders numerically per segment, prefix first, numbers before text, then id', () => {
    const list = [
      account('b', '1.4.10'), account('c', 'IT-RF-KAS'), account('a', '1.4.2'), account('d', '1.4'),
      account('f', '5'), account('e', '5'), account('g', '10'), account('h', '1.A'),
    ];
    expect([...list].sort(compareBookOrder).map((a) => `${a.accountNumber}/${a.id}`)).toEqual([
      '1.4/d', '1.4.2/a', '1.4.10/b', '1.A/h', '5/e', '5/f', '10/g', 'IT-RF-KAS/c',
    ]);
  });

  it('round-trips the cursor and rejects a broken one', () => {
    const c = encodeAccountCursor({ accountNumber: '1.1.1', id: 'x' });
    expect(decodeAccountCursor(c)).toEqual({ accountNumber: '1.1.1', id: 'x' });
    for (const bad of ['!!', Buffer.from('[1,2]').toString('base64url'), Buffer.from('["a"]').toString('base64url'), Buffer.from('["","x"]').toString('base64url')]) {
      expect(() => decodeAccountCursor(bad)).toThrow(expect.objectContaining({ code: LEDGER_CURSOR_INVALID }));
    }
  });
});

describe('computeLedgerBook', () => {
  const findMany = vi.fn();
  const db = { account: { findMany, findUnique: vi.fn() }, $queryRaw: vi.fn() } as never;

  beforeEach(() => {
    q.accountTrial.mockReset();
    q.ledgerLines.mockReset();
    q.ledgerFirstPages.mockReset();
    findMany.mockReset();
  });

  it('lists accounts with an opening balance or a movement, group and inactive flagged, in pages', async () => {
    q.accountTrial.mockResolvedValue(new Map([
      ['cash', trialRow(500, 100, 90)],
      ['grp5', trialRow(0, 30, 0)],
      ['old', trialRow(70, 0, 0)],
      ['zero', trialRow(0, 0, 0)],
    ]));
    findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => [
      account('old', '1.9', { isActive: false }), account('grp5', '5', { isGroup: true }), account('cash', '1.1.1'),
    ].filter((a) => where.id.in.includes(a.id)));
    q.ledgerFirstPages.mockImplementation(async (_db: unknown, _range: unknown, trial: Map<string, unknown>) => new Map(
      [...trial.keys()].map((id) => [id, id === 'cash' ? page(500, 100, 90, true) : page(0, 30, 0)]),
    ));

    const first = await computeLedgerBook(db, { start: '2405-03-01', end: '2405-03-31' }, { accountCursor: null, accountLimit: 2, lineLimit: 200 });
    expect(findMany.mock.calls[0][0].where.id.in.sort()).toEqual(['cash', 'grp5', 'old']);
    expect(first.accounts.map((a) => a.accountId)).toEqual(['cash', 'old']);
    expect(first.truncated).toBe(true);
    expect(first.accounts[0]).toMatchObject({
      accountNumber: '1.1.1', openingBalance: 500, totalDebit: 100, totalCredit: 90, closingBalance: 510,
      truncated: true, nextCursor: 'next', isGroup: false, isActive: true,
    });
    expect(first.accounts[0].entries[0]).toMatchObject({ debit: 100, runningBalance: 600, entryNumber: 'JV-1', day: '2405-03-10' });
    expect(first.accounts[1]).toMatchObject({ isActive: false });
    // The page's lines in one call with the trial rows already read: no per-account query.
    expect(q.ledgerLines).not.toHaveBeenCalled();
    expect(q.ledgerFirstPages).toHaveBeenCalledTimes(1);
    const [, range, pageTrial, limit] = q.ledgerFirstPages.mock.calls[0];
    expect([range, [...pageTrial.keys()], limit]).toEqual([{ start: '2405-03-01', end: '2405-03-31' }, ['cash', 'old'], 200]);
    expect(pageTrial.get('cash').opening.balance.toNumber()).toBe(500);

    const second = await computeLedgerBook(db, { start: '2405-03-01', end: '2405-03-31' }, { accountCursor: first.nextAccountCursor, accountLimit: 2, lineLimit: 200 });
    expect(second.accounts.map((a) => a.accountId)).toEqual(['grp5']);
    expect(second.accounts[0]).toMatchObject({ isGroup: true, totalDebit: 30 });
    expect(second).toMatchObject({ truncated: false, nextAccountCursor: null });
  });

  it('ledger detail answers null for an unknown account', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    expect(await computeLedgerDetail({ account: { findUnique } } as never, 'nope', {}, { cursor: null, limit: 500 })).toBeNull();
    expect(q.ledgerLines).not.toHaveBeenCalled();
  });

  it('ledger detail hands the loaded account to ledgerLines (one account lookup)', async () => {
    const cash = account('cash', '1.1.1');
    const findUnique = vi.fn().mockResolvedValue(cash);
    q.ledgerLines.mockResolvedValue(page(500, 100, 90));
    const out = await computeLedgerDetail({ account: { findUnique } } as never, 'cash', {}, { cursor: null, limit: 500 });
    expect(out).toMatchObject({ accountId: 'cash', closingBalance: 510 });
    expect(q.ledgerLines.mock.calls[0][1]).toBe(cash);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });
});
