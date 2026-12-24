import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { LEGACY_AUDIT_SECTIONS, legacyAuditCsv, parseLegacyAuditArgs, runLegacyAudit } from '../legacyAudit';
import { mismatchClass, periodClass, type JournalFacts } from '../legacyAuditLedger';
import { cancelledSettlementsSql, cogsQueueSql } from '../legacyAuditSales';
import { LEGACY_AUDIT_SECTION_IDS, finding, type AuditYear, type Tx } from '../legacyAuditTypes';
import {
  closedYearSnapshotCsv, compareClosedYears, comparisonExitCode, parseClosedYearCompareArgs, parseClosedYearSnapshot, writeClosedYearSnapshot,
} from '../legacyClosedYearCompare';
import { lateJournalsSql, lateLedgerSql, yearSnapshotSql, type ClosedYearSnapshot, type SnapshotYear } from '../legacyClosedYears';

const year = (n: number, isClosed: boolean): AuditYear => ({
  id: `fy-${n}`, name: String(n), isClosed, closedAt: isClosed ? new Date(`${n + 1}-01-31T00:00:00.000Z`) : null,
  startDay: `${n}-01-01`, endDay: `${n}-12-31`, gte: new Date(`${n - 1}-12-31T17:00:00.000Z`), lt: new Date(`${n}-12-31T17:00:00.000Z`),
});
const YEARS = [year(2524, false), year(2501, true)];

describe('command lines', () => {
  it('reads --out and repeatable --section, and has no --apply', () => {
    expect(parseLegacyAuditArgs(['--out', 'a.csv', '--section', 'readiness', '--section', 'cogs-queue', '--section', 'readiness']))
      .toEqual({ out: 'a.csv', sections: ['readiness', 'cogs-queue'] });
    expect(() => parseLegacyAuditArgs(['--section', 'nope'])).toThrow(/Unknown section nope \(known: closed-year-snapshot, /);
    expect(() => parseLegacyAuditArgs(['--out', '--section'])).toThrow('--out needs a value');
    expect(() => parseLegacyAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });

  it('the comparison takes --before only', () => {
    expect(parseClosedYearCompareArgs(['--before', 'a.csv'])).toEqual({ before: 'a.csv' });
    for (const argv of [[], ['--before'], ['--before', '--x'], ['--before', 'a.csv', '--apply']]) expect(() => parseClosedYearCompareArgs(argv)).toThrow(/^Usage: /);
  });
});

describe('sections', () => {
  it('has the six plan sections in plan order, and every query of its own is a plain SELECT', () => {
    expect(LEGACY_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...LEGACY_AUDIT_SECTION_IDS]);
    for (const q of [yearSnapshotSql(YEARS[1]!), lateJournalsSql(YEARS[1]!), lateLedgerSql(YEARS[1]!), cogsQueueSql(), cancelledSettlementsSql()]) {
      expect(q.sql.trim()).toMatch(/^SELECT\b/);
      expect(q.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b|FOR (UPDATE|SHARE)/i);
    }
  });

  it('reports a section whose column is missing, and one whose query fails, and goes on', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'stock_movements.value_delta' }]).mockRejectedValue(new Error('boom\n  here'));
    const executeRaw = vi.fn();
    const { sections, snapshot } = await runLegacyAudit({ $queryRaw: queryRaw, $executeRaw: executeRaw } as unknown as Tx, { only: ['cogs-queue', 'sales-totals'] });
    expect(sections.map((s) => [s.id, s.unavailable, s.failed])).toEqual([
      ['cogs-queue', ['cogs_backfill_settlements.journal_entry_id'], null], ['sales-totals', null, 'boom here'],
    ]);
    expect(executeRaw.mock.calls.map((c) => c[0][0])).toEqual(['SAVEPOINT legacy_audit', 'ROLLBACK TO SAVEPOINT legacy_audit']);
    expect(snapshot).toBeNull();
    expect(legacyAuditCsv(sections)).toContain('cogs-queue,not-available,,,,,,,,missing columns: cogs_backfill_settlements.journal_entry_id\n');
  });

  it('keeps amounts as numbers in the CSV and guards text against formulas', () => {
    const rows = [{ section: 'readiness' as const, ...finding('party-ar', { key: 'p1', who: '=1+1', count: 2, amount: '-5.00', detail: 'a, b' }) }];
    expect(legacyAuditCsv([{ id: 'readiness', title: '', unavailable: null, failed: null, rows }]).split('\n')[1]).toBe(`readiness,party-ar,p1,,,,'=1+1,2,-5.00,"a, b"`);
  });
});

describe('class forecast', () => {
  const facts = (over: Partial<JournalFacts> = {}): JournalFacts =>
    ({ fiscalYearId: 'fy-2524', dates: [new Date('2524-05-05T00:00:00.000Z')], yearIds: ['fy-2524'], touchesCash: false, ...over });

  it('is closed-year when any stored year or any date falls in a closed year', () => {
    expect(periodClass(facts(), YEARS, null)).toBeNull();
    expect(periodClass(facts({ yearIds: ['fy-2524', 'fy-2501'] }), YEARS, null)).toBe('closed-year');
    // 31 December 23:30 WIB, one row of a journal of the open year.
    expect(periodClass(facts({ dates: [new Date('2524-05-05T00:00:00.000Z'), new Date('2501-12-31T16:30:00.000Z')] }), YEARS, null)).toBe('closed-year');
    expect(periodClass(facts({ dates: [new Date('2510-01-01T00:00:00.000Z')] }), YEARS, null)).toBe('no-fiscal-year');
    expect([periodClass(facts(), YEARS, '2524-05-05'), periodClass(facts(), YEARS, '2524-05-04')]).toEqual(['period-locked', null]);
  });

  it('leaves drafts and cash lines to review, other scripts their own causes', () => {
    const cls = (cause: Parameters<typeof mismatchClass>[0], over: Partial<JournalFacts> = {}) => mismatchClass(cause, facts(over), YEARS, null);
    expect([cls('cancelled-active-ale'), cls('no-ledger'), cls('amount-differs')]).toEqual(['repair', 'repair', 'repair']);
    expect([cls('draft-with-ale'), cls('legacy-cxl-other'), cls('cancelled-active-ale', { touchesCash: true })]).toEqual(['review', 'review', 'review']);
    expect([cls('ledger-without-journal'), cls('legacy-stt-pair')]).toEqual(['handled-elsewhere', 'handled-elsewhere']);
    // Booked to another open year than its date: 11.L3 first, but only for the repair that rewrites the rows.
    const years = [...YEARS, year(2525, false)];
    const misbooked = facts({ fiscalYearId: 'fy-2525', yearIds: ['fy-2525'] });
    expect([mismatchClass('no-ledger', misbooked, years, null), mismatchClass('cancelled-active-ale', misbooked, years, null)]).toEqual(['handled-elsewhere', 'repair']);
  });
});

describe('closed-year snapshot file and comparison', () => {
  const account = (n: string, debit: number, credit: number) => ({ accountId: `a${n}`, accountNumber: `1.${n}`, debit: new Prisma.Decimal(debit), credit: new Prisma.Decimal(credit) });
  const closed = (over: Partial<SnapshotYear> = {}): SnapshotYear => ({
    fiscalYearId: 'fy-2501', fiscalYear: '2501', closedAt: '2502-01-31T00:00:00.000Z', now: [account('1', 100, 0), account('2', 0, 100)], atClose: [account('1', 90, 0), account('2', 0, 90)], ...over,
  });
  const snapshot = (...years: SnapshotYear[]): ClosedYearSnapshot => ({ takenAt: '2526-01-01T00:00:00.000Z', years });
  const verdicts = (after: ClosedYearSnapshot, events: Parameters<typeof compareClosedYears>[2] = []) => {
    const r = compareClosedYears(snapshot(closed()), after, events);
    return [r.map((y) => y.verdict), comparisonExitCode(r)];
  };

  it('reads its own file back, and refuses one that was edited, cut off or is something else', () => {
    const s = snapshot(closed(), closed({ fiscalYearId: 'fy-1', closedAt: null, atClose: null, now: [account('3', -5, 0)] }));
    const csv = closedYearSnapshotCsv(s);
    expect(closedYearSnapshotCsv(parseClosedYearSnapshot(csv))).toBe(csv);
    expect(() => parseClosedYearSnapshot(csv.replace(',90.00,0.00,\n', ',91.00,0.00,\n'))).toThrow(/does not match its own hash/);
    expect(() => parseClosedYearSnapshot(csv.split('\n').slice(0, -2).join('\n'))).toThrow(/does not match its own hash/);
    expect(() => parseClosedYearSnapshot(legacyAuditCsv([]))).toThrow(/Not a closed-year snapshot/);
  });

  it('never writes over a snapshot that is already there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-audit-'));
    try {
      const out = join(dir, 'legacy-audit.csv');
      const first = snapshot(closed());
      const file = writeClosedYearSnapshot(out, first);
      expect(file).toBe(`${out}.closed-years.csv`);
      expect(() => writeClosedYearSnapshot(out, snapshot(closed({ now: [account('1', 7, 0)] })))).toThrow(/already exists.*another --out/);
      expect(readFileSync(file, 'utf8')).toBe(closedYearSnapshotCsv(first));
      // Any other failure to write keeps its own message.
      expect(() => writeClosedYearSnapshot(join(dir, 'missing', 'a.csv'), first)).toThrow(/ENOENT/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('fails only for a year that stayed closed and changed', () => {
    expect(verdicts(snapshot(closed()))).toEqual([['identical'], 0]);
    expect(verdicts(snapshot(closed({ now: [account('1', 100, 0)] })))).toEqual([['changed'], 1]);
    expect(verdicts(snapshot(closed({ atClose: [account('1', 80, 0), account('2', 0, 90)] })))).toEqual([['changed'], 1]);
    expect(verdicts(snapshot(closed({ now: [], closedAt: null, atClose: null })))).toEqual([['reopened'], 0]);
    expect(verdicts(snapshot(closed({ now: [] })), [{ fiscalYearId: 'fy-2501', at: '2526-02-01T00:00:00.000Z', reason: null }])).toEqual([['reopened'], 0]);
    expect(verdicts(snapshot(closed(), closed({ fiscalYearId: 'fy-2524' })))).toEqual([['identical', 'closed-since'], 0]);
    expect(() => verdicts(snapshot(closed({ fiscalYearId: 'fy-9' })))).toThrow(/another database/);
  });
});
