import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRepairArgs, readDecisions } from '../lib/repairCli';

const APPLY = [
  '--apply', '--approved-plan', 'p.manifest.json', '--approval', 'id-uji-1', '--operator-user', 'operator-uji',
];
const MEMO = ['--approval', 'id-uji-2', '--operator-user', 'operator-uji'];
const without = (flag: string) => APPLY.filter((a, i) => a !== flag && APPLY[i - 1] !== flag);

describe('parseRepairArgs', () => {
  it('is a dry run by default', () => {
    expect(parseRepairArgs([])).toMatchObject({ mode: 'dry-run', batchSize: 25, timeoutMs: 300_000, allowActiveSessions: false, options: {} });
    expect(parseRepairArgs(['--out', 'a.csv', '--decisions', 'd.csv', '--timeout', '900'])).toMatchObject({ out: 'a.csv', decisions: 'd.csv', timeoutMs: 900_000 });
  });

  it('reads a complete --apply', () => {
    expect(parseRepairArgs([...APPLY, '--resume', 'run-1', '--batch-size', '5', '--allow-active-sessions'])).toMatchObject({
      mode: 'apply', approvedPlan: 'p.manifest.json', approvalId: 'id-uji-1', requestApproval: false,
      operatorUser: 'operator-uji', resumeRunId: 'run-1', batchSize: 5, allowActiveSessions: true,
    });
  });

  it.each(['--approved-plan', '--approval', '--operator-user'])('refuses --apply without %s', (flag) => {
    expect(() => parseRepairArgs(without(flag))).toThrow(`--apply needs ${flag}`);
  });

  it('names every missing option at once', () => {
    expect(() => parseRepairArgs(['--apply'])).toThrow(/approved-plan.*needs --approval;.*operator-user/);
    expect(() => parseRepairArgs(['--undo', 'run-1'])).toThrow(/--undo needs --approval;.*operator-user/);
  });

  it.each([
    [['--include-closed-years'], 'unknown argument --include-closed-years'],
    [['file.csv'], 'unknown argument file.csv'],
    [['--out'], '--out needs a value'],
    [['--out', '--decisions', 'd.csv'], '--out needs a value'],
    [['--out', 'a', '--out', 'b'], '--out is given twice'],
    [['--approval', 'id-uji-1'], '--approval only goes with --apply'],
    [['--approved-by', 'Akuntan Uji'], 'unknown argument --approved-by'],
    [['--request-approval'], '--request-approval needs --operator-user'],
    [[...APPLY, '--request-approval'], 'not with --apply'],
    [['--batch-size', '0'], '--batch-size is a whole number'],
    [[...APPLY, '--undo', 'run-1'], 'use either --undo or --apply'],
    [['--undo', 'run-1', '--close', 'run-1', ...MEMO], 'use either --undo or --close'],
  ])('refuses %j', (argv, text) => {
    expect(() => parseRepairArgs(argv)).toThrow(text);
  });

  it.each(['--undo', '--close'])('%s takes the memo and the operator, and refuses every flag it would ignore', (mode) => {
    const argv = [mode, 'run-1', ...MEMO];
    const id = mode === '--undo' ? { mode: 'undo', undoRunId: 'run-1' } : { mode: 'close', closeRunId: 'run-1' };
    expect(parseRepairArgs(argv)).toMatchObject({ ...id, approvalId: 'id-uji-2', operatorUser: 'operator-uji' });
    const ignored = [
      ['--decisions', 'd.csv'], ['--resume', 'run-2'], ['--approved-plan', 'p'], ['--batch-size', '5'], ['--out', 'a.csv'],
      ['--timeout', '9'], ['--allow-active-sessions'], ['--phase', 'party'], ['--prune'],
    ];
    for (const flag of ignored) {
      expect(() => parseRepairArgs([...argv, ...flag], { flags: ['phase'], switches: ['prune'] }), flag[0]).toThrow(`${flag[0]} does not go with ${mode}`);
    }
    expect(() => parseRepairArgs([mode, 'run-1'])).toThrow(new RegExp(`${mode} needs --approval;.*operator-user`));
  });

  it.each(['--undo', '--close'])('%s can be asked for: the operator, and no approval yet', (mode) => {
    expect(parseRepairArgs([mode, 'run-1', '--request-approval', '--operator-user', 'operator-uji'])).toMatchObject({ requestApproval: true, approvalId: null });
    expect(() => parseRepairArgs([mode, 'run-1', '--request-approval', ...MEMO])).toThrow('--approval does not go with');
  });

  it('takes the own flags of a script, and only of that script', () => {
    const own = { flags: ['phase'], switches: ['prune'] };
    expect(parseRepairArgs(['--phase', 'party', '--prune'], own).options).toEqual({ phase: 'party', prune: 'yes' });
    expect(() => parseRepairArgs(['--phase', 'party'])).toThrow('unknown argument --phase');
  });
});

describe('readDecisions', () => {
  it('leaves the decided lines a script reads itself to its own flag, which must name the same file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'repair-cli-'));
    try {
      const file = path.join(dir, 'a.csv');
      const text = 'key,decision\nNEW,apply\nNEW,skip\nB,skip\n';
      writeFileSync(file, text);
      const script = { ownLines: { flag: 'answers', keys: ['NEW'] } };
      const b = [{ key: 'B', decision: 'skip', counter: '' }];
      expect(readDecisions(script, text, { answers: file })).toEqual(b);
      expect(() => readDecisions(script, text, {})).toThrow('the decision of the NEW lines counts in the file of --answers');
      expect(() => readDecisions(script, `${text}C,skip\n`, { answers: file })).toThrow('give the same file');
      expect(readDecisions(script, 'key,decision\nNEW,\nB,skip\n', {})).toEqual(b);
      expect(() => readDecisions({}, text, {})).toThrow('decides a row twice: NEW');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
