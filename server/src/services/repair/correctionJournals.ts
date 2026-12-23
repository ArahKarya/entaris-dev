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
import { REPAIR_KEY_PREFIX, sourceKeys } from '../ledger/journalSource';
import { loadPartyTypes } from '../ledger/partyRules';
import { lockArAccounts } from '../ledger/postJournal';
import { mappedAccount } from '../systemAccounts';
import { findingId, findingStates, type FindingState } from './correctionFindings';
import type { CorrectionGroup, CorrectionGroupLine } from './correctionGroups';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { loadMoneyAccountIds } from './repairCash';
import {
  NO_PARTY_KEY, loadPartyBaseline, loadRegisterBaseline, partyImpactOf, registerImpactOf, worsens, type ImpactRow, type PartyBaseline, type RegisterBaseline,
} from './repairImpact';
import {
  REPAIR_CASH_ACCOUNT, checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine, type RepairOrigin,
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
  | 'origin-missing' | 'finding-gone' | 'register-worse' | 'refused' | 'impact-worse'
  | DoubtCause;

/** A journal that could be posted, but looks wrong: only a decision `apply` on its key does. */
type DoubtCause = 'finding-corrected' | 'kind-doc' | 'account-unclear';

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
  'impact-worse': 'the difference of a party or register would grow, see impact. For a journal imported without a party: kind doc closes a difference the party has, party-adjust is for an amount its subledger lacks as well',
};

/** Default first: left alone unless the accountant decides otherwise. */
const DOUBT_CHOICES = ['skip', 'apply'] as const;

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
  corrected: Corrected;
  /** Accounts that hold or held real money (repairCash.ts). */
  money: ReadonlySet<string>;
  retainedId: string | null;
}

/** findingId -> the keys that correct it already, with how the note names each. */
type Corrected = ReadonlyMap<string, readonly { key: string; by: string }[]>;

const sourceKeyOf = (group: Pick<CorrectionGroup, 'key'>): string => sourceKeys.repair(CORRECTION_JOURNALS_SCRIPT, KEY_KIND, group.key);
/** Text of the journal up to its finding; loadCorrected reads the finding back from there. */
const upToFinding = (key: string): string => `koreksi ${key}, temuan `;
/** The day the journal of a group is dated: its own, or the business day of `now`. */
const postingDate = ({ date }: Pick<CorrectionGroup, 'date'>, now: Date): Date => repairDate({ date: date ? new Date(date) : undefined, now });
const unique = (values: readonly (string | null)[]): string[] => [...new Set(values.filter((v): v is string => !!v))];
/** A spreadsheet reads 1.10 as a number and saves 1.1. */
const withZero = (number: string): string | null => (/^\d+\.\d+$/.test(number) ? `${number}0` : null);

function withCorrection(corrected: Corrected, finding: string, key: string, by: string): Corrected {
  const id = findingId(finding);
  return id === null ? corrected : new Map([...corrected, [id, [...(corrected.get(id) ?? []), { key, by }]]]);
}

/** The findings of the correction journals in force. Many sources go on reporting one that is corrected, e.g. all of a closed year. */
async function loadCorrected(tx: Tx): Promise<Corrected> {
  const prefix = `${REPAIR_KEY_PREFIX}${CORRECTION_JOURNALS_SCRIPT}:${KEY_KIND}:`;
  const journals = await tx.journalEntry.findMany({
    where: { sourceKey: { startsWith: prefix }, status: 'Submitted' }, select: { sourceKey: true, entryNumber: true, narration: true }, orderBy: { entryNumber: 'asc' },
  });
  return journals.reduce<Corrected>((found, { sourceKey, entryNumber, narration }) => {
    const key = (sourceKey ?? '').slice(prefix.length);
    const [, ...finding] = (narration ?? '').split(upToFinding(key));
    return withCorrection(found, finding.join(upToFinding(key)), key, `${entryNumber} (key ${key})`);
  }, new Map());
}

/** Whoever corrects the finding of the group under another key. */
const correctedBy = (corrected: Corrected, { key, finding }: CorrectionGroup): string[] =>
  (corrected.get(findingId(finding) ?? '') ?? []).filter((c) => c.key !== key).map((c) => c.by);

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
    corrected: await loadCorrected(tx),
    money: await loadMoneyAccountIds(tx),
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

/** Ledger minus subledger and register, the lines posted before and the findings they correct, as they stand when a group is judged. */
interface Standing { parties: PartyBaseline; registers: RegisterBaseline; pending: readonly RepairJournalLine[]; corrected: Corrected }

interface Doubt { cause: DoubtCause; note: string }
interface Verdict { cls: RepairClass; cause: CorrectionCause; note?: string; posting: Posting | null; doubts?: readonly Doubt[] }

interface JudgeOptions {
  now: Date;
  phase: CorrectionPhase | null;
  /** Whether the group will be posted: then it counts for those after it. */
  written: (row: RepairPlanRow) => boolean;
}

const isParty = ({ posting }: Resolved, { parties }: Standing): boolean =>
  posting !== null && posting.lines.some((l) => l.from || parties.roles.has(l.accountId));

/**
 * Whether a party-adjust journal passes by a difference its own lines would take down as kind doc. With
 * party-adjust the subledger follows the ledger: the difference stays, and what the party owes counts twice.
 */
const closesAsDoc = (parties: PartyBaseline, kind: CorrectionGroup['kind'], { lines }: Posting): boolean =>
  kind === 'party-adjust' && partyImpactOf(parties, { lines }).some(({ role, key, before, after }) =>
    (role === 'AR' || role === 'AP') && key !== NO_PARTY_KEY && before.abs().gt('0.01') && after.minus(before).times(before).lt(0));

/** Numbers a spreadsheet may have shortened: 6.10 is saved as 6.1, and both exist. A `counter:` is text and keeps its zero. */
function unclearAccounts({ lines }: CorrectionGroup, { accounts }: FileFacts): string[] {
  const label = (number: string): string => `${number} ${accounts.get(number)?.name ?? ''}`;
  return unique(lines.map(({ accountNumber, counter }) => {
    const other = counter ? null : withZero(accountNumber);
    return other && accounts.has(accountNumber) && accounts.has(other) ? `${label(accountNumber)} or ${label(other)}` : null;
  }));
}

function doubtsAbout(group: CorrectionGroup, posting: Posting, facts: FileFacts, at: Standing): Doubt[] {
  const twins = correctedBy(at.corrected, group);
  const unclear = unclearAccounts(group, facts);
  return [
    ...(twins.length > 0 ? [{ cause: 'finding-corrected' as const, note: `the finding is corrected already by ${twins.join(', ')}: this would correct it a second time` }] : []),
    ...(closesAsDoc(at.parties, group.kind, posting)
      ? [{ cause: 'kind-doc' as const, note: 'the party has a difference these lines take down as kind doc; as party-adjust it stays and the subledger counts the amount twice' }] : []),
    ...(unclear.length > 0 ? [{ cause: 'account-unclear' as const, note: `${unclear.join(', ')}: a spreadsheet drops the last zero, check the account` }] : []),
  ];
}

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
  // checkRepairJournal knows the CASH role of today only.
  const money = accounts.find((a) => facts.money.has(a.id));
  if (money) return left('refused', `${REPAIR_CASH_ACCOUNT}: ${money.accountNumber} ${money.name} is or was a cash or bank account; enter the real document`);
  if (worsens(impact)) return left('impact-worse');
  const doubts = doubtsAbout(group, allowed, facts, at);
  return doubts.length > 0 ? { cls: 'review', cause: doubts[0].cause, posting: allowed, doubts } : { cls: 'repair', cause: group.kind, posting: allowed };
}

const amounts = ({ debit, credit }: { debit: Prisma.Decimal; credit: Prisma.Decimal }): string => (debit.isZero() ? `C ${credit.toFixed(2)}` : `D ${debit.toFixed(2)}`);

function detailOf(r: Resolved, facts: FileFacts, verdict: Verdict, now: Date): RepairPlanRow['detail'] {
  const { group } = r;
  const doubts = verdict.doubts ?? [];
  const notes = [verdict.note, WAY_OUT[verdict.cause], ...doubts.map((d) => d.note), doubts.length > 0 ? 'posted only with the decision apply for this key in --decisions' : null];
  return {
    document: facts.posted.get(sourceKeyOf(group))?.entryNumber ?? null,
    date: businessDay(postingDate(group, now)),
    accounts: group.lines.map((l) => `${l.counter ?? l.accountNumber} ${facts.accounts.get(l.counter ?? l.accountNumber)?.name ?? '?'} ${amounts(l)}${l.from ? ' from' : ''}`).join(', '),
    party: r.parties.join(', ') || null,
    kind: group.kind, finding: group.finding, finding_state: correctedBy(facts.corrected, group).length > 0 ? 'corrected' : facts.findings.get(group.finding) ?? 'unchecked',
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
  let at: Standing = {
    parties: await loadPartyBaseline(tx, changes), registers: await loadRegisterBaseline(tx, changes, { now: opts.now }), pending: [], corrected: facts.corrected,
  };
  const rows: CorrectionPlanRow[] = [];
  for (const r of resolved) {
    const { group } = r;
    const impact = [...partyImpactOf(at.parties, changeOf(r)), ...registerImpactOf(at.registers, changeOf(r))];
    const period = await periodStatusNoLock(tx, [{ date: postingDate(group, opts.now) }]);
    const verdict = await classify(tx, r, facts, at, impact, period, opts);
    const { cls, cause, posting, doubts = [] } = verdict;
    const row: CorrectionPlanRow = {
      key: group.key, cls, action: POST, cause, group, posting, now: opts.now,
      // The year of the posting is part of it: over a year end a blank date would book the result to another year.
      fingerprint: rowFingerprint(cls, POST, { cause, doubts: doubts.map((d) => d.cause), group, posting: posting ?? r.posting, fiscalYear: period.fiscalYear }),
      fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
      originFiscalYear: group.originFiscalYear, originClosed: r.posting?.origin?.closed ?? group.originClosed,
      amount: group.lines.reduce((sum, l) => sum.plus(l.debit), new Prisma.Decimal(0)),
      impact: cause === 'already-posted' ? undefined : impact.map((i) => ({ ...i, before: new Prisma.Decimal(i.before.toString()), after: new Prisma.Decimal(i.after.toString()) })),
      // A choice, so the run records what the accountant decided, also to leave the key out.
      choices: cause === 'skipped-in-file' ? ['skip'] : doubts.length > 0 ? DOUBT_CHOICES : undefined,
      detail: detailOf(r, facts, verdict, opts.now),
    };
    rows.push(row);
    if (posting && opts.written(row)) at = afterRow(at, impact, group, posting);
  }
  return rows;
}

/** The differences, balances and corrected findings once the journal is posted. */
function afterRow(at: Standing, impact: readonly ImpactRow[], { key, finding }: CorrectionGroup, posting: Posting): Standing {
  const moved = <B extends PartyBaseline | RegisterBaseline>(baseline: B): B =>
    ({ ...baseline, differences: new Map([...baseline.differences, ...impact.map((i) => [`${i.role}|${i.key}`, i.after] as const)]) });
  return {
    parties: moved(at.parties), registers: moved(at.registers), pending: [...at.pending, ...posting.lines],
    corrected: withCorrection(at.corrected, finding, key, `key ${key} of this file`),
  };
}

/** One row per key of the file. Reads only, without locks. */
export function planCorrectionJournals(tx: Tx, groups: readonly CorrectionGroup[], opts: { now: Date; phase: CorrectionPhase | null }): Promise<RepairPlanRow[]> {
  return judge(tx, groups, { ...opts, written: (row) => row.cls === 'repair' });
}

/** The approved rows judged again on the ledger as it is and on each other; one that comes out as planned counts for those after it. */
async function rejudge(tx: Tx, items: readonly ApprovedRow[]): Promise<{ rows: CorrectionPlanRow[]; changed: string[] }> {
  const planned = new Map(items.map((i) => [i.row.key, i.row.fingerprint]));
  const same = (row: RepairPlanRow): boolean => planned.get(row.key) === row.fingerprint;
  const rows = await judge(tx, items.map((i) => plannedOf(i.row).group), { now: plannedOf(items[0].row).now, phase: null, written: same });
  return { rows, changed: rows.filter((r) => !same(r)).map((r) => r.key) };
}

/**
 * The differences the approved keys leave, without those the decisions leave out: the plan counts them in.
 * Refuses decisions under which the apply would leave an approved key alone.
 */
export async function impactCorrectionJournals(tx: Tx, items: readonly ApprovedRow[]): Promise<Map<string, readonly ImpactRow[]>> {
  const { rows, changed } = await rejudge(tx, items);
  if (changed.length > 0) {
    throw new Error(`Refused: with these decisions other keys are judged differently and would not be posted: ${changed.join(', ')}. Decide skip for them, or write skip for the keys left out into the corrections CSV and start again`);
  }
  return new Map(rows.map((r) => [r.key, r.impact ?? []]));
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
    kind: KEY_KIND, id: group.key, narration: group.finding ? `${upToFinding(group.key)}${group.finding}` : `koreksi ${group.key}`,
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
  current: async (tx, items) => new Map((await rejudge(tx, items)).rows.map((r) => [r.key, r.fingerprint])),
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
      // AR before the other accounts, as lockPostings and every document that moves a receivable (stockLocks.ts).
      await lockArAccounts(tx, lines.map((l) => l.accountId));
      await lockAccounts(tx, lines.map((l) => l.accountId));
      await loadPartyTypes(tx, lines.map((l) => l.partyId), { lock: true });
    },
    current: (tx, { entityId }) => stateOf(tx, entityId),
    undo: async (tx, { entityId }, ctx) => {
      await voidRepairJournal(tx, entityId, cancelTrail(ctx.operatorId, `Undo perbaikan data lama (${CORRECTION_JOURNALS_SCRIPT}, ${ctx.approvalRef})`));
    },
  },
};
