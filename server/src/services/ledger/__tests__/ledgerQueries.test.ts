import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { makeAutoTx } from '../../../__tests__/helpers/autoTx';
import { businessUtcOffset } from '../../../utils/businessDate';
import {
  LEDGER_CURSOR_INVALID, LEDGER_PAGE_MAX, LEDGER_PARTY_MIXED_ROOT_TYPES, REPORT_DAY_INVALID, REPORT_RANGE_INVALID,
  accountBalancesAsOf, accountTrial, decodeLedgerCursor, documentNetsByDay, documentNetsByDaySql, documentNetsSql, encodeLedgerCursor,
  ledgerFirstLinesSql, ledgerFirstPages, ledgerLines,
  ledgerLinesSql, ledgerPageSql, ledgerTotalsSql, movementsSql, partyBalancesAsOf, rangeBounds, scopeSql, trialSql,
} from '../ledgerQueries';

const flat = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');
const D = (v: number | string) => new Prisma.Decimal(v);

describe('rangeBounds', () => {
  it('maps inclusive business days to a half-open WIB range', () => {
    const b = rangeBounds({ start: '2402-03-01', end: '2402-03-31' });
    expect(b.gte?.toISOString()).toBe('2402-02-28T17:00:00.000Z'); // 2402 is not a leap year
    expect(b.lt?.toISOString()).toBe('2402-03-31T17:00:00.000Z');
    // A row at 23:30 WIB on 31 March (16:30 UTC) is inside; 00:00 WIB on 1 April is not.
    expect(new Date('2402-03-31T23:30:00+07:00') < b.lt!).toBe(true);
    expect(new Date('2402-04-01T00:00:00+07:00') < b.lt!).toBe(false);
  });

  it('leaves a missing end unbounded and a missing start open', () => {
    expect(rangeBounds({})).toEqual({ gte: undefined, lt: undefined });
    expect(rangeBounds({ end: '2402-01-31' }).gte).toBeUndefined();
  });

  it('refuses malformed days and a start after the end, with codes', () => {
    for (const day of ['2402-02-30', '2402-13-01', '31/03/2402', '']) {
      expect(() => rangeBounds({ start: day })).toThrow(expect.objectContaining({ code: REPORT_DAY_INVALID }));
    }
    expect(() => rangeBounds({ start: '2402-04-01', end: '2402-03-31' }))
      .toThrow(expect.objectContaining({ code: REPORT_RANGE_INVALID }));
  });
});

describe('scopeSql', () => {
  it('always reads active rows only and binds ids as parameters', () => {
    const sql = scopeSql({ accountIds: ['a1', 'a2'], partyIds: ['p1'] });
    expect(flat(sql)).toBe('ale.is_cancelled = false AND ale.account_id IN (?,?) AND ale.party_id IN (?)');
    expect(sql.values).toEqual(['a1', 'a2', 'p1']);
    expect(flat(scopeSql())).toBe('ale.is_cancelled = false');
  });

  it('matches nothing for an empty account or party list', () => {
    expect(flat(scopeSql({ accountIds: [] }))).toContain('AND false');
    expect(flat(scopeSql({ partyIds: [] }))).toContain('AND false');
  });

  it('drops journals of the excluded sources, never rows without a journal or without a source', () => {
    const sql = scopeSql({ excludeSourceTypes: ['OPENING', 'DEPRECIATION'] });
    const text = flat(sql);
    expect(text).toContain('NOT EXISTS ( SELECT 1 FROM journal_entries je');
    expect(text).toContain("ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id");
    expect(text).toContain('AND (je.source_type::text IN (?,?)))');
    expect(sql.values).toEqual(['OPENING', 'DEPRECIATION']);
    expect(flat(scopeSql({ excludeSourceTypes: [] }))).toBe('ale.is_cancelled = false');
  });

  it('FY_CLOSE drops every close journal by the closeJournals rule, untagged CLOSE- numbers too', () => {
    const mixed = scopeSql({ excludeSourceTypes: ['OPENING', 'FY_CLOSE'] });
    expect(flat(mixed)).toContain("AND (je.source_type::text IN (?) OR (je.source_type = 'FY_CLOSE' OR je.entry_number LIKE 'CLOSE-%')))");
    expect(mixed.values).toEqual(['OPENING']);
    const only = scopeSql({ excludeSourceTypes: ['FY_CLOSE'] });
    expect(flat(only)).toContain("AND ((je.source_type = 'FY_CLOSE' OR je.entry_number LIKE 'CLOSE-%')))");
    expect(only.values).toEqual([]);
  });

  it('keeps the rows of documents that touch every listed account set (cash journals)', () => {
    const sql = scopeSql({ inDocumentsTouching: [['c1', 'c2'], ['f1']] });
    const text = flat(sql);
    expect(text.match(/EXISTS \( SELECT 1 FROM accounting_ledger_entries doc/g)).toHaveLength(2);
    expect(text).toContain('doc.reference_type = ale.reference_type AND doc.reference_id = ale.reference_id');
    expect(text).toContain('AND doc.is_cancelled = false AND doc.account_id IN (?,?))');
    expect(sql.values).toEqual(['c1', 'c2', 'f1']);
    expect(flat(scopeSql({ inDocumentsTouching: [[]] }))).toBe('ale.is_cancelled = false AND false');
    expect(flat(scopeSql({ inDocumentsTouching: [] }))).toBe('ale.is_cancelled = false');
  });

  it('leaves out documents whose every active row is on the given accounts (a cash-to-cash transfer)', () => {
    const sql = scopeSql({ accountIds: ['c1', 'c2'], excludeDocumentsOnlyOn: ['c1', 'c2'] });
    const text = flat(sql);
    expect(text).toContain('EXISTS ( SELECT 1 FROM accounting_ledger_entries doc');
    expect(text).toContain('doc.reference_type = ale.reference_type AND doc.reference_id = ale.reference_id');
    expect(text).toContain('doc.is_cancelled = false AND doc.account_id NOT IN (?,?))');
    expect(sql.values).toEqual(['c1', 'c2', 'c1', 'c2']);
    expect(flat(scopeSql({ excludeDocumentsOnlyOn: [] }))).toBe('ale.is_cancelled = false');
  });

  it('combines both document filters: each keeps its own subquery and bound accounts', () => {
    const sql = scopeSql({ inDocumentsTouching: [['c1', 'c2']], excludeDocumentsOnlyOn: ['c1', 'c2'], excludeSourceTypes: ['OPENING'] });
    const text = flat(sql);
    expect(text.match(/EXISTS \( SELECT 1 FROM accounting_ledger_entries doc/g)).toHaveLength(2);
    expect(text).toContain('AND doc.is_cancelled = false AND doc.account_id NOT IN (?,?)) AND NOT EXISTS');
    expect(text).toMatch(/AND doc\.is_cancelled = false AND doc\.account_id IN \(\?,\?\)\)$/);
    expect(sql.values).toEqual(['c1', 'c2', 'OPENING', 'c1', 'c2']);
  });
});

describe('aggregate SQL', () => {
  const lt = new Date('2402-04-01T00:00:00+07:00');
  const gte = new Date('2402-03-01T00:00:00+07:00');

  it('balances: one GROUP BY per account up to the bound, no take', () => {
    const sql = movementsSql({ lt }, { accountIds: ['a1'] });
    const text = flat(sql);
    expect(text).toContain('FROM accounting_ledger_entries ale JOIN accounts a ON a.id = ale.account_id');
    expect(text).toContain('ale.date < ?');
    expect(text).toContain('GROUP BY ale.account_id, a."rootType"');
    expect(text).not.toMatch(/LIMIT|balance\b/);
    expect(sql.values).toEqual(['a1', lt]);
  });

  it('movements: bounded on both sides only where given', () => {
    expect(movementsSql({ gte, lt }).values).toEqual([gte, lt]);
    expect(flat(movementsSql({ lt }))).not.toContain('ale.date >=');
  });

  it('trial: opening and range in one pass with FILTER; no start means no opening', () => {
    const text = flat(trialSql({ gte, lt }));
    expect(text).toContain('SUM(ale.debit) FILTER (WHERE ale.date < ?)');
    expect(text).toContain('SUM(ale.debit) FILTER (WHERE ale.date >= ?)');
    expect(flat(trialSql({ lt }))).toContain('FILTER (WHERE false)');
  });

  it('document nets: one row per journal over the shared row scope, with the extra predicates', () => {
    const sql = documentNetsSql({ gte, lt }, { accountIds: ['a1'] }, [Prisma.sql`ale.reference_id = je.id`]);
    expect(flat(sql)).toContain(
      'SUM(ale.debit - ale.credit) AS net FROM accounting_ledger_entries ale '
      + 'WHERE ale.is_cancelled = false AND ale.account_id IN (?) AND ale.date >= ? AND ale.date < ? AND ale.reference_id = je.id '
      + 'GROUP BY ale.reference_type, ale.reference_id',
    );
    expect(sql.values).toEqual(['a1', gte, lt]);
  });

  it('document nets per day: each document netted, then positive and negative nets summed per WIB day', () => {
    const sql = documentNetsByDaySql({ gte, lt }, { accountIds: ['c1', 'c2'] });
    const text = flat(sql);
    expect(text).toContain("to_char((ale.date + ?::interval), 'YYYY-MM-DD') AS day");
    expect(text).toContain('ale.reference_type, ale.reference_id, SUM(ale.debit - ale.credit) AS net');
    expect(text).toContain('GROUP BY 1, 2, 3 ) doc WHERE doc.net <> 0 GROUP BY doc.day ORDER BY doc.day');
    expect(text).toContain('SUM(doc.net) FILTER (WHERE doc.net > 0)');
    expect(text).toContain('-SUM(doc.net) FILTER (WHERE doc.net < 0)');
    expect(text).not.toMatch(/LIMIT/);
    expect(sql.values).toEqual([businessUtcOffset(), 'c1', 'c2', gte, lt]);
  });
});

describe('ledger cursor', () => {
  it('round-trips a line position', () => {
    const p = { date: new Date('2402-03-31T16:30:00.000Z'), createdAt: new Date('2402-04-02T01:02:03.004Z'), id: 'ale-1' };
    expect(decodeLedgerCursor(encodeLedgerCursor(p))).toEqual(p);
  });

  it('refuses anything else with a code', () => {
    const bad = ['x', Buffer.from('[1,2,3]').toString('base64url'), Buffer.from('["a","b","c"]').toString('base64url')];
    for (const c of bad) expect(() => decodeLedgerCursor(c)).toThrow(expect.objectContaining({ code: LEDGER_CURSOR_INVALID }));
  });

  it('pages in (date, created_at, id) order strictly after the cursor and asks one extra row', () => {
    const p = { date: new Date('2402-03-01T00:00:00Z'), createdAt: new Date('2402-03-01T00:00:00Z'), id: 'z' };
    const sql = ledgerLinesSql('acc', { gte: new Date(0) }, p, 500);
    const text = flat(sql);
    expect(text).toContain('(ale.date, ale.created_at, ale.id) > (?, ?, ?)');
    expect(text).toContain('ORDER BY ale.date, ale.created_at, ale.id LIMIT ?');
    expect(sql.values.at(-1)).toBe(501);
    expect(flat(ledgerTotalsSql('acc', {}, p))).toContain('(ale.date, ale.created_at, ale.id) <= (?, ?, ?)');
    expect(flat(ledgerTotalsSql('acc', {}, null))).not.toContain('<= (');
  });

  it('reads the first lines of many accounts in one statement, a LATERAL read with a limit per account', () => {
    const sql = ledgerFirstLinesSql(['a1', 'a2'], { gte: new Date(0), lt: new Date(1) }, 200);
    const text = flat(sql);
    expect(text).toContain('FROM unnest(ARRAY[?,?]::text[]) AS acc(id) CROSS JOIN LATERAL (');
    expect(text).toContain('WHERE ale.is_cancelled = false AND ale.account_id = acc.id AND ale.date >= ? AND ale.date < ?');
    expect(text).toContain('ORDER BY ale.date, ale.created_at, ale.id LIMIT ?) l ORDER BY acc.id, l.date, l."createdAt", l.id');
    expect(sql.values.slice(0, 2)).toEqual(['a1', 'a2']);
    expect(sql.values.at(-1)).toBe(201);
  });

  it('reads the totals and the page lines in one statement, ordered by the line position', () => {
    const text = flat(ledgerPageSql('acc', {}, null, 10));
    expect(text).toMatch(/^ SELECT t\.\*, l\.\* FROM \( SELECT COALESCE/);
    expect(text).toContain(') t LEFT JOIN ( SELECT ale.id');
    expect(text).toMatch(/\) l ON true ORDER BY l\.date, l\."createdAt", l\.id$/);
  });
});

describe('results are Decimal and signed by root type', () => {
  it('accountBalancesAsOf', async () => {
    const { tx } = makeAutoTx({
      $queryRaw: () => [
        { accountId: 'cash', rootType: 'ASSET', debit: D('100.10'), credit: D('30.05') },
        { accountId: 'ap', rootType: 'LIABILITY', debit: '20', credit: '70.5' },
      ],
    });
    const m = await accountBalancesAsOf(tx, '2402-03-31');
    expect(m.get('cash')?.balance.toFixed(2)).toBe('70.05');
    expect(m.get('ap')?.balance.toFixed(2)).toBe('50.50');
    expect(m.get('ap')?.debit).toBeInstanceOf(Prisma.Decimal);
  });

  it('accountTrial: closing = opening + range', async () => {
    const { tx } = makeAutoTx({
      $queryRaw: () => [{ accountId: 'rev', rootType: 'REVENUE', openingDebit: 0, openingCredit: '500', debit: '10', credit: '90' }],
    });
    const row = (await accountTrial(tx, { start: '2402-03-01', end: '2402-03-31' })).get('rev')!;
    expect(row.opening.balance.toString()).toBe('500');
    expect(row.closing.debit.toString()).toBe('10');
    expect(row.closing.credit.toString()).toBe('590');
    expect(row.closing.balance.toString()).toBe('580');
  });

  it('partyBalancesAsOf: sums each party over root types, rows without a party under null', async () => {
    const { tx } = makeAutoTx({
      $queryRaw: () => [
        { partyId: 'p1', rootType: 'ASSET', debit: '100', credit: '40' },
        { partyId: 'p1', rootType: 'ASSET', debit: '5', credit: '0' },
        { partyId: null, rootType: 'ASSET', debit: '0', credit: '7' },
      ],
    });
    const m = await partyBalancesAsOf(tx, '2402-03-31', ['ar']);
    expect(m.get('p1')?.toString()).toBe('65');
    expect(m.get(null)?.toString()).toBe('-7');
  });

  it('partyBalancesAsOf refuses accounts of more than one root type (AR 1,000 + AP 400 is not 1,400)', async () => {
    const { tx, fn } = makeAutoTx({
      'account.findMany': () => [{ rootType: 'ASSET' }, { rootType: 'LIABILITY' }],
      $queryRaw: () => [{ partyId: 'x', rootType: 'ASSET', debit: '1000', credit: '0' }, { partyId: 'x', rootType: 'LIABILITY', debit: '0', credit: '400' }],
    });
    await expect(partyBalancesAsOf(tx, '2402-03-31', ['ar', 'ap'])).rejects.toMatchObject({ code: LEDGER_PARTY_MIXED_ROOT_TYPES });
    expect(fn('$queryRaw')).not.toHaveBeenCalled();
    const same = makeAutoTx({ 'account.findMany': () => [{ rootType: 'ASSET' }], $queryRaw: () => [{ partyId: 'x', rootType: 'ASSET', debit: '1000', credit: '0' }] });
    expect((await partyBalancesAsOf(same.tx, '2402-03-31', ['ar', 'ar2'])).get('x')?.toString()).toBe('1000');
  });
});

describe('documentNetsByDay', () => {
  it('maps the day rows to Decimal and validates the range', async () => {
    const { tx, fn } = makeAutoTx({ $queryRaw: () => [{ day: '2402-03-05', netDebit: '70.10', netCredit: 0 }] });
    const days = await documentNetsByDay(tx, { start: '2402-03-01', end: '2402-03-31' }, { accountIds: ['c1'] });
    expect(days).toHaveLength(1);
    expect(days[0]!.day).toBe('2402-03-05');
    expect(days[0]!.netDebit).toBeInstanceOf(Prisma.Decimal);
    expect(days[0]!.netDebit.toFixed(2)).toBe('70.10');
    expect(days[0]!.netCredit.toFixed(2)).toBe('0.00');
    await expect(documentNetsByDay(tx, { start: '2402-04-01', end: '2402-03-31' })).rejects.toMatchObject({ code: REPORT_RANGE_INVALID });
    expect(fn('$queryRaw')).toHaveBeenCalledTimes(1);
  });
});

describe('ledgerLines', () => {
  const line = (id: string, debit: string, credit: string) => ({
    id, date: new Date('2402-03-05T03:00:00Z'), createdAt: new Date('2402-03-05T03:00:00Z'), debit, credit,
    description: null, referenceType: 'JournalEntry', referenceId: 'je', partyId: null, partyName: null, entryNumber: 'JV-1', sourceType: 'MANUAL',
  });

  const totals = { openingDebit: '500', openingCredit: '0', earlierDebit: '0', earlierCredit: '0', rangeDebit: '100', rangeCredit: '90' };

  it('runs the balance from the page opening and hands out a cursor only when truncated', async () => {
    const { tx, fn } = makeAutoTx({
      'account.findUnique': () => ({ rootType: 'ASSET' }),
      $queryRaw: () => [line('a', '100', '0'), line('b', '0', '90'), line('c', '0', '0')].map((l) => ({ ...totals, ...l })),
    });
    const page = await ledgerLines(tx, 'cash', { start: '2402-03-01', end: '2402-03-31' }, { limit: 2 });
    // Totals and lines come from one statement (one snapshot): closing always meets the running balance.
    expect(fn('$queryRaw')).toHaveBeenCalledTimes(1);
    expect(page.opening.toString()).toBe('500');
    expect(page.lines.map((l) => [l.id, l.balance.toString(), l.day])).toEqual([['a', '600', '2402-03-05'], ['b', '510', '2402-03-05']]);
    expect(Object.keys(page.lines[0]!)).not.toContain('openingDebit');
    expect(page.closing.toString()).toBe('510');
    expect(page.truncated).toBe(true);
    expect(decodeLedgerCursor(page.nextCursor!).id).toBe('b');
  });

  it('clamps the limit and refuses an unknown account', async () => {
    // An empty page is one row of totals with the line columns NULL.
    const { tx, fn } = makeAutoTx({ 'account.findUnique': () => ({ rootType: 'ASSET' }), $queryRaw: () => [{ ...totals, id: null }] });
    const page = await ledgerLines(tx, 'cash', {}, { limit: 1_000_000 });
    expect([page.lines, page.truncated, page.nextCursor, page.closing.toString()]).toEqual([[], false, null, '510']);
    const pageSql = fn('$queryRaw').mock.calls[0]![0] as Prisma.Sql;
    expect(pageSql.values.at(-1)).toBe(LEDGER_PAGE_MAX + 1);
    const missing = makeAutoTx();
    await expect(ledgerLines(missing.tx, 'nope', {}, { limit: 10 })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  });
});

describe('ledgerFirstPages', () => {
  const line = (accountId: string, id: string, debit: string, credit: string) => ({
    accountId, id, date: new Date('2405-03-05T03:00:00Z'), createdAt: new Date('2405-03-05T03:00:00Z'), debit, credit,
    description: null, referenceType: 'JournalEntry', referenceId: 'je', partyId: null, partyName: null, entryNumber: 'JV-1', sourceType: 'MANUAL',
  });
  const trialRow = (rootType: 'ASSET' | 'REVENUE', openingDebit: string, openingCredit: string, debit: string, credit: string) => {
    const opening = { debit: D(openingDebit), credit: D(openingCredit), balance: rootType === 'ASSET' ? D(openingDebit).sub(openingCredit) : D(openingCredit).sub(openingDebit) };
    return { rootType, opening, debit: D(debit), credit: D(credit), closing: opening };
  };

  it('pages every account in ONE statement from its trial opening, without looking the accounts up', async () => {
    const { tx, fn } = makeAutoTx({
      $queryRaw: () => [
        line('cash', 'a', '100', '0'), line('cash', 'b', '0', '60'), line('cash', 'c', '0', '30'),
        line('rev', 'r', '0', '100'),
      ],
    });
    const trial = new Map([
      ['cash', trialRow('ASSET', '500', '0', '100', '90')],
      ['rev', trialRow('REVENUE', '0', '70', '0', '100')],
      ['old', trialRow('ASSET', '70', '0', '0', '0')],
    ]);
    const pages = await ledgerFirstPages(tx, { start: '2405-03-01', end: '2405-03-31' }, trial, 2);
    expect(fn('$queryRaw')).toHaveBeenCalledTimes(1);
    expect(fn('account.findUnique')).not.toHaveBeenCalled();
    const cash = pages.get('cash')!;
    expect(cash.lines.map((l) => [l.id, l.balance.toString()])).toEqual([['a', '600'], ['b', '540']]);
    expect(Object.keys(cash.lines[0]!)).not.toContain('accountId');
    expect([cash.opening.toString(), cash.pageOpening.toString(), cash.closing.toString(), cash.truncated]).toEqual(['500', '500', '510', true]);
    expect(decodeLedgerCursor(cash.nextCursor!).id).toBe('b');
    const rev = pages.get('rev')!;
    expect([rev.lines.map((l) => l.balance.toString()), rev.closing.toString(), rev.truncated, rev.nextCursor]).toEqual([['170'], '170', false, null]);
    const old = pages.get('old')!;
    expect([old.lines, old.closing.toString(), old.truncated]).toEqual([[], '70', false]);
  });

  it('asks nothing for an empty page of accounts and clamps the limit', async () => {
    const empty = makeAutoTx();
    expect((await ledgerFirstPages(empty.tx, {}, new Map(), 10)).size).toBe(0);
    expect(empty.fn('$queryRaw')).not.toHaveBeenCalled();
    const { tx, fn } = makeAutoTx({ $queryRaw: () => [] });
    await ledgerFirstPages(tx, {}, new Map([['cash', trialRow('ASSET', '0', '0', '0', '0')]]), 1_000_000);
    expect((fn('$queryRaw').mock.calls[0]![0] as Prisma.Sql).values.at(-1)).toBe(LEDGER_PAGE_MAX + 1);
  });
});

describe('ledgerLines with a loaded account', () => {
  it('does not look the account up again', async () => {
    const { tx, fn } = makeAutoTx({
      $queryRaw: () => [{ openingDebit: '0', openingCredit: '0', earlierDebit: '0', earlierCredit: '0', rangeDebit: '5', rangeCredit: '0', id: null }],
    });
    const page = await ledgerLines(tx, { id: 'cash', rootType: 'ASSET' }, {}, { limit: 10 });
    expect(fn('account.findUnique')).not.toHaveBeenCalled();
    expect(page.closing.toString()).toBe('5');
    expect((fn('$queryRaw').mock.calls[0]![0] as Prisma.Sql).values).toContain('cash');
  });
});
