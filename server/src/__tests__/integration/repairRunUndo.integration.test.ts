/**
 * Integration test of the run audit, the recorded decisions, the undo and the test helpers of the
 * step-11 repairs (PR-11.F1b), with a toy script that corrects the narration of its own journals
 * (undo kind restore-columns).
 *
 * Fixture year 2522 (unique to this file). The command line tests need commits, so their fixtures are
 * tagged and removed in afterAll, audit rows through auditPurge; the others run in a rolled-back transaction.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Prisma, type FiscalYear } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { runRepairCli, type RepairRunAudit, type RepairScript } from '../../scripts/repair/lib/repairCli';
import { runSalesPaymentAudit } from '../../services/audit/salesPaymentAudit';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { hasOpenLegacyCogsQueue } from '../../services/inventory/negativeStockSettle';
import { findAleFiscalYearMismatches } from '../../services/ledger/aleFiscalYearCheck';
import { findAleJournalMismatches } from '../../services/ledger/aleSyncCheck';
import { findNonJournalAle } from '../../services/ledger/nonJournalAle';
import { legacyRevisionsSql } from '../../services/purchasing/purchaseAuditSql';
import type { RepairRegistryEntry } from '../../services/repair/registry';
import { endRun, loadRun, loadRunItems, recordRepairItem, startRun } from '../../services/repair/repairAudit';
import { acquireRunLock } from '../../services/repair/repairBatch';
import { undecided } from '../../services/repair/earlierRepairs';
import { loadRepairDecisions, recordRepairDecision } from '../../services/repair/repairDecisions';
import { assertRepairPeriodsOpen, periodStatusNoLock, readPlanTx, rowFingerprint, type RepairClass, type RepairPlanRow, type Tx } from '../../services/repair/repairPlan';
import { systemAccounts } from '../../services/systemAccounts';
import { approvePrinted } from '../helpers/repairApprovalFixture';
import { purgeAuditRows } from '../helpers/auditPurge';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  activeRevisionOfCancelledInvoice, closeFixtureYear, excessReturnCredit, legacyCogsQueue, legacyJournal, legacyLedger, negativeDocument,
  overpaidPayment, reversedJournal, type LegacyBook,
} from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx,
} from '../helpers/repairRun';
import { createSalesFlowWorld } from '../helpers/salesFlowFixture';
import { partlyBilledNote } from '../helpers/v425SalesFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2522;
/** Reserve years of plan §6.3 (with the one after it), never committed. */
const ROLLED_BACK = 2527;
const TAG = `IT2522-${Date.now()}`;
const SCRIPT = 'e11-uji-catatan';
const NOW = new Date(`${Y}-06-01T03:00:00Z`);
const FIXED = 'catatan benar';
const REGISTRY: RepairRegistryEntry[] = [{
  script: SCRIPT, runbook: [{ stage: 'R9', order: 9 }], lockSteps: [], detection: ['-'], decisionKey: 'JE-<journalId>', undo: 'partial', undoBlockedBy: [],
}];

/** Class and choices by the old narration; 'biasa' is corrected without a decision. */
const KINDS: Record<string, { cls: RepairClass; choices?: string[] }> = {
  biasa: { cls: 'repair' }, pilihan: { cls: 'repair', choices: ['accept', 'apply'] }, final: { cls: 'irreversible' },
  lewati: { cls: 'review', choices: ['skip', 'apply'] },
};

interface ToyOptions {
  undo?: RepairScript['undo'] | null;
  /** Called inside the batch before a row is written. */
  before?: (key: string) => void;
}

/** Corrects the narration of the journals numbered `<prefix>-...`: 'accept' leaves it, 'final' cannot be taken back. */
function toyScript(prefix: string, opts: ToyOptions = {}): RepairScript {
  const refsOf = async (tx: Tx, id: string) => {
    const [je, ledger] = [
      await tx.journalEntry.findUniqueOrThrow({ where: { id } }), await tx.accountingLedgerEntry.findMany({ where: { referenceId: id } }),
    ];
    return [je, ...ledger].map((r) => ({ date: r.date, fiscalYearId: r.fiscalYearId }));
  };
  const plan = async (tx: Tx): Promise<RepairPlanRow[]> => {
    const found = await tx.journalEntry.findMany({ where: { entryNumber: { startsWith: `${prefix}-` }, narration: { not: FIXED } } });
    const rows: RepairPlanRow[] = [];
    for (const je of found) {
      const period = await periodStatusNoLock(tx, await refsOf(tx, je.id));
      const { cls, choices } = period.cls ? { cls: period.cls, choices: undefined } : { choices: undefined, ...KINDS[je.narration ?? ''] };
      rows.push({
        key: `JE-${je.id}`, cls, choices, action: 'fix-note', fingerprint: rowFingerprint(cls, 'fix-note', { note: je.narration }), fiscalYear: period.fiscalYear,
        yearClosed: period.yearClosed, originFiscalYear: null, originClosed: false, amount: null, detail: { document: je.entryNumber },
      });
    }
    return rows;
  };
  const idOf = (key: string) => key.slice(3);
  const noteOf = async (tx: Tx, id: string) => (await tx.journalEntry.findUnique({ where: { id } }))?.narration ?? null;
  const setNote = (tx: Tx, id: string, narration: string) => tx.journalEntry.update({ where: { id }, data: { narration } });
  return {
    name: SCRIPT, version: 1, plan,
    step: {
      ledger: true,
      journalIds: ({ row }) => [idOf(row.key)],
      lock: async (tx, items) => {
        await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ANY(${items.map((i) => idOf(i.row.key))}::text[]) ORDER BY id FOR UPDATE`;
      },
      current: async (tx) => new Map((await plan(tx)).map((r) => [r.key, r.fingerprint])),
      apply: async (tx, { row, decision }, ctx) => {
        opts.before?.(row.key);
        if (decision === 'accept') return;
        const id = idOf(row.key);
        await assertRepairPeriodsOpen(tx, await refsOf(tx, id));
        const before = await noteOf(tx, id);
        await setNote(tx, id, FIXED);
        await recordRepairItem(tx, ctx, {
          action: 'fix-note', entityType: 'JournalEntry', entityId: id, before: { note: before }, after: { note: FIXED },
          undo: row.cls === 'irreversible' ? null : { kind: 'restore-columns' },
        });
      },
    },
    undo: opts.undo === null ? {} : opts.undo ?? {
      'restore-columns': {
        periods: (tx, item) => refsOf(tx, item.entityId),
        current: async (tx, item) => ({ note: await noteOf(tx, item.entityId) }),
        undo: async (tx, item) => { await setNote(tx, item.entityId, (item.before as { note: string }).note); },
      },
    },
  };
}

class Rollback extends Error {}
async function inRollback(fn: (tx: Tx, book: LegacyBook & { fy: FiscalYear }) => Promise<void>, year = ROLLED_BACK): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      const fy = await createFiscalYear(tx, { year });
      const { id: userId } = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
      await fn(tx, { fy, fyId: fy.id, userId });
      throw new Rollback();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  } finally {
    systemAccounts.invalidateCache();
  }
}

let seq = 0;
type Db = Prisma.TransactionClient;

/** Balanced journals with the given old narrations; returns their number prefix and ids by narration, in order. */
async function journals(tx: Db, book: LegacyBook, day: string, notes: string[], ledgerFyIds?: string[]): Promise<{ prefix: string; ids: string[] }> {
  const prefix = `${TAG}-${++seq}`;
  const [debit, credit] = await Promise.all(['CASH', 'SALES'].map(async (role) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role } })).accountId));
  const ids: string[] = [];
  for (const [i, narration] of notes.entries()) {
    const { id } = await legacyJournal(tx, book, {
      day, narration, entryNumber: `${prefix}-${i}`, ledgerFyIds, lines: [{ accountId: debit, debit: 100 }, { accountId: credit, credit: 100 }],
    });
    ids.push(id);
  }
  return { prefix, ids };
}

const notesOf = async (db: Db, prefix: string) =>
  (await db.journalEntry.findMany({ where: { entryNumber: { startsWith: `${prefix}-` } }, orderBy: { entryNumber: 'asc' } })).map((j) => j.narration);

d('run, resume and undo from the command line', () => {
  let dir: string;
  let book: LegacyBook;
  let operator: { userId: string; role: string };

  const file = (name: string) => path.join(dir, name);
  const cli = async (script: RepairScript, argv: string[], deps: { audit?: RepairRunAudit; registry?: RepairRegistryEntry[]; now?: Date } = {}) => {
    const lines: string[] = [];
    const code = await runRepairCli(script, argv, { registry: REGISTRY, log: (l) => lines.push(l), ...deps, now: () => deps.now ?? NOW });
    return { code, text: lines.join('\n') };
  };
  let owner: { userId: string; role: string };
  const by = () => ['--operator-user', operator.role];
  /** Asks for the approval of `argv` and gives it under the memo `ref`: the arguments that use it. */
  const approved = async (script: RepairScript, argv: string[], ref: string, now = NOW): Promise<string[]> => {
    const asked = await cli(script, [...argv, '--request-approval', ...by()], { now });
    expect(asked.code, asked.text).not.toBe(2);
    return ['--approval', await approvePrinted(prisma, asked.text, { userId: owner.userId, memoNumber: ref, now }), ...by()];
  };
  /** An undo or a close of the run, with an approval of its own. */
  const whole = async (script: RepairScript, mode: '--undo' | '--close', runId: string, ref: string, now = NOW) =>
    cli(script, [mode, runId, ...(await approved(script, [mode, runId], ref, now))], { now });
  /** Dry run into `<name>.csv`, then the arguments of its apply. */
  const approve = async (script: RepairScript, name: string, decisions?: string): Promise<string[]> => {
    const decided = decisions ? ['--decisions', file(`${name}-keputusan.csv`)] : [];
    if (decisions) writeFileSync(file(`${name}-keputusan.csv`), `key,decision\n${decisions}`);
    const permit = await approved(script, ['--out', file(`${name}.csv`), ...decided], 'MEMO-UJI-1');
    return ['--apply', '--approved-plan', file(`${name}.manifest.json`), ...decided, ...permit];
  };
  const auditOf = (runId: string) => prisma.auditLog.findMany({ where: { viaMeta: { path: ['runId'], equals: runId } }, orderBy: { createdAt: 'asc' } });
  const runIdIn = (text: string) => /Run ([0-9a-f-]{36}): /.exec(text)?.[1] ?? '';

  beforeAll(async () => {
    if (!hasDb) return;
    dir = mkdtempSync(path.join(tmpdir(), 'repair-undo-it-'));
    const fy = await prisma.$transaction((tx) => createFiscalYear(tx, { year: Y }));
    operator = await prisma.$transaction((tx) => createCapUser(tx, [], { perms: { audit: 'view' } }));
    owner = await prisma.$transaction((tx) => createCapUser(tx, [], { superAdmin: true }));
    book = { fyId: fy.id, userId: operator.userId };
  });

  afterAll(async () => {
    if (!hasDb) return;
    await purgeAuditRows(prisma, { userId: operator.userId });
    await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: book.fyId } });
    await prisma.journalEntry.deleteMany({ where: { fiscalYearId: book.fyId } });
    await prisma.repairApproval.deleteMany({ where: { requestedBy: operator.userId } });
    await prisma.user.deleteMany({ where: { id: { in: [operator.userId, owner.userId] } } });
    await prisma.role.deleteMany({ where: { key: { in: [operator.role, owner.role] } } });
    await prisma.fiscalYear.delete({ where: { id: book.fyId } });
    await prisma.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  it('apply records the run and its changes; undo restores them once, and the approval stays used', async () => {
    const { prefix, ids } = await prisma.$transaction((tx) => journals(tx, book, `${Y}-04-10`, ['biasa', 'biasa']));
    const toy = toyScript(prefix);
    const auditBefore = await prisma.auditLog.count();
    const args = await approve(toy, 'a');
    expect(await prisma.auditLog.count()).toBe(auditBefore);
    expect(await cli(toy, args, { registry: [] })).toMatchObject({ code: 2, text: expect.stringContaining('is not in services/repair/registry.ts') });

    const run = await cli(toy, [...args, '--out', file('a-hasil.csv')]);
    expect(run.code, run.text).toBe(0);
    const runId = runIdIn(run.text);
    const rows = await auditOf(runId);
    expect(rows.map((r) => r.action)).toEqual(['REPAIR_RUN', 'fix-note', 'fix-note', 'REPAIR_RUN_END']);
    expect(rows[0]).toMatchObject({ userId: operator.userId, via: 'repair', entityType: 'RepairRun', entityId: runId, newValues: { classes: { repair: 2 }, rows: { apply: 2 } } });
    expect(rows[1]).toMatchObject({
      entityType: 'JournalEntry', oldValues: { note: 'biasa' }, newValues: { note: FIXED },
      viaMeta: { script: SCRIPT, runId, approvedBy: `Uji ${owner.role}`, approvalRef: 'MEMO-UJI-1', undo: { kind: 'restore-columns' }, rowKey: expect.stringMatching(/^JE-/) },
    });
    expect(rows[3]).toMatchObject({ newValues: { status: 'completed', rows: { applied: 2 } } });

    // Second run: a new dry run has nothing left.
    expect(await cli(toy, ['--out', file('b.csv'), '--request-approval', ...by()])).toMatchObject({ code: 2, text: expect.stringContaining('nothing to approve') });

    const undo = (ref: string) => whole(toy, '--undo', runId, ref);
    // The approval of the run is not one for its undo.
    expect(await cli(toy, ['--undo', runId, '--approval', args[args.indexOf('--approval') + 1], ...by()])).toMatchObject({ code: 2, text: expect.stringContaining('REPAIR_APPROVAL_USED') });
    expect(await undo('MEMO-UJI-1')).toMatchObject({ code: 2, text: expect.stringContaining('needs an approval of its own') });
    expect(await notesOf(prisma, prefix)).toEqual([FIXED, FIXED]);
    await prisma.repairApproval.updateMany({ where: { requestedBy: operator.userId, action: 'undo', status: 'Approved' }, data: { status: 'Revoked' } });
    const undone = await undo('MEMO-UJI-2');
    expect(undone.code, undone.text).toBe(0);
    expect(await notesOf(prisma, prefix)).toEqual(['biasa', 'biasa']);
    const all = await auditOf(runId);
    expect(all.map((r) => r.action)).toEqual([...rows.map((r) => r.action), 'fix-note-undo', 'fix-note-undo', 'REPAIR_UNDO']);
    // Last change first.
    expect(all.slice(4, 6).map((r) => r.entityId)).toEqual([rows[2].entityId, rows[1].entityId]);
    expect([...ids].sort()).toEqual([rows[1].entityId, rows[2].entityId].sort());
    expect(all[6]).toMatchObject({ entityId: runId, newValues: { items: 2, left: [] }, viaMeta: { approvalRef: 'MEMO-UJI-2' } });
    expect(await undo('MEMO-UJI-3')).toMatchObject({ code: 2, text: expect.stringContaining('was already undone') });
    expect(await cli(toy, [...args, '--out', file('a-lagi.csv')])).toMatchObject({ code: 2, text: expect.stringContaining('REPAIR_APPROVAL_USED') });
    expect(await notesOf(prisma, prefix)).toEqual(['biasa', 'biasa']);
  });

  it('an interrupted run resumes under its id; its decisions count once it has ended and vanish with the undo', async () => {
    const { prefix, ids } = await prisma.$transaction((tx) => journals(tx, book, `${Y}-04-11`, ['biasa', 'biasa', 'pilihan', 'pilihan']));
    const [accepted, skipped] = [`JE-${ids[2]}`, `JE-${ids[3]}`];
    // The process dies at the third row: no failure is recorded, because nothing runs after it.
    let written = 0;
    const dying = toyScript(prefix, { before: () => { written += 1; if (written === 3) throw new Error('proses mati'); } });
    const killed: RepairRunAudit = { startRun, endRun: async () => undefined };
    const args = [...(await approve(dying, 'c', `${accepted},accept\n${skipped},skip\n`)), '--batch-size', '1'];
    const first = await cli(dying, [...args, '--out', file('c1.csv')], { audit: killed });
    expect(first, first.text).toMatchObject({ code: 2, text: expect.stringContaining('proses mati') });
    const runId = runIdIn(first.text);
    expect(await loadRun(prisma, runId)).toMatchObject({ endedAt: null, undone: false });
    expect(await prisma.auditLog.count({ where: { entityType: 'RepairDecision', entityId: skipped } })).toBe(1);
    await expect(loadRepairDecisions(prisma, SCRIPT)).rejects.toThrow(`has a run without an end; resume, undo or close it first: ${runId}`);
    expect((await loadRepairDecisions(prisma, SCRIPT, { unfinished: 'ignore' })).size).toBe(0);
    const reminder = await cli(dying, ['--out', file('c-lagi.csv')]);
    expect(reminder.text).toContain(`without an end; finish with --resume, --undo or --close: ${runId}`);

    const toy = toyScript(prefix);
    const resumed = await cli(toy, [...args, '--resume', runId, '--out', file('c2.csv')]);
    expect(resumed.code, resumed.text).toBe(1);
    expect(resumed.text).not.toContain('without an end');
    expect(await notesOf(prisma, prefix)).toEqual([FIXED, FIXED, 'pilihan', 'pilihan']);
    const trail = await auditOf(runId);
    // The whole run, not the one row the resume had left: two corrected, one accepted, the skipped one not.
    expect(trail.find((r) => r.action === 'REPAIR_RUN_END')).toMatchObject({ newValues: { status: 'completed', rows: { applied: 3 } } });
    const actions = trail.map((r) => r.action);
    expect(actions.filter((a) => a === 'REPAIR_RUN' || a === 'REPAIR_RUN_END')).toEqual(['REPAIR_RUN', 'REPAIR_RUN_END']);
    expect(actions.filter((a) => a === 'fix-note')).toHaveLength(2);
    const decisions = await loadRepairDecisions(prisma, SCRIPT);
    expect([...decisions.values()].map((x) => [x.key, x.decision, x.runId]).sort()).toEqual([[accepted, 'accept', runId], [skipped, 'skip', runId]].sort());
    expect(decisions.get(accepted)?.detail).toMatchObject({ document: `${prefix}-2`, cls: 'repair' });

    const undone = await whole(toy, '--undo', runId, 'MEMO-UJI-2');
    expect(undone.code, undone.text).toBe(0);
    expect(await notesOf(prisma, prefix)).toEqual(['biasa', 'biasa', 'pilihan', 'pilihan']);
    expect((await loadRepairDecisions(prisma, SCRIPT)).size).toBe(0);
  });

  it('a list of only skips, by default or by hand, is approved and recorded like any other; a later script sees it decided, and the same list again is refused', async () => {
    const { prefix, ids } = await prisma.$transaction((tx) => journals(tx, book, `${Y}-04-14`, ['lewati', 'pilihan']));
    const toy = toyScript(prefix);
    const [byDefault, byHand] = ids.map((id) => `JE-${id}`);
    const decided = `${byDefault},\n${byHand},skip\n`;
    const args = await approve(toy, 'f', decided);
    const request = await prisma.repairApproval.findUniqueOrThrow({ where: { id: args[args.indexOf('--approval') + 1] } });
    expect(request).toMatchObject({ rowCount: 0, summary: '0 baris akan ditulis, 2 dilewati', memoNumber: 'MEMO-UJI-1', approvedBy: owner.userId });
    const shown = (request.manifest as { rows: { key: string; decision: string }[] }).rows.map((r) => `${r.key} ${r.decision}`).sort();
    expect(shown).toEqual([`${byDefault} skip`, `${byHand} skip`].sort());

    const run = await cli(toy, [...args, '--out', file('f-hasil.csv')]);
    expect(run.code, run.text).toBe(1);
    expect(run.text).toContain('Exit code 1: done, with rows skipped or left for review (see the CSV); not an error.');
    const runId = runIdIn(run.text);
    expect((await auditOf(runId)).map((r) => r.action).sort()).toEqual(['REPAIR_DECISION', 'REPAIR_DECISION', 'REPAIR_RUN', 'REPAIR_RUN_END']);
    expect(await notesOf(prisma, prefix)).toEqual(['lewati', 'pilihan']);
    const decisions = await loadRepairDecisions(prisma, SCRIPT);
    expect([byDefault, byHand].map((k) => [decisions.get(k)?.decision, decisions.get(k)?.runId])).toEqual([['skip', runId], ['skip', runId]]);
    const rows = await readPlanTx((tx) => toy.plan(tx, { now: NOW, options: {} }));
    expect(rows.map((r) => r.key).sort()).toEqual([byDefault, byHand].sort());
    expect(undecided({ rows, decisions })).toEqual([]);

    writeFileSync(file('g-keputusan.csv'), `key,decision\n${decided}`);
    const again = await cli(toy, ['--out', file('g.csv'), '--decisions', file('g-keputusan.csv'), '--request-approval', ...by()]);
    expect(again).toMatchObject({ code: 2, text: expect.stringContaining('every skip is recorded already') });
  });

  it('a run that never ended can be undone: it is closed as interrupted and cannot be resumed', async () => {
    const { prefix } = await prisma.$transaction((tx) => journals(tx, book, `${Y}-04-12`, ['biasa', 'biasa']));
    let written = 0;
    const dying = toyScript(prefix, { before: () => { written += 1; if (written === 2) throw new Error('proses mati'); } });
    const args = [...(await approve(dying, 'd')), '--batch-size', '1'];
    const runId = runIdIn((await cli(dying, [...args, '--out', file('d1.csv')], { audit: { startRun, endRun: async () => undefined } })).text);
    expect((await notesOf(prisma, prefix)).filter((n) => n === FIXED)).toHaveLength(1);
    const undone = await whole(toyScript(prefix), '--undo', runId, 'MEMO-UJI-2');
    expect(undone.code, undone.text).toBe(0);
    expect(await notesOf(prisma, prefix)).toEqual(['biasa', 'biasa']);
    expect((await auditOf(runId)).find((r) => r.action === 'REPAIR_RUN_END')).toMatchObject({ newValues: { status: 'interrupted', rows: { applied: 1 } } });
    expect(await cli(toyScript(prefix), [...args, '--resume', runId, '--out', file('d2.csv')])).toMatchObject({ code: 2, text: expect.stringContaining('cannot be resumed') });
  });

  it('an irreversible run that never ended can still be closed later, and its decisions then count', async () => {
    const { prefix, ids } = await prisma.$transaction((tx) => journals(tx, book, `${Y}-04-13`, ['final', 'final']));
    const toy = toyScript(prefix);
    const args = [...(await approve(toy, 'e', `JE-${ids[0]},apply\nJE-${ids[1]},skip\n`)), '--allow-active-sessions'];
    const runId = runIdIn((await cli(toy, [...args, '--out', file('e1.csv')], { audit: { startRun, endRun: async () => undefined } })).text);
    expect(await notesOf(prisma, prefix)).toEqual([FIXED, 'final']);

    const late = { now: new Date(NOW.getTime() + 8 * 24 * 3_600_000) };
    const close = () => whole(toy, '--close', runId, 'MEMO-UJI-2', late.now);
    expect(await whole(toy, '--undo', runId, 'MEMO-UJI-2', late.now)).toMatchObject({ code: 2, text: expect.stringContaining('end it with --close') });
    const other = { ...toy, name: 'e11-skrip-lain' };
    const registry = [...REGISTRY, { ...REGISTRY[0], script: other.name }];
    for (const [script, id] of [[toy, 'tidak-ada'], [other, runId]] as const) {
      expect(await cli(script, ['--close', id, '--request-approval', ...by()], { registry })).toMatchObject({ code: 2, text: expect.stringContaining(`there is no run ${id}`) });
    }
    expect(await loadRun(prisma, runId)).toMatchObject({ endedAt: null });

    const closed = await close();
    expect(closed, closed.text).toMatchObject({ code: 0, text: expect.stringContaining('closed as interrupted: 1 row(s)') });
    expect((await auditOf(runId)).at(-1)).toMatchObject({
      action: 'REPAIR_RUN_END', userId: operator.userId, newValues: { status: 'interrupted', rows: { applied: 1 } }, viaMeta: { approvalRef: 'MEMO-UJI-2' },
    });
    expect(await notesOf(prisma, prefix)).toEqual([FIXED, 'final']);
    const decisions = await loadRepairDecisions(prisma, SCRIPT);
    expect(ids.map((id) => decisions.get(`JE-${id}`)?.decision)).toEqual(['apply', 'skip']);
    expect(await close()).toMatchObject({ code: 2, text: expect.stringContaining('has already ended') });
  });
});

d('undo refusals and helpers', () => {
  const day = `${ROLLED_BACK}-04-10`;

  it('the helpers cover dry run, idempotence, undo and closed years of a well-behaved script', async () => {
    await inRollback(async (tx, book) => {
      const closed = await createFiscalYear(tx, { year: ROLLED_BACK + 1 });
      const { prefix, ids } = await journals(tx, book, day, ['biasa', 'pilihan']);
      // An open-year journal with ONE ledger row stamped with the closed year.
      const mixed = await journals(tx, book, day, ['biasa'], [book.fyId, closed.id]);
      await closeFixtureYear(tx, closed.id);
      const toy = toyScript(prefix);
      const input = { now: NOW, decisions: { [`JE-${ids[1]}`]: 'apply' } };
      const dry = await assertDryRunWritesNothing(toy, input, tx);
      expect(dry.matches.map((m) => m.status)).toEqual(['apply', 'apply']);
      await assertUndoRestores(toy, input, tx, () => notesOf(tx, prefix));
      await runRepairInTx(toy, { mode: 'apply', now: NOW, approved: await runRepairInTx(toy, { mode: 'dry-run', ...input }, tx) }, tx);
      expect(await notesOf(tx, prefix)).toEqual([FIXED, FIXED]);
      await assertRepairIdempotent(toy, input, tx);

      const other = toyScript(mixed.prefix);
      const plan = await assertClosedYearUntouched(tx, [closed.id], async () => {
        const approved = await runRepairInTx(other, { mode: 'dry-run', now: NOW }, tx);
        await runRepairInTx(other, { mode: 'apply', now: NOW, approved }, tx);
        return approved.plan;
      });
      expect(plan.rows).toEqual([expect.objectContaining({ cls: 'closed-year', yearClosed: true })]);
      expect(await notesOf(tx, mixed.prefix)).toEqual(['biasa']);
    });
  });

  it('the helpers fail for a script that writes in its dry run, repairs twice, or touches a closed year', async () => {
    await inRollback(async (tx, book) => {
      const { prefix, ids } = await journals(tx, book, day, ['biasa']);
      const toy = toyScript(prefix);
      const write = (t: Tx) => t.journalEntry.update({ where: { id: ids[0] }, data: { narration: 'biasa' } });
      const writing = { ...toy, plan: async (t: Tx) => { await write(t); return []; } };
      await expect(assertDryRunWritesNothing(writing, { now: NOW }, tx)).rejects.toThrow(/read-only/);
      // The command line shows what a decision does; the helper must run that part too.
      const locking = { ...toy, preview: async (t: Tx) => { await t.$queryRaw`SELECT id FROM journal_entries WHERE id = ${ids[0]} FOR SHARE`; return []; } };
      await expect(assertDryRunWritesNothing(locking, { now: NOW }, tx)).rejects.toThrow(/read-only/);
      const silent = { ...toy, plan: async (t: Tx) => (await toy.plan(t, { now: NOW, options: {} })).map((row) => ({
        ...row, choices: ['apply', 'accept'],
        impact: [{ scope: 'party' as const, role: 'AR', key: 'p', label: 'Uji', before: new Prisma.Decimal(1), after: new Prisma.Decimal(0) }],
      })) };
      await expect(assertDryRunWritesNothing(silent, { now: NOW, decisions: { [`JE-${ids[0]}`]: 'accept' } }, tx)).rejects.toThrow('does not say what "accept" does');
      const restless = { ...toy, step: { ...toy.step, apply: async (t: Tx) => { await write(t); } } };
      await expect(assertRepairIdempotent(restless, { now: NOW }, tx)).rejects.toThrow('second apply');
      await closeFixtureYear(tx, book.fyId);
      await expect(assertClosedYearUntouched(tx, [book.fyId], () => write(tx))).rejects.toThrow('rows of the closed years');
    });
  });

  it('refuses the whole undo for a row changed since the repair, and for a closed year', async () => {
    await inRollback(async (tx, book) => {
      const { prefix, ids } = await journals(tx, book, day, ['biasa', 'biasa']);
      const toy = toyScript(prefix);
      const approved = await runRepairInTx(toy, { mode: 'dry-run', now: NOW }, tx);
      const { runId } = await runRepairInTx(toy, { mode: 'apply', now: NOW, approved }, tx);
      const undo = () => runRepairInTx(toy, { mode: 'undo', now: NOW, runId }, tx);
      await tx.journalEntry.update({ where: { id: ids[0] }, data: { narration: 'diubah pengguna' } });
      await expect(undo()).rejects.toThrow(`changed-since-repair: JE-${ids[0]}`);
      expect(await notesOf(tx, prefix)).toEqual(['diubah pengguna', FIXED]);
      await tx.journalEntry.update({ where: { id: ids[0] }, data: { narration: FIXED } });

      await closeFixtureYear(tx, book.fyId);
      await expect(undo()).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      await tx.fiscalYear.update({ where: { id: book.fyId }, data: { isClosed: false } });
      await expect(runRepairInTx(toyScript(prefix, { undo: null }), { mode: 'undo', now: NOW, runId }, tx)).rejects.toThrow('has no undo for "restore-columns"');
      await expect(runRepairInTx({ ...toy, name: 'e11-skrip-lain' }, { mode: 'undo', now: NOW, runId }, tx)).rejects.toThrow(`is of ${SCRIPT}`);
      await expect(runRepairInTx(toy, { mode: 'undo', now: NOW, runId: 'tidak-ada' }, tx)).rejects.toThrow('there is no run');
      expect(await notesOf(tx, prefix)).toEqual([FIXED, FIXED]);
      expect(await tx.auditLog.count({ where: { entityId: runId, action: 'REPAIR_UNDO' } })).toBe(0);
      await undo();
      expect(await notesOf(tx, prefix)).toEqual(['biasa', 'biasa']);
    });
  });

  it('leaves irreversible rows repaired with their decision; a run of nothing else is refused', async () => {
    await inRollback(async (tx, book) => {
      const { prefix, ids } = await journals(tx, book, day, ['final', 'pilihan']);
      const toy = toyScript(prefix);
      const [final, choice] = ids.map((id) => `JE-${id}`);
      const run = async (decisions: Record<string, string>) => {
        const approved = await runRepairInTx(toy, { mode: 'dry-run', now: NOW, decisions }, tx);
        return (await runRepairInTx(toy, { mode: 'apply', now: NOW, approved }, tx)).runId;
      };
      // Left blank, the irreversible row is not written and nobody decided it.
      await run({});
      expect(await notesOf(tx, prefix)).toEqual(['final', 'pilihan']);
      expect([...(await loadRepairDecisions(tx, SCRIPT))].map(([key, x]) => [key, x.decision])).toEqual([[choice, 'accept']]);

      const mixed = await run({ [final]: 'apply', [choice]: 'apply' });
      const result = await runRepairInTx(toy, { mode: 'undo', now: NOW, runId: mixed }, tx);
      expect([result.undone.map((i) => i.rowKey), result.left]).toEqual([[choice], [final]]);
      expect(await notesOf(tx, prefix)).toEqual([FIXED, 'pilihan']);
      // The undone decision gives way to the one of the run before it; the void keeps its own.
      const inForce = await loadRepairDecisions(tx, SCRIPT);
      expect([inForce.get(final)?.decision, inForce.get(choice)?.decision]).toEqual(['apply', 'accept']);

      const only = await journals(tx, book, day, ['final']);
      const last = toyScript(only.prefix);
      const approved = await runRepairInTx(last, { mode: 'dry-run', now: NOW, decisions: { [`JE-${only.ids[0]}`]: 'apply' } }, tx);
      const { runId } = await runRepairInTx(last, { mode: 'apply', now: NOW, approved }, tx);
      await expect(runRepairInTx(last, { mode: 'undo', now: NOW, runId }, tx)).rejects.toThrow('is irreversible');
    });
  });

  it('is refused when a change of the whole batch holds the share of an irreversible row', async () => {
    await inRollback(async (tx, book) => {
      const { prefix, ids } = await journals(tx, book, day, ['final', 'biasa']);
      const toy = toyScript(prefix);
      const batchWide: RepairScript = { ...toy, step: { ...toy.step, finish: (t, _applied, ctx) => recordRepairItem(t, ctx, {
        action: 'saldo', entityType: 'Uji', entityId: 'saldo', before: { n: 1000 }, after: { n: 850 }, undo: { kind: 'restore-columns' },
      }) } };
      const approved = await runRepairInTx(batchWide, { mode: 'dry-run', now: NOW, decisions: { [`JE-${ids[0]}`]: 'apply' } }, tx);
      const { runId } = await runRepairInTx(batchWide, { mode: 'apply', now: NOW, approved }, tx);
      await expect(runRepairInTx(batchWide, { mode: 'undo', now: NOW, runId }, tx))
        .rejects.toThrow(`Uji saldo was changed for the whole batch, and JE-${ids[0]} cannot be taken back`);
      expect(await notesOf(tx, prefix)).toEqual([FIXED, FIXED]);
    });
  });

  it('is refused while a later run of a script that builds on it is in force; an earlier one does not matter', async () => {
    await inRollback(async (tx, book) => {
      const BLOCKER = 'e11-uji-penyelaras';
      const [mine, theirs] = [await journals(tx, book, day, ['biasa']), await journals(tx, book, day, ['biasa'])];
      const [toy, blocker] = [toyScript(mine.prefix), { ...toyScript(theirs.prefix), name: BLOCKER }];
      const run = async (script: RepairScript) => {
        const approved = await runRepairInTx(script, { mode: 'dry-run', now: NOW }, tx);
        return (await runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx)).runId;
      };
      const undo = (script: RepairScript, runId: string) => runRepairInTx(script, { mode: 'undo', now: NOW, runId, blockedBy: script === toy ? [BLOCKER] : [] }, tx);
      await undo(blocker, await run(blocker));
      const later = [await run(toy), await run(blocker)];
      const active = await acquireRunLock(BLOCKER);
      await expect(undo(toy, later[0])).rejects.toThrow(`a run of ${BLOCKER} is active`);
      await active?.release();
      await expect(undo(toy, later[0])).rejects.toThrow(`undo the later run of ${BLOCKER} first: ${later[1]}`);
      await undo(blocker, later[1]);
      await undo(toy, later[0]);
      expect(await notesOf(tx, mine.prefix)).toEqual(['biasa']);

      await run(blocker);
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      await undo(toy, await run(toy));
    });
  });

  it('refuses decisions other than those of the dry run; a failed run keeps the decisions it committed', async () => {
    await inRollback(async (tx, book) => {
      const { prefix, ids } = await journals(tx, book, day, ['pilihan', 'pilihan']);
      const keys = ids.map((id) => `JE-${id}`).sort();
      const failing = toyScript(prefix, { before: (key) => { if (key === keys[1]) throw new Error('gagal buatan'); } });
      const approved = await runRepairInTx(failing, { mode: 'dry-run', now: NOW, decisions: { [keys[0]]: 'accept', [keys[1]]: 'accept' } }, tx);
      const changed = { mode: 'apply' as const, now: NOW, approved, decisions: { [keys[0]]: 'apply' } };
      await expect(runRepairInTx(failing, changed, tx)).rejects.toThrow('the decisions differ');
      await expect(runRepairInTx(failing, { mode: 'apply', now: NOW, approved, batchSize: 1 }, tx)).rejects.toThrow('gagal buatan');
      expect([...(await loadRepairDecisions(tx, SCRIPT)).keys()]).toEqual([keys[0]]);
    });
  });

  it('records a value as it is read back, and the last decision of a row counts', async () => {
    await inRollback(async (tx, book) => {
      const ctx = {
        script: SCRIPT, version: 1, runId: `${TAG}-tangan`, planHash: 'p', approvalHash: 'a', approvedBy: 'Akuntan Uji', approvalRef: 'M', operatorId: book.userId,
        applicationName: '', allowActiveSessions: true, batchSize: 1, now: NOW, lock: { assertHeld: async () => undefined, release: async () => undefined },
        transaction: <T>(fn: (t: Tx) => Promise<T>) => fn(tx),
      };
      await startRun(ctx, { script: SCRIPT, version: 1, planHash: 'p', rows: [] }, []);
      const { amount } = (await tx.$queryRaw<{ amount: Prisma.Decimal }[]>`SELECT 12.50::numeric AS amount`)[0];
      for (const n of [1, 2, 3]) {
        await recordRepairItem(tx, ctx, { action: 'uji', entityType: 'Uji', entityId: String(n), before: null, after: { amount, day: NOW, n: BigInt(n) }, undo: null });
        await recordRepairDecision(tx, ctx, { key: 'DO-1', decision: `counter:${n}`, amount, detail: { account: '1.4.1' } });
      }
      await endRun(ctx, 'completed', []);
      const run = await loadRun(tx, ctx.runId);
      const items = run ? await loadRunItems(tx, run) : [];
      expect(items.map((i) => i.entityId)).toEqual(['1', '2', '3']);
      expect(items[0]).toMatchObject({ before: null, after: { amount: '12.5', day: NOW.toISOString(), n: '1' }, undo: null, rowKey: null });
      const decision = (await loadRepairDecisions(tx, SCRIPT)).get('DO-1');
      expect([decision?.decision, decision?.amount?.toFixed(2), decision?.detail]).toEqual(['counter:3', '12.50', { account: '1.4.1' }]);
    });
  });
});

d('old data of repairFixture', () => {
  it('each writer leaves what its detection check reports', async () => {
    await inRollback(async (tx, { userId, fy }) => {
      const w = await createSalesFlowWorld(tx, ROLLED_BACK + 1);
      const book = { fyId: w.fyId, userId };
      const day = `${ROLLED_BACK + 1}-03-10`;
      const role = async (r: string) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role: r } })).accountId;
      const [cash, ar, ap, sales, um] = [await role('CASH'), await role('AR'), await role('AP'), await role('SALES'), await role('CUSTOMER_DEPOSIT')];
      const lines = [{ accountId: cash, debit: 100 }, { accountId: sales, credit: 100 }];

      const cancelled = await legacyJournal(tx, book, { day, lines, status: 'Cancelled' });
      const draft = await legacyJournal(tx, book, { day, lines, status: 'Draft' });
      const bare = await legacyJournal(tx, book, { day, lines, ledgerLines: [] });
      const short = await legacyJournal(tx, book, { day, lines, ledgerLines: [{ accountId: cash, debit: 90 }, { accountId: sales, credit: 90 }] });
      const reversed = await reversedJournal(tx, book, { day, lines });
      const misdated = await legacyJournal(tx, book, { day, lines, ledgerFyIds: [undefined, fy.id] });
      const gone = `${TAG}-hilang`;
      await legacyLedger(tx, book, { day, lines, referenceType: 'JournalEntry', referenceId: gone });
      const journalIds = [cancelled.id, draft.id, bare.id, short.id, reversed.id, reversed.reversalId, gone];
      const causes = new Map((await findAleJournalMismatches(tx, { journalIds })).rows.map((r) => [r.journalId, r.cause]));
      expect(journalIds.map((id) => causes.get(id))).toEqual([
        'cancelled-active-ale', 'draft-with-ale', 'no-ledger', 'amount-differs', 'cancelled-active-ale', undefined, 'ledger-without-journal',
      ]);
      expect(await findAleFiscalYearMismatches(tx, { journalIds: [misdated.id] })).toMatchObject({ total: 1, rows: [{ storedYear: fy.name, aleCount: 1 }] });
      await legacyLedger(tx, book, { day, lines, referenceType: 'SalesInvoice', referenceId: `${TAG}-dokumen` });
      expect((await findNonJournalAle(tx, { referenceIds: [`${TAG}-dokumen`] })).total).toBe(1);

      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 100, avg: 5000, date: day, fiscalYearId: w.fyId, userId });
      const inventoryGap = async () => (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).total.difference.toNumber();
      const gap = await inventoryGap();
      const note = await partlyBilledNote(tx, book, {
        partyId: w.customer.id, day, itemId: w.item.id, warehouseId: w.warehouseA.id, billedQty: 10, unbilledQty: 4, unitCost: 5000, rate: 8000,
        accounts: { receivable: ar, revenue: sales, cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id },
      });
      expect(await inventoryGap() - gap).toBe(20_000);
      await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });

      const over = await overpaidPayment(tx, book, {
        type: 'Receive', partyId: w.customer.id, accountId: cash, controlAccountId: ar, day, amount: 100_000, allocated: { invoiceId: note.invoiceId, amount: 80_000 },
      });
      const overPay = await overpaidPayment(tx, book, { type: 'Pay', partyId: w.supplier.id, accountId: cash, controlAccountId: ap, day, amount: 5_000 });
      await excessReturnCredit(tx, book, {
        partyId: w.customer.id, invoiceId: note.invoiceId, day, amount: 90_000, cashAccountId: cash, revenueAccountId: sales, creditAccountId: um,
      });
      const negative: string[] = [];
      for (const table of ['sales_invoices', 'quotations', 'sales_orders', 'proforma_invoices'] as const) {
        negative.push(await negativeDocument(tx, book, table, { partyId: w.customer.id, day, total: -100 }));
        await expect(negativeDocumentToday(tx, table, negative[negative.length - 1])).rejects.toThrow(`${table}_grand_total_nonneg_check`);
      }
      const audit = await runSalesPaymentAudit(tx, { only: ['delivery-billing', 'return-credit', 'sales-totals', 'overpayment'] });
      const found = audit.flatMap((s) => s.rows).map((r) => `${r.cause} ${r.key} ${r.amount ?? ''}`.trim());
      expect(found).toEqual(expect.arrayContaining([
        `invoiced-line-unbilled ${note.unbilledLineId}`, `credit-above-received ${note.invoiceId} 10000.00`,
        `unallocated-remainder ${over.paymentId} 20000.00`, `unallocated-remainder ${overPay.paymentId} 5000.00`,
        ...negative.map((id) => `negative-total ${id} -100.00`),
      ]));

      const revision = await activeRevisionOfCancelledInvoice(tx, book, {
        partyId: w.supplier.id, day, total: 10_000, delta: 5_000, inventoryAccountId: w.accounts.inventory.id, payableAccountId: ap,
      });
      const revisions = await tx.$queryRaw<{ key: string; cause: string }[]>(legacyRevisionsSql());
      expect(revisions.find((r) => r.key === revision.journalId)?.cause).toBe('cancelled-invoice-active-revision');

      const queue = { partyId: w.customer.id, day, itemId: w.item.id, revenueAccountId: sales, qty: 10, costAtSale: 4000 };
      await legacyCogsQueue(tx, book, { ...queue, settled: { journalId: cancelled.id, costAtSettle: 5000 }, invoiceStatus: 'Cancelled' });
      expect(await hasOpenLegacyCogsQueue(tx, w.item.id)).toBe(false);
      await legacyCogsQueue(tx, book, { ...queue, baselineDay: `${ROLLED_BACK + 1}-04-01` });
      expect(await hasOpenLegacyCogsQueue(tx, w.item.id)).toBe(true);

      // A repair that makes a party difference grow is caught, one that shrinks it passes.
      const scope = { partyIds: [w.customer.id, w.supplier.id], registers: { names: ['guarantees'] as const, day } };
      const post = (debit: number, credit: number) => () =>
        legacyJournal(tx, book, { day, lines: [{ accountId: ar, partyId: w.customer.id, debit, credit }, { accountId: sales, debit: credit, credit: debit }] });
      await expect(assertImpactNotWorse(tx, scope, post(0, 1_000))).rejects.toThrow('differences that grew');
      await assertImpactNotWorse(tx, scope, post(1_000, 0));

      // Moving the difference to the balance without a party makes that one grow.
      const move = () => legacyJournal(tx, book, { day, lines: [{ accountId: ar, partyId: w.customer.id, debit: 1_000 }, { accountId: ar, credit: 1_000 }] });
      await legacyJournal(tx, book, { day, lines: [{ accountId: ar, credit: 5_000_000 }, { accountId: sales, debit: 5_000_000 }] });
      await expect(assertImpactNotWorse(tx, scope, move)).rejects.toThrow('AR without a party');

      // Two parties of one name are two differences.
      const { name } = await tx.party.findUniqueOrThrow({ where: { id: w.customer.id } });
      const twin = await tx.party.create({ data: { name, partyType: 'Customer', isActive: true } });
      const charge = (partyId: string, amount: number) => legacyJournal(tx, book, { day, lines: [{ accountId: ar, partyId, debit: amount }, { accountId: sales, credit: amount }] });
      await charge(w.customer.id, 5_000_000);
      const twins = { partyIds: [w.customer.id, twin.id] };
      await expect(assertImpactNotWorse(tx, twins, () => charge(twin.id, 1_000))).rejects.toThrow(`AR ${name}: 0.00 -> 1000.00`);
    });
  });
});

/** Writes the document again as today's application would: the check refuses it. */
async function negativeDocumentToday(tx: Tx, table: string, id: string): Promise<void> {
  await tx.$executeRawUnsafe('SAVEPOINT cek_total');
  try {
    await tx.$executeRawUnsafe(`UPDATE "${table}" SET updated_at = now() WHERE id = $1`, id);
  } finally {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT cek_total');
  }
}
