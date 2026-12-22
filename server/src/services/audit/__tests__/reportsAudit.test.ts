import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  REPORTS_AUDIT_SECTIONS, REPORTS_AUDIT_SECTION_IDS, parseReportsAuditArgs, reportsAuditCsv, runReportsAudit,
} from '../reportsAudit';
import { perfQueries, summarizePlan } from '../reportsAuditPerf';
import { cashPrefixSql, openingSourceSql, reconDuplicatesSql, reportGroupsSql, salesCostSql } from '../reportsAuditSql';
import { CASH_ACCOUNT_USERS, GROUPS_OF_ROOT, REPORT_GROUP_PROPOSAL, type Tx } from '../reportsAuditTypes';

// The subledger finders read role mappings through the model API; their own tests cover them.
vi.mock('../../ledger/arSubledgerCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ledger/arSubledgerCheck')>()),
  findArSubledgerDiffs: vi.fn(async () => []),
  findApSubledgerDiffs: vi.fn(async () => []),
}));

const sqlOf = (q: Prisma.Sql) => q.sql.replace(/\s+/g, ' ');
const txOf = (queryRaw: ReturnType<typeof vi.fn>, executeRaw = vi.fn()) => ({ $queryRaw: queryRaw, $executeRaw: executeRaw }) as unknown as Tx;
const bounds = { start: new Date('2401-01-01T00:00:00+07:00'), lt: new Date('2401-06-02T00:00:00+07:00'), busiestAccountId: 'acc-1' };

describe('parseReportsAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parseReportsAuditArgs(['--out', 'a.csv', '--section', 'perf', '--section', 'cash-prefix', '--section', 'perf']))
      .toEqual({ out: 'a.csv', sections: ['perf', 'cash-prefix'] });
    expect(parseReportsAuditArgs([])).toEqual({ out: null, sections: [] });
  });

  it('refuses an unknown section, a flag without a value and any other argument (no --apply)', () => {
    expect(() => parseReportsAuditArgs(['--section', 'nope'])).toThrow(/Unknown section nope \(known: cash-prefix, /);
    expect(() => parseReportsAuditArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseReportsAuditArgs(['--section', '--out', 'x'])).toThrow('--section needs a value');
    expect(() => parseReportsAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });
});

describe('section registry', () => {
  it('has the eight plan sections, in plan order', () => {
    expect(REPORTS_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...REPORTS_AUDIT_SECTION_IDS]);
    expect(REPORTS_AUDIT_SECTION_IDS).toEqual([
      'cash-prefix', 'report-groups', 'group-postings', 'opening-source', 'aging-vs-gl', 'recon-duplicates', 'sales-cost', 'perf',
    ]);
  });
});

describe('report group proposal (open question #1 defaults)', () => {
  const pairOf = (n: string) => REPORT_GROUP_PROPOSAL.find(([number]) => number === n)?.slice(1);

  it('puts 1.8 and 1.2.3 under non-current assets and investing, 6.17 under income tax, 7.x and 8.x by root type', () => {
    expect(pairOf('1.8')).toEqual(['NON_CURRENT_ASSET', 'INVESTING']);
    expect(pairOf('1.2.3')).toEqual(['NON_CURRENT_ASSET', 'INVESTING']);
    expect(pairOf('1.1')).toEqual(['CURRENT_ASSET', 'CASH']);
    expect(pairOf('6.17')).toEqual(['INCOME_TAX', 'OPERATING']);
    expect(pairOf('7')).toEqual(['BY_ROOT', 'OPERATING']);
    expect(pairOf('8')).toEqual(['BY_ROOT', 'OPERATING']);
  });

  it('only proposes groups some root type allows', () => {
    const allowed = new Set(Object.values(GROUPS_OF_ROOT).flat());
    for (const [, group] of REPORT_GROUP_PROPOSAL) if (group !== 'BY_ROOT') expect(allowed.has(group)).toBe(true);
  });
});

describe('query builders', () => {
  const all = [
    cashPrefixSql(CASH_ACCOUNT_USERS), cashPrefixSql([]), reportGroupsSql(), openingSourceSql(), reconDuplicatesSql(), salesCostSql(),
    ...perfQueries(bounds).map(([, q]) => q),
  ];

  it('every query is a plain SELECT (WITH or SELECT), never a write or a lock', () => {
    for (const q of all) {
      const text = sqlOf(q).trim();
      expect(text).toMatch(/^(WITH|SELECT)\b/);
      expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b|FOR UPDATE/i);
    }
  });

  it('cash-prefix counts only the cash users this database has, and never accounts mapped to CASH', () => {
    expect(sqlOf(cashPrefixSql([]))).not.toContain('payment_requests');
    const full = sqlOf(cashPrefixSql(CASH_ACCOUNT_USERS));
    for (const u of CASH_ACCOUNT_USERS) expect(full).toContain(`FROM ${u.table} WHERE ${u.column} IS NOT NULL`);
    expect(full).toContain('a.id NOT IN (SELECT m.account_id FROM system_account_mappings m WHERE m.role = ?)');
    expect(cashPrefixSql([]).values).toEqual(expect.arrayContaining(['CASH', '1.1']));
  });

  it('report-groups climbs the parent chain and checks the root type', () => {
    const text = sqlOf(reportGroupsSql());
    expect(text).toContain('WITH RECURSIVE');
    expect(text).toContain('ORDER BY c.account_id, c.depth');
    expect(reportGroupsSql().values).toEqual(expect.arrayContaining(['6.17', 'INCOME_TAX', 'EXPENSE', 'FINANCE_COST']));
  });

  it('opening-source reads the source tag, OB- numbers, the saldo awal narration and the opening equity role', () => {
    const text = sqlOf(openingSourceSql());
    expect(text).toContain("LIKE 'OB-%'");
    expect(text).toContain("ILIKE 'saldo awal%'");
    expect(openingSourceSql().values).toEqual(expect.arrayContaining(['CASH', 'OPENING_EQUITY']));
  });

  it('recon-duplicates compares Completed reconciliations with the ledger at the statement day', () => {
    const text = sqlOf(reconDuplicatesSql());
    expect(text).toContain('HAVING count(*) > 1');
    expect(text).toContain("r.status = 'Completed'");
  });

  it('sales-cost takes the note movement or the invoice own Out movement, never a cancelled one', () => {
    const text = sqlOf(salesCostSql());
    expect(text).toContain('doi.stock_movement_id');
    expect(text).toContain("sm.reference_type = 'SalesInvoice'");
    expect(text).toContain('NOT sm.is_cancelled');
  });

  it('perf measures the five ledgerQueries shapes on active rows', () => {
    expect(perfQueries(bounds).map(([n]) => n)).toEqual([
      'accountBalancesAsOf', 'accountTrial', 'accountMovements-excluding-OPENING', 'partyBalancesAsOf', 'ledgerLines',
    ]);
    for (const [, q] of perfQueries(bounds)) expect(sqlOf(q)).toContain('NOT e.is_cancelled');
    expect(perfQueries(bounds)[4]![1].values).toContain('acc-1');
  });
});

describe('summarizePlan', () => {
  it('reports times, rows, buffers and how the ledger was read', () => {
    const plan = [{
      'Planning Time': 0.2, 'Execution Time': 12.5,
      Plan: {
        'Node Type': 'Aggregate', 'Actual Rows': 40, 'Shared Hit Blocks': 9, 'Shared Read Blocks': 1,
        Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'accounting_ledger_entries' },
          { 'Node Type': 'Index Scan', 'Relation Name': 'accounting_ledger_entries', 'Index Name': 'ale_date_idx' }],
      },
    }];
    expect(summarizePlan(plan)).toBe(
      'execution 12.5 ms, planning 0.2 ms, 40 row(s); buffers hit 9 read 1; ledger read by Seq Scan; Index Scan using ale_date_idx',
    );
    expect(summarizePlan(null)).toBe('no plan returned');
  });

  it('names the indexes a bitmap read goes through, under BitmapAnd and BitmapOr too', () => {
    const bitmap = (name: string) => ({ 'Node Type': 'Bitmap Index Scan', 'Index Name': name });
    const heap = (child: object) => ({ 'Node Type': 'Bitmap Heap Scan', 'Relation Name': 'accounting_ledger_entries', Plans: [child] });
    const plan = (root: object) => [{ 'Planning Time': 1, 'Execution Time': 2, Plan: root }];
    expect(summarizePlan(plan(heap(bitmap('ale_account_date_active_idx')))))
      .toContain('ledger read by Bitmap Heap Scan using ale_account_date_active_idx');
    const combined = heap({ 'Node Type': 'BitmapAnd', Plans: [
      bitmap('ale_party_idx'), { 'Node Type': 'BitmapOr', Plans: [bitmap('ale_date_idx'), bitmap('ale_account_idx')] },
    ] });
    expect(summarizePlan(plan({ 'Node Type': 'Aggregate', Plans: [combined] })))
      .toContain('ledger read by Bitmap Heap Scan using ale_party_idx + ale_date_idx + ale_account_idx');
  });
});

describe('runReportsAudit', () => {
  it('reports a section whose columns are missing as not available and does not run it', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'sales_invoice_items.unit_cost_loaded' }]);
    const results = await runReportsAudit(txOf(queryRaw), { only: ['sales-cost'] });
    expect(results).toEqual([{
      id: 'sales-cost', title: REPORTS_AUDIT_SECTIONS[6]!.title,
      unavailable: ['delivery_order_items.stock_movement_id', 'stock_movements.value_delta'], failed: null, rows: [],
    }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('aging-vs-gl also lists the live Receive/Pay a legacy refund may have reduced in place, with the probed columns', async () => {
    const present = ['journal_entries.source_type', 'parties.opening_receivable', 'parties.opening_payable', 'payment_allocations.is_cancelled'];
    const queryRaw = vi.fn().mockResolvedValue([]).mockResolvedValueOnce(present.map((name) => ({ name })));
    const [result] = await runReportsAudit(txOf(queryRaw), { only: ['aging-vs-gl'] });
    expect(result).toMatchObject({ unavailable: null, failed: null });
    const queries = queryRaw.mock.calls.slice(1).map((c) => c[0] as Prisma.Sql);
    const inPlace = queries.find((q) => q.values.includes('refund-in-place-candidate'));
    expect(sqlOf(inPlace!)).toContain('WHERE r.cause = ?');
    expect(sqlOf(inPlace!)).toContain('NOT pa.is_cancelled');
    expect(sqlOf(inPlace!)).not.toContain('source_payment_id');
    expect(queries.some((q) => sqlOf(q).includes('no allocation rows left'))).toBe(true);
  });

  it('runs cash-prefix with the cash users found and maps the date to the business day', async () => {
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([{ name: 'payments.account_id' }])
      .mockResolvedValueOnce([{ key: 'a-1', document: '1.1.10', date: new Date('2401-03-01T17:30:00.000Z'), who: 'Bank X', amount: '5.00', cause: 'under-1.1', detail: 'd' }]);
    const [result] = await runReportsAudit(txOf(queryRaw), { only: ['cash-prefix'] });
    expect(result!.rows).toEqual([{ section: 'cash-prefix', key: 'a-1', document: '1.1.10', date: '2401-03-02', who: 'Bank X', amount: '5.00', cause: 'under-1.1', detail: 'd' }]);
    const text = sqlOf(queryRaw.mock.calls[1]![0] as Prisma.Sql);
    expect(text).toContain('FROM payments WHERE account_id IS NOT NULL');
    expect(text).not.toContain('payment_requests');
  });

  it('a failing section rolls back to its savepoint and reports the database message', async () => {
    const queryRaw = vi.fn().mockRejectedValueOnce(new Error('relation  "x"\n does not exist'));
    const executeRaw = vi.fn();
    const [result] = await runReportsAudit(txOf(queryRaw, executeRaw), { only: ['report-groups'] });
    expect(result).toMatchObject({ id: 'report-groups', unavailable: null, failed: 'relation "x" does not exist', rows: [] });
    expect(executeRaw.mock.calls.map((c) => (c[0] as readonly string[]).join(''))).toEqual([
      'SAVEPOINT reports_audit_section', 'ROLLBACK TO SAVEPOINT reports_audit_section',
    ]);
  });
});

describe('reportsAuditCsv', () => {
  it('writes the header, the rows (a negative amount as a number, other text formula-guarded), and one row per unavailable or failed section', () => {
    const csv = reportsAuditCsv([
      { id: 'report-groups', title: 't', unavailable: null, failed: null, rows: [
        { section: 'report-groups', cause: 'inherited', key: 'a-1', document: '1.6.9', date: null, who: 'NON_CURRENT_ASSET / INVESTING', amount: null, detail: 'Truk, inherited from 1.6' },
      ] },
      { id: 'sales-cost', title: 't', unavailable: ['stock_movements.value_delta'], failed: null, rows: [] },
      { id: 'aging-vs-gl', title: 't', unavailable: null, failed: null, rows: [
        { section: 'aging-vs-gl', cause: 'ar-differs-from-gl', key: 'p-1', document: 'AR', date: null, who: '-Pelanggan', amount: '-1000.00', detail: '=x' },
        { section: 'aging-vs-gl', cause: 'ap-differs-from-gl', key: 'p-2', document: 'AP', date: null, who: null, amount: '-=1+2', detail: 'd' },
      ] },
      { id: 'perf', title: 't', unavailable: null, failed: 'boom', rows: [] },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,who,amount,detail',
      'report-groups,inherited,a-1,1.6.9,,NON_CURRENT_ASSET / INVESTING,,"Truk, inherited from 1.6"',
      'sales-cost,not-available,,,,,,missing columns: stock_movements.value_delta',
      "aging-vs-gl,ar-differs-from-gl,p-1,AR,,'-Pelanggan,-1000.00,'=x",
      "aging-vs-gl,ap-differs-from-gl,p-2,AP,,,'-=1+2,d",
      'perf,failed,,,,,,boom',
      '',
    ]);
  });
});
