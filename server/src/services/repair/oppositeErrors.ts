// Two old errors of one party can hide each other (plan step 11 PR-11.L1, 11.L2, 11.S4 against 11.S1): an
// invoice of 8 juta paid with 10 and a cancelled invoice of 2 still in the ledger leave no difference, so each
// repair on its own would open one and is left alone. The accountant decides, and for that a row names the rows
// that move the same difference the other way and what each choice leaves. Text for the CSV only: no
// fingerprint, class or choice depends on it. Reads only.

import Decimal from 'decimal.js';
import { findAleJournalMismatches } from '../ledger/aleSyncCheck';
import { OVERPAYMENT_REPAIR } from '../paymentCancel';
import { ALE_RESYNC_SCRIPT, planAleResync } from './aleResync';
import { ALE_STALE_VOID_SCRIPT, planAleStaleVoid } from './aleStaleVoid';
import { CANCELLED_PI_REVISIONS_SCRIPT, loadRevisionFacts, revisionJournalKey } from './cancelledPiRevisionFacts';
import { payableChange } from './cancelledPiRevisionFit';
import { planCancelledPiRevisions } from './cancelledPiRevisions';
import { planOverpaymentToDeposit } from './overpaymentToDeposit';
import { isWriteDecision } from './repairApproval';
import { NO_PARTY_KEY, loadPartyBaseline, partyImpactOf, worsens } from './repairImpact';
import { PERIOD_STEPS, type ImpactRow, type RepairPlanRow, type Tx } from './repairPlan';

/** What a repair would do to one difference. */
interface Move {
  script: string;
  key: string;
  document: string;
  /** targetOf the difference. */
  target: string;
  role: string;
  delta: Decimal;
  /** Set when a period keeps the script from writing the row. */
  held?: RepairPlanRow['cls'];
  /** A correction of the row is proposed in corrections.csv. */
  proposed?: boolean;
}

/** Causes of 11.L1 and 11.L2 that stand for an error; the others say that the journal may be right. */
const LEDGER_ERRORS: readonly (string | undefined)[] =
  ['cancelled-active-ale', 'draft-with-ale', 'manual-draft', 'cash-lines', 'impact-worse', 'no-ledger', 'amount-differs'];
/** Causes of 11.S1 behind which the rest may still be there, unseen in the balances of the party. */
const HIDDEN_REST: readonly (string | undefined)[] = ['no-party-credit', 'subledger-agrees', 'budget-spent'];
const NAMED = 5;
const TOLERANCE = new Decimal('0.01');

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const targetOf = ({ scope, role, key }: Pick<ImpactRow, 'scope' | 'role' | 'key'>): string => `${scope}|${role}|${key}`;
const deltaOf = (i: ImpactRow): Decimal => dec(i.after).minus(dec(i.before));
const signed = (v: Decimal): string => `${v.isNegative() ? '' : '+'}${v.toFixed(2)}`;
const documentOf = (row: RepairPlanRow): string => String(row.detail.document ?? row.key);

/** A row in a closed year, a locked period or no year at all that takes no decision. */
const holdOf = (row: RepairPlanRow): Pick<Move, 'held' | 'proposed'> =>
  (PERIOD_STEPS[row.cls] && !row.choices?.some(isWriteDecision) ? { held: row.cls, proposed: (row.correction?.length ?? 0) > 0 } : {});

const movesOf = (script: string, row: RepairPlanRow, impact: readonly ImpactRow[]): Move[] =>
  impact.map((i) => ({ script, key: row.key, document: documentOf(row), target: targetOf(i), role: i.role, delta: deltaOf(i), ...holdOf(row) }));

/** Journals whose ledger is out of step and that touch one of these parties, accounts, or a line without a party. */
async function journalsTouching(tx: Tx, wanted: readonly ImpactRow[]): Promise<string[]> {
  const partyIds = wanted.filter((i) => i.scope === 'party' && i.key !== NO_PARTY_KEY).map((i) => i.key);
  const accountIds = wanted.filter((i) => i.scope === 'register').map((i) => i.key);
  const partyless = wanted.some((i) => i.scope === 'party' && i.key === NO_PARTY_KEY);
  const mismatched = (await findAleJournalMismatches(tx, {})).rows.map((r) => r.journalId);
  if (mismatched.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT journal_entry_id AS id FROM journal_entry_accounts
     WHERE journal_entry_id = ANY(${mismatched}::text[])
       AND (party_id = ANY(${partyIds}::text[]) OR account_id = ANY(${accountIds}::text[]) OR (${partyless} AND party_id IS NULL))
    UNION
    SELECT reference_id FROM accounting_ledger_entries
     WHERE reference_type = 'JournalEntry' AND NOT is_cancelled AND reference_id = ANY(${mismatched}::text[])
       AND (party_id = ANY(${partyIds}::text[]) OR account_id = ANY(${accountIds}::text[]) OR (${partyless} AND party_id IS NULL))`;
  return rows.map((r) => r.id);
}

async function ledgerMoves(tx: Tx, wanted: readonly ImpactRow[], now: Date): Promise<Move[]> {
  const journalIds = await journalsTouching(tx, wanted);
  if (journalIds.length === 0) return [];
  const own = (script: string, rows: readonly RepairPlanRow[]): Move[] =>
    rows.filter((r) => LEDGER_ERRORS.includes(r.cause) && r.cls !== 'handled-elsewhere').flatMap((r) => movesOf(script, r, r.impact ?? []));
  return [
    ...own(ALE_STALE_VOID_SCRIPT, await planAleStaleVoid(tx, now, { journalIds })), ...own(ALE_RESYNC_SCRIPT, await planAleResync(tx, now, { journalIds })),
  ];
}

const partiesOf = (wanted: readonly ImpactRow[], roles: readonly string[]): string[] =>
  [...new Set(wanted.filter((i) => i.scope === 'party' && i.key !== NO_PARTY_KEY && roles.includes(i.role)).map((i) => i.key))];

/** Price revisions of cancelled invoices: off the payable whether voided or corrected today. */
async function revisionMoves(tx: Tx, wanted: readonly ImpactRow[], now: Date): Promise<Move[]> {
  const partyIds = partiesOf(wanted, ['AP']);
  if (partyIds.length === 0) return [];
  const facts = (await loadRevisionFacts(tx)).filter((f) => !f.doubt && f.manual.length === 0 && f.payable && partyIds.includes(f.payable.partyId));
  if (facts.length === 0) return [];
  const baseline = await loadPartyBaseline(tx, facts.map(payableChange));
  const rows = new Map((await planCancelledPiRevisions(tx, now, { journalIds: facts.map((f) => f.journal.id) })).map((r) => [r.key, r]));
  const heldOf = (key: string): Pick<Move, 'held' | 'proposed'> => { const row = rows.get(key); return row ? holdOf(row) : {}; };
  return facts.flatMap((f) => partyImpactOf(baseline, payableChange(f)).map((i) => ({
    script: CANCELLED_PI_REVISIONS_SCRIPT, key: revisionJournalKey(f.journal.id), document: f.journal.entryNumber, target: targetOf(i), role: i.role, delta: deltaOf(i), ...heldOf(revisionJournalKey(f.journal.id)),
  })));
}

/** Rests of old payments: as a deposit they no longer lower the receivable or payable, which raises its difference on both sides. */
async function overpaymentMoves(tx: Tx, wanted: readonly ImpactRow[]): Promise<Move[]> {
  const partyIds = partiesOf(wanted, ['AR', 'AP']);
  if (partyIds.length === 0) return [];
  const rows = (await planOverpaymentToDeposit(tx, null, { partyIds })).filter((r) => r.cls === 'repair' || HIDDEN_REST.includes(r.cause));
  const payments = await tx.payment.findMany({ where: { id: { in: rows.map((r) => r.key.slice(r.key.indexOf('-') + 1)) } }, select: { id: true, partyId: true, paymentType: true } });
  return rows.flatMap((row): Move[] => {
    const payment = payments.find((p) => row.key.endsWith(p.id));
    if (!payment || !row.amount) return [];
    const role = payment.paymentType === 'Receive' ? 'AR' : 'AP';
    return [{ script: OVERPAYMENT_REPAIR.script, key: row.key, document: documentOf(row), role, delta: dec(row.amount), target: targetOf({ scope: 'party', role, key: payment.partyId }) }];
  });
}

/** The moves against a widened difference, the one that closes it best first. */
function against(moves: readonly Move[], widened: ImpactRow, ownKeys: readonly string[]): Move[] {
  const left = (m: Move): Decimal => dec(widened.after).plus(m.delta).abs();
  return moves
    .filter((m) => m.target === targetOf(widened) && !ownKeys.includes(`${m.script} ${m.key}`) && m.delta.times(deltaOf(widened)).isNegative())
    .sort((a, b) => left(a).cmp(left(b)) || (a.key < b.key ? -1 : 1));
}

const isWidened = (i: ImpactRow): boolean => worsens([i]);
const moveText = (m: Move): string => `${m.script} ${m.key} (${m.document}) ${m.role} ${signed(m.delta)}`;
const listed = (moves: readonly Move[]): string =>
  moves.slice(0, NAMED).map(moveText).join(', ') + (moves.length > NAMED ? `, ... (${moves.length})` : '');

const NONE_FOUND = 'none found by these scripts: look for a payment, a journal by hand or a document of the party that hides it before deciding';

/** What the row would leave of a difference, and the opposite row with it when that closes it. */
function afterText(i: ImpactRow, opposite: Move | undefined): string {
  const text = `${i.role} ${i.label} ${i.before.toFixed(2)} -> ${i.after.toFixed(2)}`;
  if (!opposite) return text;
  const both = dec(i.after).plus(opposite.delta);
  return `${text}, then ${(both.abs().lte(TOLERANCE) ? new Decimal(0) : both).toFixed(2)} with ${opposite.key} of ${opposite.script} repaired as well`;
}

function decorated(script: string, row: RepairPlanRow, moves: readonly Move[]): RepairPlanRow {
  const impact = row.impact ?? [];
  const opposites = new Map(impact.filter(isWidened).map((i) => [targetOf(i), against(moves, i, [`${script} ${row.key}`])]));
  const all = [...new Map([...opposites.values()].flat().map((m) => [`${m.script} ${m.key} ${m.target}`, m])).values()];
  const shown = { opposite_rows: all.length > 0 ? listed(all) : NONE_FOUND };
  if (!row.choices?.length) return { ...row, detail: { ...row.detail, ...shown } };
  return {
    ...row,
    detail: {
      ...row.detail, ...shown,
      if_skip: impact.map((i) => `${i.role} ${i.label} stays ${i.before.toFixed(2)}`).join(', '),
      if_apply: impact.map((i) => afterText(i, opposites.get(targetOf(i))?.[0])).join(', '),
    },
  };
}

/** The rows of a plan; those that would widen a difference with the opposite rows and what each choice leaves. */
export async function withOppositeErrors(tx: Tx, script: string, rows: readonly RepairPlanRow[], now: Date): Promise<RepairPlanRow[]> {
  const wanted = rows.flatMap((r) => (r.impact ?? []).filter(isWidened));
  if (wanted.length === 0) return [...rows];
  const moves = [...await ledgerMoves(tx, wanted, now), ...await revisionMoves(tx, wanted, now), ...await overpaymentMoves(tx, wanted)];
  return rows.map((r) => (worsens(r.impact ?? []) ? decorated(script, r, moves) : r));
}

/** The next step for a payment whose rest these rows may hide, one that can be taken: a row in a closed year cannot simply go first. */
function stepAgainst(found: readonly Move[]): string {
  if (found.some((m) => !m.held)) return 'an opposite error may hide the rest (opposite_rows): repair that one first, then run this script again';
  if (found.some((m) => m.proposed)) return 'an opposite error of a closed year may hide the rest (opposite_rows): post its correction from the corrections.csv of that script with e11-correction-journals first, then run this script again';
  // A lock date can be moved, so it goes before a closed year.
  const [cls] = [...new Set(found.map((m) => m.held!))].sort((a, b) => Number(a === 'closed-year') - Number(b === 'closed-year'));
  return `an opposite error may hide the rest (opposite_rows), but its script cannot repair it now: ${PERIOD_STEPS[cls]}`;
}

/** The rows of 11.S1; a payment whose rest the balances of its party do not show names the errors that may hide it. */
export async function withHiddenBy(tx: Tx, rows: readonly RepairPlanRow[], now: Date): Promise<RepairPlanRow[]> {
  const hidden = rows.filter((r) => HIDDEN_REST.includes(r.cause) && r.amount?.gt(0));
  if (hidden.length === 0) return [...rows];
  const payments = await tx.payment.findMany({ where: { id: { in: hidden.map((r) => r.key.slice(r.key.indexOf('-') + 1)) } }, select: { id: true, partyId: true, paymentType: true } });
  /** The rest as if it were moved: what an opposite error would have to take off. */
  const wantedOf = (row: RepairPlanRow): ImpactRow[] => payments.filter((p) => row.key.endsWith(p.id)).map((p) => ({
    scope: 'party', role: p.paymentType === 'Receive' ? 'AR' : 'AP', key: p.partyId, label: '', before: row.amount!.times(0), after: row.amount!,
  }));
  const wanted = hidden.flatMap(wantedOf);
  const moves = [...await ledgerMoves(tx, wanted, now), ...await revisionMoves(tx, wanted, now)];
  return rows.map((row) => {
    if (!hidden.includes(row)) return row;
    const found = wantedOf(row).flatMap((i) => against(moves, i, []));
    return found.length === 0 ? row : {
      ...row, detail: { ...row.detail, opposite_rows: listed(found), note: `${row.detail.note}; ${stepAgainst(found)}` },
    };
  });
}
