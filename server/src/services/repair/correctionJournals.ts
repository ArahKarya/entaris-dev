// Correction journals the accountant approved in a corrections.csv (plan step 11, PR-11.G1): one journal per
// `key`, planned against the file and the ledger as it is, posted by postRepairJournal, taken back by voiding.
// The plan covers old postings to a wrong account or without a party, and the corrections other scripts
// propose for closed years. A journal that would widen the difference of a party or register is not posted.
import { Prisma } from '@prisma/client';
import { cancelTrail } from '../../utils/cancelClaim';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { businessDay, fiscalYearOn, holdFiscalYear } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { matchPartyCode, loadPartyCandidates, type PartyMatch } from '../journalImportParties';
import { sourceKeys } from '../ledger/journalSource';
import { loadPartyTypes } from '../ledger/partyRules';
import { lockArAccounts } from '../ledger/postJournal';
import { mappedAccount } from '../systemAccounts';
import { findingStates, type FindingState } from './correctionFindings';
import type { CorrectionGroup, CorrectionGroupLine } from './correctionGroups';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import {
  loadPartyBaseline, loadRegisterBaseline, partyImpactOf, registerImpactOf, worsens, type ImpactRow, type PartyBaseline, type RegisterBaseline,
} from './repairImpact';
import {
  checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine, type RepairOrigin,
} from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { periodStatusNoLock, rowFingerprint, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

export const CORRECTION_JOURNALS_SCRIPT = 'e11-correction-journals';
/** Segment of the sourceKey. Not the kind of the group: a key is one journal, whatever kind it was given. */
const KEY_KIND = 'correction';
const POST = 'post-correction';

/** 'party': journals on a subledger account or with a `from` line (runbook R6a); 'rest': the others (R7, R8). */
export const CORRECTION_PHASES = ['party', 'rest'] as const;
export type CorrectionPhase = (typeof CORRECTION_PHASES)[number];

export type CorrectionCause =
  | 'doc' | 'party-adjust' // written, by kind
  | 'already-posted' | 'posted-differently' | 'other-phase' | 'skipped-in-file' | 'held-by-script' | 'unresolved' | 'date-closed' | 'date-ahead'
  | 'origin-missing' | 'finding-gone' | 'register-worse' | 'refused' | 'impact-worse';

/** What the reader of the CSV can do about a journal that is not posted. */
const WAY_OUT: Partial<Record<CorrectionCause, string>> = {
  'already-posted': 'corrected by the journal in document',
  'posted-differently': 'the key has a journal with other lines: undo its run first, or give this correction a key of its own',
  'other-phase': 'belongs to the other --phase',
  'skipped-in-file': 'decision skip in the corrections CSV',
  'held-by-script': 'status review: see finding for the way out; set the status to proposed only when that is settled',
  'date-closed': 'no journal can be dated there: leave the date blank for the day of the apply',
  'date-ahead': 'the date is after today',
  'origin-missing': 'name the fiscal year the error comes from in origin_fy: income and expense of a closed year go to Retained Earnings',
  'finding-gone': 'its source no longer reports the finding: a journal would correct it a second time',
  'register-worse': 'a register account whose difference would not shrink: corrected by the script of that register',
  'impact-worse': 'the difference of a party or register would grow, see impact; an imported journal without a party needs kind party-adjust',
};

interface Posting {
  lines: readonly RepairJournalLine[];
  origin?: RepairOrigin;
  plCounterApproved: boolean;
  allowRegister: boolean;
}

/** A plan row with the journal it stands for, so the apply posts what was planned and does not read the file again. */
interface CorrectionPlanRow extends RepairPlanRow {
  group: CorrectionGroup;
  posting: Posting | null;
  /** Clock of the plan, the same as the run's. */
  now: Date;
}

function plannedOf(row: RepairPlanRow): CorrectionPlanRow {
  if (!('group' in row)) throw new Error(`Not a row of ${CORRECTION_JOURNALS_SCRIPT}: ${row.key}`);
  return row as CorrectionPlanRow;
}

interface AccountFacts { id: string; accountNumber: string; name: string; rootType: string }
type PostedJournal = Prisma.JournalEntryGetPayload<{ include: { items: true } }>;

/** All that the file names, read once. */
interface FileFacts {
  accounts: ReadonlyMap<string, AccountFacts>;
  parties: ReadonlyMap<string, PartyMatch>;
  years: ReadonlyMap<string, { id: string; name: string; isClosed: boolean }>;
  posted: ReadonlyMap<string, PostedJournal>;
  findings: ReadonlyMap<string, FindingState>;
  retainedId: string | null;
}

const sourceKeyOf = (group: Pick<CorrectionGroup, 'key'>): string => sourceKeys.repair(CORRECTION_JOURNALS_SCRIPT, KEY_KIND, group.key);
/** The day the journal of a group is dated: its own, or the business day of `now`. */
const postingDate = ({ date }: Pick<CorrectionGroup, 'date'>, now: Date): Date => repairDate({ date: date ? new Date(date) : undefined, now });
const unique = (values: readonly (string | null)[]): string[] => [...new Set(values.filter((v): v is string => !!v))];
/** A spreadsheet reads 1.10 as a number and saves 1.1. */
const withZero = (number: string): string | null => (/^\d+\.\d+$/.test(number) ? `${number}0` : null);

async function loadFileFacts(tx: Tx, groups: readonly CorrectionGroup[]): Promise<FileFacts> {
  const lines = groups.flatMap((g) => g.lines);
  const numbers = lines.flatMap((l) => [l.accountNumber, l.counter]);
  const accounts = await tx.account.findMany({
    where: { accountNumber: { in: unique([...numbers, ...numbers.map((n) => n && withZero(n))]) } }, select: { id: true, accountNumber: true, name: true, rootType: true },
  });
  const codes = unique(lines.map((l) => l.partyCode));
  const candidates = await loadPartyCandidates(tx, codes);
  const years = await tx.fiscalYear.findMany({ where: { name: { in: unique(groups.map((g) => g.originFiscalYear)) } }, select: { id: true, name: true, isClosed: true } });
  const posted = await tx.journalEntry.findMany({ where: { sourceKey: { in: groups.map(sourceKeyOf) }, status: 'Submitted' }, include: { items: true } });
  return {
    accounts: new Map(accounts.map((a) => [a.accountNumber, a])),
    parties: new Map(codes.map((code) => [code, matchPartyCode(code, candidates)])),
    years: new Map(years.map((y) => [y.name, y])),
    posted: new Map(posted.flatMap((j) => (j.sourceKey ? [[j.sourceKey, j] as const] : []))),
    findings: await findingStates(tx, unique(groups.map((g) => g.finding))),
    retainedId: lines.some((l) => l.counter) ? (await mappedAccount(tx, 'RETAINED_EARNINGS')).id : null,
  };
}

const isResult = (account: AccountFacts | undefined): boolean => account?.rootType === 'REVENUE' || account?.rootType === 'EXPENSE';

/** The account a line posts to under its decision, or why it cannot be told. */
function accountOf(line: CorrectionGroupLine, { accounts, retainedId }: FileFacts): { account: AccountFacts } | { problem: string } {
  const find = (number: string) => {
    const account = accounts.get(number);
    const other = withZero(number);
    return account ? { account } : { problem: `unknown account ${number}${other && accounts.has(other) ? `, meant ${other}?` : ''}` };
  };
  const stated = find(line.accountNumber);
  if (!line.counter || 'problem' in stated) return stated;
  const chosen = find(line.counter);
  if ('problem' in chosen) return chosen;
  if (!isResult(chosen.account)) return { problem: `counter:${line.counter} is no income or expense account` };
  return stated.account.id === retainedId || stated.account.id === chosen.account.id
    ? chosen : { problem: `counter:${line.counter} belongs on the Retained Earnings line, not on ${line.accountNumber}` };
}

interface Resolved { group: CorrectionGroup; problems: string[]; posting: Posting | null; accounts: AccountFacts[]; parties: string[] }

/** The group with the ids of its accounts, parties and origin year. */
function resolve(group: CorrectionGroup, facts: FileFacts): Resolved {
  const accounts: AccountFacts[] = [];
  const parties: string[] = [];
  const problems: string[] = [];
  const lines = group.lines.map((line): RepairJournalLine => {
    const found = accountOf(line, facts);
    const match = line.partyCode ? facts.parties.get(line.partyCode) : undefined;
    if ('problem' in found) problems.push(found.problem);
    else accounts.push(found.account);
    if (match?.ok) parties.push(match.party.name);
    else if (match) problems.push(match.message);
    return {
      accountId: 'account' in found ? found.account.id : '', partyId: match?.ok ? match.party.id : null,
      debit: line.debit.toFixed(2), credit: line.credit.toFixed(2), from: line.from, memo: line.memo || undefined,
    };
  });
  const year = group.originFiscalYear ? facts.years.get(group.originFiscalYear) : undefined;
  if (group.originFiscalYear && !year) problems.push(`unknown fiscal year ${group.originFiscalYear}`);
  const chosen = new Set(group.lines.flatMap((l) => (l.counter ? [facts.accounts.get(l.counter)?.id] : [])));
  const posting: Posting = {
    lines, origin: year && { fiscalYearId: year.id, closed: group.originClosed || year.isClosed }, allowRegister: false,
    plCounterApproved: accounts.every((a) => !isResult(a) || chosen.has(a.id)),
  };
  return { group, problems, posting: problems.length > 0 ? null : posting, accounts, parties: [...new Set(parties)] };
}

const lineKey = (l: { accountId: string; partyId?: string | null; debit?: unknown; credit?: unknown }): string =>
  [l.accountId, l.partyId ?? '', String(l.debit), String(l.credit)].join(' ');

/** Whether the journal in force under the key is the one the file asks for; its day is not compared, a blank date moves on. */
function samePosting(journal: PostedJournal, { group, posting }: Resolved): boolean {
  const text = (lines: readonly Parameters<typeof lineKey>[0][]) => lines.map(lineKey).sort().join('|');
  const booked = journal.items.map((i) => ({ ...i, debit: i.debit.toFixed(2), credit: i.credit.toFixed(2) }));
  return posting !== null && text(booked) === text(posting.lines) && (journal.sourceType === 'MANUAL') === (group.kind === 'party-adjust');
}

/** Ledger minus subledger and register, and the lines posted before, as they stand when a group is judged. */
interface Standing { parties: PartyBaseline; registers: RegisterBaseline; pending: readonly RepairJournalLine[] }

interface Verdict { cls: RepairClass; cause: CorrectionCause; note?: string; posting: Posting | null }

interface JudgeOptions {
  now: Date;
  phase: CorrectionPhase | null;
  /** Whether the group will be posted: then it counts for those after it. */
  written: (row: RepairPlanRow) => boolean;
}

const isParty = ({ posting }: Resolved, { parties }: Standing): boolean =>
  posting !== null && posting.lines.some((l) => l.from || parties.roles.has(l.accountId));

/** Class of one group; the first rule that holds wins. */
async function classify(tx: Tx, r: Resolved, facts: FileFacts, at: Standing, impact: readonly ImpactRow[], period: PeriodStatus, opts: JudgeOptions): Promise<Verdict> {
  const { group, posting, accounts } = r;
  const left = (cause: CorrectionCause, note?: string, cls: RepairClass = 'review'): Verdict => ({ cls, cause, note, posting: null });
  const posted = facts.posted.get(sourceKeyOf(group));
  if (posted) return samePosting(posted, r) ? left('already-posted', undefined, 'handled-elsewhere') : left('posted-differently');
  if (opts.phase && posting && isParty(r, at) !== (opts.phase === 'party')) return left('other-phase', undefined, 'handled-elsewhere');
  if (group.skipped) return left('skipped-in-file');
  if (group.held) return left('held-by-script');
  if (!posting) return left('unresolved', r.problems.join('; '));
  if (period.cls) return left('date-closed', undefined, period.cls);
  const date = postingDate(group, opts.now);
  if (date > repairDate({ now: opts.now })) return left('date-ahead');
  if (!posting.origin && accounts.some(isResult)) return left('origin-missing');
  if (facts.findings.get(group.finding) === 'gone') return left('finding-gone');
  const registers = impact.filter((i) => i.scope === 'register');
  if (registers.some((i) => i.after.abs().gte(i.before.abs()))) return left('register-worse');
  const allowed = { ...posting, allowRegister: registers.length > 0 };
  const refusal = await checkRepairJournal(tx, { ...allowed, date, now: opts.now, pending: at.pending });
  if (refusal) return left('refused', `${refusal.code}: ${refusal.message}`);
  return worsens(impact) ? left('impact-worse') : { cls: 'repair', cause: group.kind, posting: allowed };
}

const amounts = ({ debit, credit }: { debit: Prisma.Decimal; credit: Prisma.Decimal }): string => (debit.isZero() ? `C ${credit.toFixed(2)}` : `D ${debit.toFixed(2)}`);

function detailOf(r: Resolved, facts: FileFacts, verdict: Verdict, now: Date): RepairPlanRow['detail'] {
  const { group } = r;
  const notes = [
    verdict.note, WAY_OUT[verdict.cause],
    ...group.lines.flatMap(({ accountNumber }) => {
      const other = facts.accounts.has(accountNumber) ? withZero(accountNumber) : null;
      return other && facts.accounts.has(other) ? [`${accountNumber} and ${other} both exist and a spreadsheet drops the last zero: check the name`] : [];
    }),
  ];
  return {
    document: facts.posted.get(sourceKeyOf(group))?.entryNumber ?? null,
    date: businessDay(postingDate(group, now)),
    accounts: group.lines.map((l) => `${l.counter ?? l.accountNumber} ${facts.accounts.get(l.counter ?? l.accountNumber)?.name ?? '?'} ${amounts(l)}${l.from ? ' from' : ''}`).join(', '),
    party: r.parties.join(', ') || null,
    kind: group.kind, finding: group.finding, finding_state: facts.findings.get(group.finding) ?? 'unchecked',
    note: unique(notes.map((n) => n ?? null)).join('; ') || null,
  };
}

/** Judges the groups in key order, the order of the apply, each on what the ones before it leave. */
async function judge(tx: Tx, groups: readonly CorrectionGroup[], opts: JudgeOptions): Promise<CorrectionPlanRow[]> {
  if (groups.length === 0) return [];
  const facts = await loadFileFacts(tx, groups);
  const resolved = groups.map((g) => resolve(g, facts));
  const changeOf = ({ group, posting }: Resolved) => ({ lines: posting?.lines ?? [], partyAdjust: group.kind === 'party-adjust' });
  const changes = resolved.map(changeOf);
  let at: Standing = { parties: await loadPartyBaseline(tx, changes), registers: await loadRegisterBaseline(tx, changes, { now: opts.now }), pending: [] };
  const rows: CorrectionPlanRow[] = [];
  for (const r of resolved) {
    const { group } = r;
    const impact = [...partyImpactOf(at.parties, changeOf(r)), ...registerImpactOf(at.registers, changeOf(r))];
    const period = await periodStatusNoLock(tx, [{ date: postingDate(group, opts.now) }]);
    const verdict = await classify(tx, r, facts, at, impact, period, opts);
    const { cls, cause, posting } = verdict;
    const row: CorrectionPlanRow = {
      key: group.key, cls, action: POST, cause, group, posting, now: opts.now,
      // The year of the posting is part of it: over a year end a blank date would book the result to another year.
      fingerprint: rowFingerprint(cls, POST, { cause, group, posting: posting ?? r.posting, fiscalYear: period.fiscalYear }),
      fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
      originFiscalYear: group.originFiscalYear, originClosed: r.posting?.origin?.closed ?? group.originClosed,
      amount: group.lines.reduce((sum, l) => sum.plus(l.debit), new Prisma.Decimal(0)),
      impact: cause === 'already-posted' ? undefined : impact.map((i) => ({ ...i, before: new Prisma.Decimal(i.before.toString()), after: new Prisma.Decimal(i.after.toString()) })),
      // A choice, so the run records that the accountant left this one out.
      choices: cause === 'skipped-in-file' ? ['skip'] : undefined,
      detail: detailOf(r, facts, verdict, opts.now),
    };
    rows.push(row);
    if (posting && opts.written(row)) at = afterRow(at, impact, posting);
  }
  return rows;
}

/** The differences and balances once the journal is posted. */
function afterRow(at: Standing, impact: readonly ImpactRow[], posting: Posting): Standing {
  const moved = <B extends PartyBaseline | RegisterBaseline>(baseline: B): B =>
    ({ ...baseline, differences: new Map([...baseline.differences, ...impact.map((i) => [`${i.role}|${i.key}`, i.after] as const)]) });
  return { parties: moved(at.parties), registers: moved(at.registers), pending: [...at.pending, ...posting.lines] };
}

/** One row per key of the file. Reads only, without locks. */
export function planCorrectionJournals(tx: Tx, groups: readonly CorrectionGroup[], opts: { now: Date; phase: CorrectionPhase | null }): Promise<RepairPlanRow[]> {
  return judge(tx, groups, { ...opts, written: (row) => row.cls === 'repair' });
}

/** The journal lines as they would be posted, for the effective CSV. */
export async function previewCorrectionJournal(tx: Tx, { row }: ApprovedRow): Promise<EffectiveLine[]> {
  const lines = plannedOf(row).posting?.lines ?? [];
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  const parties = new Map((await tx.party.findMany({ where: { id: { in: unique(lines.map((l) => l.partyId ?? null)) } } })).map((p) => [p.id, p.name]));
  return lines.map((l) => {
    const { accountNumber, name: accountName, rootType } = accounts.get(l.accountId)!;
    return {
      accountNumber, accountName, rootType, party: l.partyId ? parties.get(l.partyId) : null, fiscalYear: row.fiscalYear ?? '',
      debit: new Prisma.Decimal(String(l.debit)), credit: new Prisma.Decimal(String(l.credit)),
    };
  });
}

/** Everything the postings of the batch lock, once and in the order of stockLocks.ts: a later journal would otherwise go back to AR or a year. */
async function lockPostings(tx: Tx, items: readonly ApprovedRow[]): Promise<void> {
  const rows = items.map((i) => plannedOf(i.row));
  const lines = rows.flatMap((r) => r.posting?.lines ?? []);
  const dates = rows.map((r) => postingDate(r.group, r.now));
  const years = new Set(rows.flatMap((r) => r.posting?.origin?.fiscalYearId ?? []));
  for (const day of new Set(dates.map(businessDay))) {
    const year = await fiscalYearOn(tx, new Date(day));
    if (year) years.add(year.id);
  }
  for (const id of [...years].sort()) await holdFiscalYear(tx, id, 'jurnal');
  await lockArAccounts(tx, lines.map((l) => l.accountId));
  await reserveDocumentNumbers(tx, dates.map((date) => ({ prefix: 'JV', date, count: 1 })));
  await lockAccounts(tx, lines.map((l) => l.accountId));
  await loadPartyTypes(tx, lines.map((l) => l.partyId), { lock: true });
}

/** The facts an undo compares: a journal voided or replaced since then is no longer the run's. */
const stateOf = (tx: Tx, id: string) => tx.journalEntry.findUnique({ where: { id }, select: { entryNumber: true, status: true, reversedById: true } });

async function post(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const { group, posting } = plannedOf(row);
  if (!posting) throw new Error(`${row.key} has no journal to post`);
  const { journalId, created } = await postRepairJournal(tx, ctx, {
    kind: KEY_KIND, id: group.key, narration: `koreksi ${group.key}${group.finding ? `, temuan ${group.finding}` : ''}`,
    date: postingDate(group, ctx.now), ...posting, partyAdjust: group.kind === 'party-adjust', createdBy: ctx.operatorId, now: ctx.now,
  });
  // The fingerprint was read under the locks, so another journal of the key can only come from outside the run.
  if (!created) throw new Error(`${row.key} was posted by another run meanwhile`);
  await recordRepairItem(tx, ctx, {
    action: POST, entityType: 'JournalEntry', entityId: journalId, before: null, after: await stateOf(tx, journalId), undo: { kind: 'void-journal' },
  });
  return { journalIds: [journalId] };
}

export const correctionJournalsStep: RepairStep = {
  ledger: true,
  lock: lockPostings,
  current: async (tx, items) => {
    const planned = new Map(items.map((i) => [i.row.key, i.row.fingerprint]));
    const rows = items.map((i) => plannedOf(i.row));
    const fresh = await judge(tx, rows.map((r) => r.group), { now: rows[0].now, phase: null, written: (row) => planned.get(row.key) === row.fingerprint });
    return new Map(fresh.map((r) => [r.key, r.fingerprint]));
  },
  apply: post,
};

const journalIdsOf = (items: readonly RepairItemRecord[]): string[] => items.map((i) => i.entityId);

/** The journal is voided while its period is open; a party adjustment gives the parties their outstanding back. */
export const correctionJournalsUndo: UndoHandlers = {
  'void-journal': {
    periods: async (tx, { entityId }) => [
      ...await tx.journalEntry.findMany({ where: { id: entityId }, select: { date: true, fiscalYearId: true } }),
      ...await tx.accountingLedgerEntry.findMany({ where: { referenceType: 'JournalEntry', referenceId: entityId }, select: { date: true, fiscalYearId: true } }),
    ],
    lock: async (tx, items) => {
      const lines = await tx.journalItem.findMany({ where: { journalEntryId: { in: journalIdsOf(items) } }, select: { accountId: true, partyId: true } });
      await lockAccounts(tx, lines.map((l) => l.accountId));
      await loadPartyTypes(tx, lines.map((l) => l.partyId), { lock: true });
    },
    current: (tx, { entityId }) => stateOf(tx, entityId),
    undo: async (tx, { entityId }, ctx) => {
      await voidRepairJournal(tx, entityId, cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${CORRECTION_JOURNALS_SCRIPT}, ${ctx.approvalRef})`));
    },
  },
};
