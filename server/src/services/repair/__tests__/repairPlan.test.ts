/** Unit tests of the repair run framework (PR-11.F1a): hashes, approval, manifest and the CSV files. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasSqlState } from '../../../utils/errors';
import {
  approvalHashOf, approvalProblems, decisionKeys, decisionProblems, matchApproval, parseDecisionsCsv, reuseProblem, type RepairDecision,
} from '../repairApproval';
import { parseCorrectionsCsv, writeCorrectionsCsv, type CorrectionCsvRow } from '../repairCorrections';
import {
  buildManifest, databaseTarget, parseManifest, readCsv, sameInstance, writeCsv, writeEffectiveCsv, writePlanCsv, type InstanceIdentity,
} from '../repairManifest';
import { approvalRows, buildRepairPlan, rowFingerprint, type RepairClass, type RepairPlanRow } from '../repairPlan';

const dec = (v: string) => new Prisma.Decimal(v);
const NOW = new Date('2502-03-01T02:00:00Z');
const HOUR = 3_600_000;
const INSTANCE: InstanceIdentity = { systemIdentifier: '7001', host: 'localhost', port: 5435, database: 'uji', databaseOid: '16400' };

function row(key: string, cls: RepairClass = 'repair', extra: Partial<RepairPlanRow> = {}): RepairPlanRow {
  return {
    key, cls, action: 'void-ale', fingerprint: rowFingerprint(cls, 'void-ale', { key }), fiscalYear: '2502', yearClosed: false,
    originFiscalYear: null, originClosed: false, amount: dec('1000.5'), detail: {}, ...extra,
  };
}
const planOf = (...rows: RepairPlanRow[]) => buildRepairPlan('e11-uji', 1, rows);
const decided = (key: string, decision: string, counter = ''): RepairDecision => ({ key, decision, counter });

let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'repair-unit-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('plan hash and fingerprints', () => {
  it('does not depend on the row order, and covers only the rows an approval covers', () => {
    const [a, b] = [row('JE-a'), row('JE-b')];
    expect(planOf(a, b).planHash).toBe(planOf(b, a).planHash);
    expect(planOf(a, b, row('JE-c', 'closed-year')).planHash).toBe(planOf(a, b).planHash);
    expect(planOf(a, b, row('JE-c', 'review', { choices: ['skip', 'apply'] })).planHash).not.toBe(planOf(a, b).planHash);
  });

  it('changes with a fact, the class or the action, not with key order or the scale of a Decimal', () => {
    const base = rowFingerprint('repair', 'void-ale', { ids: ['1', '2'], debit: dec('10.00'), at: NOW });
    expect(rowFingerprint('repair', 'void-ale', { at: NOW, debit: dec('10'), ids: ['1', '2'] })).toBe(base);
    expect(rowFingerprint('repair', 'void-ale', { ids: ['1', '2'], debit: dec('10.01'), at: NOW })).not.toBe(base);
    expect(rowFingerprint('irreversible', 'void-ale', { ids: ['1', '2'], debit: dec('10.00'), at: NOW })).not.toBe(base);
    expect(rowFingerprint('repair', 'retag-fy', { ids: ['1', '2'], debit: dec('10.00'), at: NOW })).not.toBe(base);
  });

  it('refuses a repeated key and a key with ":"', () => {
    expect(() => planOf(row('JE-a'), row('JE-a'))).toThrow('JE-a');
    expect(() => planOf(row('JE:a'))).toThrow('JE:a');
  });
});

describe('decisions', () => {
  const plan = planOf(
    row('A'), row('B', 'review', { choices: ['skip', 'counter:', 'apply'] }), row('C', 'irreversible'), row('D', 'closed-year'),
  );

  it('approvalHash changes with one decision or counter, not with the order of the lines', () => {
    const hash = approvalHashOf(plan.planHash, [decided('B', 'apply'), decided('C', 'apply')]);
    expect(approvalHashOf(plan.planHash, [decided('C', 'apply'), decided('B', 'apply')])).toBe(hash);
    expect(approvalHashOf(plan.planHash, [decided('B', 'skip'), decided('C', 'apply')])).not.toBe(hash);
    expect(approvalHashOf(plan.planHash, [decided('B', 'apply', '6.38'), decided('C', 'apply')])).not.toBe(hash);
    expect(approvalHashOf(plan.planHash, [decided('B', 'apply')])).not.toBe(hash);
    expect(approvalHashOf(plan.planHash, [decided('B', 'apply'), decided('C', 'apply')], 1)).not.toBe(hash);
  });

  it('reads a spreadsheet CSV: BOM, semicolons, spaces and capitals; blank lines are no decision', () => {
    expect(parseDecisionsCsv('\uFEFFkey;decision;counter\nB; Counter: 6.38 ;\nC;APPLY;6.10\nA;;\n'))
      .toEqual([decided('B', 'counter:6.38'), decided('C', 'apply', '6.10')]);
    expect(parseDecisionsCsv('key,decision\nB,link-closing:JV-2502/01\n')).toEqual([decided('B', 'link-closing:JV-2502/01')]);
    expect(() => parseDecisionsCsv('key,decision\nB,skip\nB,apply\n')).toThrow('twice: B');
    expect(() => parseDecisionsCsv('key,note\nB,skip\n')).toThrow('columns key and decision');
    expect(parseDecisionsCsv('key,decision\nNEW,apply\nNEW,skip\nB,skip\n', ['NEW'])).toEqual([decided('B', 'skip')]);
  });

  it('refuses a decisions file without its columns even when it has no line; blank lines still count as listed', () => {
    for (const text of ['', '\n', 'key;note\n', 'kunci,keputusan\n']) expect(() => parseDecisionsCsv(text)).toThrow('columns key and decision');
    expect(parseDecisionsCsv('key;decision\n')).toEqual([]);
    expect([...decisionKeys('key;decision\nA;\nB;skip\n')]).toEqual(['A', 'B']);
  });

  it('accepts only the decisions a row offers', () => {
    const ok = [decided('A', 'skip'), decided('B', 'counter:6.38'), decided('C', 'apply'), decided('gone', 'apply')];
    expect(decisionProblems(plan, ok)).toEqual([]);
    const bad = [decided('A', 'split'), decided('B', 'counter:'), decided('C', 'accept'), decided('D', 'apply')];
    expect(decisionProblems(plan, bad)).toHaveLength(4);
  });

  it('an irreversible row with choices takes its own choices, not a bare "apply"', () => {
    const own = planOf(row('V', 'irreversible', { choices: ['void-split', 'void-only', 'skip'] }));
    expect(decisionProblems(own, [decided('V', 'void-only')])).toEqual([]);
    expect(decisionProblems(own, [decided('V', 'apply')])).toHaveLength(1);
  });
});

describe('matching the approved plan', () => {
  const plan = planOf(row('A'), row('B', 'review', { choices: ['skip', 'apply'] }), row('C', 'irreversible'), row('D', 'closed-year'));
  const manifest = buildManifest(plan, { instance: INSTANCE, options: {}, approvalHash: approvalHashOf(plan.planHash, []), attempt: 0, operator: null, now: NOW });
  const statuses = (current = plan, decisions: RepairDecision[] = []) =>
    Object.fromEntries(matchApproval(current, manifest, decisions).map((m) => [m.key, m.status]));

  it('applies a repair by default, a choice by its decision and an irreversible row only on "apply"', () => {
    expect(statuses()).toEqual({ A: 'apply', B: 'skipped-by-decision', C: 'skipped-by-decision' });
    expect(statuses(plan, [decided('A', 'skip'), decided('B', 'apply'), decided('C', 'apply')]))
      .toEqual({ A: 'skipped-by-decision', B: 'apply', C: 'apply' });
  });

  it('leaves alone a new row, a changed row, a row that is gone and one whose class changed', () => {
    const changed = { ...row('A'), fingerprint: rowFingerprint('repair', 'void-ale', { key: 'A', amount: 2 }) };
    expect(statuses(planOf(changed, row('B', 'closed-year'), row('D'), row('N')), [decided('C', 'apply')])).toEqual({
      A: 'changed-since-plan', B: 'changed-since-plan', C: 'changed-since-plan', D: 'not-in-plan', N: 'not-in-plan',
    });
  });

  it('a row the resumed run wrote itself is neither changed nor written again, whatever is left of it', () => {
    const left = planOf({ ...row('A', 'review') }, row('B', 'review', { choices: ['skip', 'apply'] }), row('N'));
    const match = matchApproval(left, manifest, [], new Set(['A', 'C', 'N']));
    expect(match.map((m) => [m.key, m.status])).toEqual([['A', 'applied-before'], ['B', 'skipped-by-decision'], ['C', 'applied-before'], ['N', 'not-in-plan']]);
  });

  it('writes an irreversible row under any choice the accountant gave, never by default', () => {
    const own = planOf(row('V', 'irreversible', { choices: ['void-split', 'void-only', 'skip'] }));
    const status = (decision: string) => matchApproval(own, { rows: approvalRows(own) }, [decided('V', decision)])[0].status;
    expect(['void-split', 'void-only', 'skip', ''].map(status)).toEqual(['apply', 'apply', 'skipped-by-decision', 'skipped-by-decision']);
  });

  it('binds the choices and the cause: equal facts with another default do not decide an approved row', () => {
    const pair = row('S', 'repair', { choices: ['skip', 'apply'], cause: 'stt' });
    const approved = planOf(pair);
    const match = (now: RepairPlanRow) => matchApproval(planOf(now), { rows: approvalRows(approved) }, [])[0];
    expect(match(pair)).toMatchObject({ status: 'skipped-by-decision', decision: 'skip' });
    // The approved default stays visible, although the row would now be written without a decision.
    expect(match(row('S', 'repair', { cause: 'stt' }))).toMatchObject({ status: 'changed-since-plan', decision: 'skip' });
    expect(match({ ...pair, choices: ['apply', 'skip'] })).toMatchObject({ status: 'changed-since-plan', decision: 'skip' });
    expect(match({ ...pair, cause: 'lain' })).toMatchObject({ status: 'changed-since-plan' });
    expect(planOf({ ...pair, choices: ['apply', 'skip'] }).planHash).not.toBe(approved.planHash);
  });

  it('a row that improved since the approval is still approved, under the fingerprint it was approved with', () => {
    const worse = row('W', 'review', { choices: ['skip', 'apply'], cause: 'cash' });
    const match = (now: RepairPlanRow, approved: RepairPlanRow) =>
      matchApproval(planOf(now), { rows: approvalRows(planOf(approved)) }, [decided('W', 'apply')])[0];
    const better = { ...worse, fingerprint: 'lebih baik', approvedAs: [worse.fingerprint] };
    expect(match(better, worse)).toMatchObject({ status: 'apply', row: { fingerprint: worse.fingerprint } });
    expect(match(worse, better).status).toBe('changed-since-plan');
    expect(match({ ...better, cause: 'lain' }, worse).status).toBe('changed-since-plan');
    // The approval of the better row does not name the other one.
    expect(planOf(better).planHash).toBe(planOf({ ...better, approvedAs: undefined }).planHash);
  });

  const run = {
    script: 'e11-uji', version: 1, instance: INSTANCE, options: {}, decisions: [] as RepairDecision[],
    approvedHash: approvalHashOf(plan.planHash, []).slice(0, 12), now: new Date(NOW.getTime() + 71 * HOUR),
  };

  it('accepts the approved run on the same database', () => {
    expect(approvalProblems(parseManifest(JSON.stringify(manifest)), run)).toEqual([]);
  });

  it.each([
    ['another database under the same name', { instance: { ...INSTANCE, databaseOid: '16401' } }, 'another database'],
    ['an expired manifest', { now: new Date(NOW.getTime() + 72 * HOUR) }, 'expired'],
    ['another script', { script: 'e11-lain' }, 'the manifest is of e11-uji'],
    ['another version', { version: 2 }, 'this is e11-uji version 2'],
    ['other script options', { options: { phase: 'rest' } }, 'options differ'],
    ['a wrong hash', { approvedHash: '000000000000' }, '--approved-hash'],
    ['a decision changed after the dry run', { decisions: [decided('B', 'apply')] }, 'decisions differ'],
  ])('refuses %s', (_name, change, text) => {
    expect(approvalProblems(manifest, { ...run, ...change }).join('; ')).toContain(text);
  });

  it('refuses an edited manifest and one that still waits for decisions', () => {
    expect(approvalProblems({ ...manifest, rows: { ...manifest.rows, X: 'f' } }, run)).toEqual(['the rows of the manifest do not match its planHash']);
    expect(approvalProblems({ ...manifest, expiresAt: '2599-01-01T00:00:00.000Z' }, { ...run, now: new Date(NOW.getTime() + 73 * HOUR) })).toHaveLength(1);
    expect(approvalProblems({ ...manifest, approvalHash: null }, run)).toEqual([expect.stringContaining('--decisions')]);
  });

  it('one approval is one run; only the same unfinished run resumes', () => {
    const open = { runId: 'r1', script: 'e11-uji', ended: false };
    expect(reuseProblem([], null)).toBeNull();
    expect(reuseProblem([open], null)).toContain('already used by run r1');
    expect(reuseProblem([open], 'r1')).toBeNull();
    expect(reuseProblem([{ ...open, ended: true }], 'r1')).toContain('cannot be resumed');
    expect(reuseProblem([open], 'r2')).toContain('not started with this approval');
  });
});

describe('instance identity', () => {
  it('uses host and port only when no side knows the cluster id', () => {
    expect(sameInstance(INSTANCE, { ...INSTANCE, host: 'db', port: 5432 })).toBe(true);
    expect(sameInstance(INSTANCE, { ...INSTANCE, systemIdentifier: '7002' })).toBe(false);
    expect(sameInstance(INSTANCE, { ...INSTANCE, systemIdentifier: null })).toBe(false);
    const blind = { ...INSTANCE, systemIdentifier: null };
    expect(sameInstance(blind, blind)).toBe(true);
    expect(sameInstance(blind, { ...blind, port: 5432 })).toBe(false);
  });

  it('reads the target without the credentials', () => {
    expect(databaseTarget('postgresql://user:rahasia@db.local/uji?schema=public')).toEqual({ host: 'db.local', port: 5432, database: 'uji' });
  });
});

describe('CSV files', () => {
  it('never overwrites a file, which may hold the decisions of the accountant', () => {
    const file = path.join(dir, 'plan.csv');
    const plan = planOf(row('A', 'review', {
      choices: ['skip', 'apply'], detail: { document: '=JV-1', date: '2502-01-02', status: 'Cancelled' },
      impact: [{ scope: 'party', role: 'AR', key: 'p1', label: 'PT Uji', before: dec('10'), after: dec('0') }],
    }));
    writePlanCsv(file, plan, new Map([['A', { decision: 'skip' }]]));
    expect(readCsv(readFileSync(file, 'utf8'))[0]).toMatchObject({
      script: 'e11-uji', cls: 'review', key: 'A', document: '=JV-1', date: '2502-01-02', amount: '1000.50',
      impact: 'AR PT Uji: 10.00 -> 0.00', detail: 'status=Cancelled; choices=skip|apply', decision: 'skip', applied: 'no',
    });
    expect(() => writePlanCsv(file, plan, new Map())).toThrow('EEXIST');
  });

  it('gives an approved row that left the plan a line of its own', () => {
    const file = path.join(dir, 'gone.csv');
    writePlanCsv(file, planOf(row('A')), new Map([['Z', { decision: 'apply', applied: 'changed-since-plan', runId: 'r1', approvedBy: 'Akuntan Uji' }]]));
    const rows = readCsv(readFileSync(file, 'utf8'));
    expect(rows.map((r) => [r.key, r.applied])).toEqual([['A', 'no'], ['Z', 'changed-since-plan']]);
    expect(rows[1]).toMatchObject({ script: 'e11-uji', cls: '', decision: 'apply', run_id: 'r1', approved_by: 'Akuntan Uji' });
  });

  it('writes a large file in chunks without losing a line', () => {
    const file = path.join(dir, 'large.csv');
    writeCsv(file, ['n'], Array.from({ length: 1201 }, (_, i) => [i]));
    expect(readCsv(readFileSync(file, 'utf8')).map((r) => Number(r.n))).toEqual(Array.from({ length: 1201 }, (_, i) => i));
  });

  it('effective CSV: journal lines, account totals, result per year and the impact of all rows together', () => {
    const file = path.join(dir, 'effective.csv');
    const line = (accountNumber: string, rootType: 'EXPENSE' | 'LIABILITY', debit: string, credit: string) =>
      ({ accountNumber, accountName: accountNumber, rootType, debit: dec(debit), credit: dec(credit), fiscalYear: '2502' });
    const item = (key: string, after: string) => ({
      row: row(key, 'repair', { impact: [{ scope: 'party', role: 'AP', key: 'p1', label: 'PT Uji', before: dec('10'), after: dec(after) }] }),
      decision: 'apply', counter: '',
    });
    writeEffectiveCsv(file, [
      { item: item('A', '7'), lines: [line('6.1', 'EXPENSE', '3', '0'), line('2.1', 'LIABILITY', '0', '3')] },
      { item: item('B', '6'), lines: [line('6.1', 'EXPENSE', '4', '0'), line('2.1', 'LIABILITY', '0', '4')] },
    ]);
    const rows = readCsv(readFileSync(file, 'utf8'));
    expect(rows.map((r) => r.section)).toEqual(['journal', 'journal', 'journal', 'journal', 'account', 'account', 'profit-loss', 'party']);
    expect(rows[5]).toMatchObject({ account_number: '6.1', debit: '7.00', credit: '0.00' });
    expect(rows[6]).toMatchObject({ fiscal_year: '2502', after: '-7.00' });
    expect(rows[7]).toMatchObject({ key: 'AP', party: 'PT Uji', before: '10.00', after: '3.00' });
  });

  it('effective CSV: a decision that writes nothing keeps the difference of its party', () => {
    const file = path.join(dir, 'effective-leave.csv');
    const impact = { scope: 'party' as const, role: 'AR', key: 'p1', label: 'PT Uji', before: dec('-10'), after: dec('0') };
    const item = (key: string, decision: string) => ({ row: row(key, 'repair', { choices: ['reclass', 'leave'], impact: [impact] }), decision, counter: '' });
    writeEffectiveCsv(file, [
      { item: item('A', 'leave'), lines: [], impact: [] },
      { item: item('B', 'reclass'), lines: [], impact: [{ ...impact, after: dec('-6') }] },
    ]);
    expect(readCsv(readFileSync(file, 'utf8')).at(-1)).toMatchObject({ section: 'party', before: '-10.00', after: '-6.00' });
  });

  const correction: CorrectionCsvRow = {
    key: 'JE-1', date: '', kind: 'party-adjust', accountNumber: '3.2', debit: dec('1500.25'), credit: dec('0'), partyCode: 'C-001', from: true,
    memo: '-koreksi, "lama"', finding: 'e11-uji:JE-1', originFiscalYear: '2501', originClosed: true, counter: '6.38', status: 'proposed', decision: '',
  };

  it('corrections CSV reads back as written', () => {
    const file = path.join(dir, 'corrections.csv');
    const rows = [correction, { ...correction, debit: dec('0'), credit: dec('1500.25'), partyCode: null, from: false, counter: null, status: 'review' as const }];
    writeCorrectionsCsv(file, rows);
    expect(parseCorrectionsCsv(readFileSync(file, 'utf8'))).toEqual(rows);
  });

  it('corrections CSV with an unreadable amount or kind is refused with its line', () => {
    const file = path.join(dir, 'bad.csv');
    writeCorrectionsCsv(file, [correction]);
    const text = readFileSync(file, 'utf8');
    expect(() => parseCorrectionsCsv(text.replace('1500.25', '1.500'))).toThrow(/line 2: debit/);
    expect(() => parseCorrectionsCsv(text.replace('party-adjust', 'lain'))).toThrow(/line 2: kind/);
  });
});

describe('hasSqlState', () => {
  it('finds the code where the driver adapter leaves it', () => {
    expect(hasSqlState({ code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'TransactionWriteConflict', originalCode: '40001' } } } }, '40001')).toBe(true);
    expect(hasSqlState({ cause: { originalCode: '40001' } }, '40001')).toBe(true);
    expect(hasSqlState({ code: 'P2010' }, '40001')).toBe(false);
    expect(hasSqlState(null, '40001')).toBe(false);
  });
});
