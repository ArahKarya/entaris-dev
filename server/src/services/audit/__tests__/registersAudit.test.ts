import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import {
  REGISTERS_AUDIT_SECTIONS, REGISTERS_AUDIT_SECTION_IDS, parseRegistersAuditArgs, registersAuditCsv, runRegistersAudit,
} from '../registersAudit';
import { assetGlSql, assetRegisterSql, assetScheduleSql, depreciationOrphansSql } from '../registersAuditAssetSql';
import {
  advanceRegisterSql, advancesSql, guaranteeRegisterSql, guaranteesSql, paymentRequestsSql, registerAccountsUseSql,
} from '../registersAuditMoneySql';
import { dueAfter, dueHistory, recurringFindings, templateFindings, type RecurringJournal, type TemplateRow } from '../registersAuditRecurring';
import type { Tx } from '../registersAuditTypes';

const TODAY = '2431-12-20';
const sqlOf = (q: Prisma.Sql) => q.sql.replace(/\s+/g, ' ').trim();
const txOf = (queryRaw: ReturnType<typeof vi.fn>, executeRaw = vi.fn()) => ({ $queryRaw: queryRaw, $executeRaw: executeRaw }) as unknown as Tx;

describe('parseRegistersAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parseRegistersAuditArgs(['--out', 'a.csv', '--section', 'recurring', '--section', 'asset-gl', '--section', 'recurring']))
      .toEqual({ out: 'a.csv', sections: ['recurring', 'asset-gl'] });
    expect(parseRegistersAuditArgs([])).toEqual({ out: null, sections: [] });
  });

  it('refuses an unknown section, a flag without a value and any other argument (no --apply)', () => {
    expect(() => parseRegistersAuditArgs(['--section', 'nope'])).toThrow(/Unknown section nope \(known: asset-schedule, /);
    expect(() => parseRegistersAuditArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseRegistersAuditArgs(['--section', '--out', 'x'])).toThrow('--section needs a value');
    expect(() => parseRegistersAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });
});

describe('section registry and queries', () => {
  it('has the eight plan sections, in plan order', () => {
    expect(REGISTERS_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...REGISTERS_AUDIT_SECTION_IDS]);
    expect(REGISTERS_AUDIT_SECTION_IDS).toEqual([
      'asset-schedule', 'asset-gl', 'depreciation-orphans', 'recurring', 'guarantees', 'advances', 'payment-requests', 'register-accounts',
    ]);
  });

  it('every query is a plain SELECT, never a write or a lock', () => {
    const [before, after] = [{ disposalJournal: false, openingAccumulated: false, depreciationStart: false }, { disposalJournal: true, openingAccumulated: true, depreciationStart: true }];
    const all = [
      assetScheduleSql(TODAY), assetScheduleSql(TODAY, after), assetGlSql(before), assetGlSql(after), assetRegisterSql('COST', TODAY, before), assetRegisterSql('ACCUM', TODAY, after),
      depreciationOrphansSql(), guaranteesSql(), guaranteesSql(true), guaranteeRegisterSql(TODAY), guaranteeRegisterSql(TODAY, true), advancesSql(),
      advanceRegisterSql(TODAY, false), advanceRegisterSql(TODAY, true, true),
      paymentRequestsSql(), registerAccountsUseSql(TODAY),
    ];
    for (const q of all) {
      expect(sqlOf(q)).toMatch(/^SELECT\b/);
      expect(sqlOf(q)).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b|FOR (UPDATE|SHARE)/i);
    }
  });

  it('reads the step 10 columns only when the database has them', () => {
    const before = sqlOf(assetGlSql({ disposalJournal: false, openingAccumulated: false, depreciationStart: false }));
    expect(before).not.toMatch(/disposal_journal_entry_id|opening_accumulated/);
    const after = sqlOf(assetGlSql({ disposalJournal: true, openingAccumulated: true, depreciationStart: true }));
    expect(after).toContain('fa.disposal_journal_entry_id IS NULL');
    expect(after).toContain('fa.opening_accumulated = 0');
    expect(sqlOf(advanceRegisterSql(TODAY, false))).not.toContain('payment_request_journals');
    expect(sqlOf(advanceRegisterSql(TODAY, true))).toContain('payment_request_journals');
  });

  it('counts opening positions only when the database has them', () => {
    const without = [assetScheduleSql(TODAY), assetRegisterSql('ACCUM', TODAY, { disposalJournal: false, openingAccumulated: false, depreciationStart: false }), guaranteesSql(),
      guaranteeRegisterSql(TODAY), advanceRegisterSql(TODAY, true)].map(sqlOf);
    for (const q of without) expect(q).not.toMatch(/opening_as_of|opening_accumulated|acquisition_source|is_opening|employee_advance_openings/);
    const o = { disposalJournal: true, openingAccumulated: true, depreciationStart: true };
    expect(sqlOf(assetScheduleSql(TODAY, o))).toContain('fa.opening_as_of AS opening_day');
    expect(sqlOf(assetRegisterSql('COST', TODAY, o))).toContain("WHEN 'OPENING' THEN COALESCE(fa.opening_as_of");
    expect(sqlOf(guaranteeRegisterSql(TODAY, true))).toMatch(/g\.guarantee_account_id .*g\.opening_as_of/);
    expect(sqlOf(advanceRegisterSql(TODAY, true, true))).toContain('eo.cancelled_at IS NULL');
  });
});

describe('due days', () => {
  it('caps the anchor at the month end and comes back to it', () => {
    expect([0, 1, 2, 3].map((n) => dueAfter('monthly', '2431-01-31', 31, n))).toEqual(['2431-01-31', '2431-02-28', '2431-03-31', '2431-04-30']);
    expect(dueAfter('monthly', '2431-01-31', 31, -1)).toBe('2430-12-31');
    expect(dueAfter('quarterly', '2431-11-30', 30, 1)).toBe('2432-02-29');
    expect(dueAfter('yearly', '2432-02-29', 29, 1)).toBe('2433-02-28');
    expect(dueAfter('weekly', '2431-12-29', 29, 1)).toBe('2432-01-05');
    expect(dueAfter('daily', '2431-02-28', 28, 1)).toBe('2431-03-01');
  });
});

describe('dueHistory', () => {
  const monthly = (anchor: number, next: string) => ({ frequency: 'monthly', anchor, next });

  it('finds the months the old schedule jumped over (day 31: Jan, Mar, May)', () => {
    const h = dueHistory(monthly(31, '2431-07-31'), ['2431-01-31', '2431-03-31', '2431-05-31'], TODAY);
    expect(h.missing).toEqual([{ day: '2431-02-28', early: null }, { day: '2431-04-30', early: null }, { day: '2431-06-30', early: null }]);
    expect(h.skippedByNextRun).toEqual(['2431-06-30']);
    expect(h.runDays).toEqual([31]);
  });

  it('takes a run on the day after as the run of that due day, also across the month end', () => {
    const h = dueHistory(monthly(31, '2431-03-31'), ['2431-02-01'], TODAY);
    expect(h.missing).toEqual([{ day: '2431-02-28', early: null }]);
    expect(h.runDays).toEqual([31]);
    expect(dueHistory(monthly(5, '2431-04-05'), ['2431-01-06', '2431-02-05', '2431-03-06'], TODAY)).toEqual({ missing: [], skippedByNextRun: [], runDays: [5] });
  });

  it('reports a run earlier in the month apart and names its day', () => {
    const h = dueHistory(monthly(25, '2431-04-25'), ['2431-01-25', '2431-02-10', '2431-03-25'], TODAY);
    expect(h.missing).toEqual([{ day: '2431-02-25', early: '2431-02-10' }]);
    expect(h.skippedByNextRun).toEqual([]);
    expect(h.runDays).toEqual([10, 25]);
    expect(dueHistory(monthly(25, '2431-02-25'), ['2431-01-10'], TODAY).missing).toEqual([{ day: '2431-01-25', early: '2431-01-10' }]);
  });

  it('counts daily and weekly gaps from the first journal; nothing without journals', () => {
    expect(dueHistory({ frequency: 'daily', anchor: 4, next: '2431-01-04' }, ['2431-01-01', '2431-01-03'], TODAY).missing).toEqual([{ day: '2431-01-02', early: null }]);
    expect(dueHistory({ frequency: 'weekly', anchor: 22, next: '2431-01-22' }, ['2431-01-01', '2431-01-16'], TODAY).missing).toEqual([{ day: '2431-01-08', early: null }]);
    expect(dueHistory(monthly(1, '2431-05-01'), [], TODAY)).toEqual({ missing: [], skippedByNextRun: [], runDays: [] });
  });

  it('leaves out due days after today, however late the next run is', () => {
    const none = { missing: [], skippedByNextRun: [], runDays: [25] };
    expect(dueHistory(monthly(25, '2432-02-25'), ['2431-10-25', '2431-11-25'], TODAY)).toEqual(none);
    expect(dueHistory(monthly(25, '2432-02-25'), ['2431-10-25', '2431-11-25'], '2431-12-25').skippedByNextRun).toEqual(['2431-12-25']);
    expect(dueHistory({ frequency: 'weekly', anchor: 17, next: '2432-01-10' }, ['2431-12-10', '2431-12-17'], TODAY).missing).toEqual([]);
  });

  it('takes a next run on the day after as the run of that due day, but not a daily one', () => {
    for (const today of [TODAY, '2431-12-25', '2431-12-26', '2431-12-27']) {
      expect(dueHistory(monthly(25, '2431-12-26'), ['2431-10-26', '2431-11-26'], today)).toEqual({ missing: [], skippedByNextRun: [], runDays: [25] });
    }
    expect(dueHistory(monthly(25, '2431-12-26'), ['2431-10-26'], '2431-12-26').skippedByNextRun).toEqual(['2431-11-25']);
    expect(dueHistory({ frequency: 'daily', anchor: 19, next: '2431-12-19' }, ['2431-12-17'], TODAY).missing).toEqual([{ day: '2431-12-18', early: null }]);
  });
});

const template = (over: Partial<TemplateRow> = {}): TemplateRow => ({
  id: 't-1', name: 'Sewa', frequency: 'monthly', dayOfMonth: 5, nextRunDate: new Date('2431-09-05T00:00:00.000Z'), isActive: true, lastError: null,
  templateData: { narration: 'Sewa kantor', items: [{ accountId: 'x', debit: '100.00', credit: '0' }, { accountId: 'k', debit: 0, credit: '100.00' }] }, ...over,
});
const journal = (over: Partial<RecurringJournal>): RecurringJournal =>
  ({ id: 'j', entryNumber: 'JV-1', date: new Date('2431-01-05T00:00:00.000Z'), sourceKey: null, narration: null, amount: '100', ...over });

describe('templateFindings', () => {
  it('counts the backlog against the automatic limit (open question #8)', () => {
    const [four] = templateFindings(template({ lastError: 'Akun nonaktif' }), [], TODAY);
    expect(four).toMatchObject({ cause: 'backlog-needs-confirmation', date: '2431-09-05', amount: '400.00' });
    expect(four!.detail).toContain('4 journal(s) due up to 2431-12-20 (automatic up to 3): 2431-09-05, 2431-10-05, 2431-11-05, 2431-12-05; last error: Akun nonaktif');
    const next = (day: string, over: Partial<TemplateRow> = {}) => templateFindings(template({ nextRunDate: new Date(`${day}T00:00:00.000Z`), ...over }), [], TODAY).map((f) => f.cause);
    expect(next('2431-10-05')).toEqual(['backlog']);
    expect(next(TODAY, { dayOfMonth: 20 })).toEqual([]);
    expect(next('2431-12-14', { frequency: 'daily', dayOfMonth: null })).toEqual(['backlog']);
    expect(next('2431-12-13', { frequency: 'daily', dayOfMonth: null })).toEqual(['backlog-needs-confirmation']);
    expect(next('2431-09-05', { isActive: false })).toEqual([]);
  });

  it('does not report a month that is not due yet when the next run is past the anchor day', () => {
    const causes = (next: string) => templateFindings(
      template({ dayOfMonth: 25, nextRunDate: new Date(`${next}T00:00:00.000Z`) }), ['2431-10-26', '2431-11-26'], TODAY).map((f) => f.cause);
    expect(causes('2431-12-26')).toEqual([]);
    expect(causes('2432-01-25')).toEqual([]);
  });

  it('reads the due day as a business day: 19:00 UTC is 02:00 WIB of the next day', () => {
    expect(templateFindings(template({ nextRunDate: new Date('2431-12-04T19:00:00.000Z') }), [], TODAY)[0]).toMatchObject({ cause: 'backlog', date: '2431-12-05' });
  });

  it('reports the day of month problems, a moving run day and register accounts', () => {
    const next = new Date('2432-01-31T00:00:00.000Z');
    const causes = (t: TemplateRow, days: string[] = []) => templateFindings(t, days, TODAY, new Map([['x', '1.7.1 Akm (ACCUM_DEPRECIATION)']])).map((f) => f.cause);
    expect(causes(template({ nextRunDate: next, dayOfMonth: 31 }))).toEqual(['day-of-month-29-31', 'template-on-register-account']);
    expect(causes(template({ nextRunDate: next, dayOfMonth: null, templateData: null }), ['2431-12-31'])).toEqual(['day-of-month-missing']);
    expect(causes(template({ nextRunDate: next, dayOfMonth: 5, templateData: null }), ['2431-12-05', '2431-11-18'])).toContain('run-day-varies');
  });
});

describe('recurringFindings', () => {
  it('lists doubled keys and journals without a key, matched to their template by narration', () => {
    const key = 'RECURRING:t-1:2431-11-05';
    const rows = recurringFindings([template({ nextRunDate: new Date('2432-01-05T00:00:00.000Z') })], [
      journal({ id: 'a', entryNumber: 'JV-A', sourceKey: key }), journal({ id: 'b', entryNumber: 'JV-B', sourceKey: key }),
      journal({ id: 'c', entryNumber: 'JV-C', narration: 'Sewa kantor', date: new Date('2431-12-05T00:00:00.000Z') }), journal({ id: 'd', entryNumber: 'JV-D', narration: 'Lain' }),
    ], TODAY);
    expect(rows.map((r) => [r.cause, r.key, r.who])).toEqual([
      ['duplicate-source-key', key, null], ['journal-without-key', 'c', 'Sewa'], ['journal-without-key', 'd', null],
    ]);
    expect(rows[0]!.detail).toContain('JV-A, JV-B');
  });
});

describe('runRegistersAudit', () => {
  it('reports a section whose columns are missing as not available and does not run it', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([]);
    const results = await runRegistersAudit(txOf(queryRaw), { only: ['asset-schedule'] });
    expect(results).toEqual([{ id: 'asset-schedule', title: REGISTERS_AUDIT_SECTIONS[0]!.title, unavailable: ['period_lock.lock_date'], failed: null, rows: [] }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('runs as of the business day of now and maps stored dates to business days', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'period_lock.lock_date' }])
      .mockResolvedValueOnce([{ key: 'a', document: 'FA-1', date: new Date('2431-03-01T17:30:00.000Z'), who: 'Truk', amount: '1.00', cause: 'total-differs', detail: 'd' }]);
    const [result] = await runRegistersAudit(txOf(queryRaw), { only: ['asset-schedule'], now: new Date('2431-12-19T18:00:00.000Z') });
    expect(result!.rows).toEqual([{ section: 'asset-schedule', key: 'a', document: 'FA-1', date: '2431-03-02', who: 'Truk', amount: '1.00', cause: 'total-differs', detail: 'd' }]);
    expect((queryRaw.mock.calls[1]![0] as Prisma.Sql).values).toContain(TODAY);
  });

  it('a failing section rolls back to its savepoint and reports the database message', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'period_lock.lock_date' }]).mockRejectedValueOnce(new Error('relation  "x"\n does not exist'));
    const executeRaw = vi.fn();
    const [result] = await runRegistersAudit(txOf(queryRaw, executeRaw), { only: ['asset-schedule'] });
    expect(result).toMatchObject({ unavailable: null, failed: 'relation "x" does not exist', rows: [] });
    expect(executeRaw.mock.calls.map((c) => (c[0] as readonly string[]).join(''))).toEqual([
      'SAVEPOINT registers_audit_section', 'ROLLBACK TO SAVEPOINT registers_audit_section',
    ]);
  });
});

describe('registersAuditCsv', () => {
  it('writes the rows (a negative amount as a number, other text formula-guarded) and one row per unavailable or failed section', () => {
    const csv = registersAuditCsv([
      { id: 'asset-gl', title: 't', unavailable: null, failed: null, rows: [
        { section: 'asset-gl', cause: 'cost-differs-from-gl', key: 'a', document: '1.6.4', date: '2431-12-20', who: '=Mesin', amount: '-100.00', detail: 'ledger 0.00, cost' },
      ] },
      { id: 'guarantees', title: 't', unavailable: ['project_guarantees.journal_entry_id'], failed: null, rows: [] },
      { id: 'advances', title: 't', unavailable: null, failed: 'boom', rows: [] },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,who,amount,detail',
      'asset-gl,cost-differs-from-gl,a,1.6.4,2431-12-20,\'=Mesin,-100.00,"ledger 0.00, cost"',
      'guarantees,not-available,,,,,,missing columns: project_guarantees.journal_entry_id',
      'advances,failed,,,,,,boom',
      '',
    ]);
  });
});
