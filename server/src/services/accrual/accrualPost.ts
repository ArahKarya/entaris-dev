// Writes and voids accrual pairs: DR Piutang Belum Ditagih / CR revenue / CR output VAT on the last day of the
// month and the opposite on the first day after it, both at once (plan section 1.4).
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import type { JournalLineInput } from '../../utils/journalLineRules';
import { businessDay } from '../../utils/periodGuard';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { postJournal } from '../ledger/postJournal';
import { lockPostingAccounts } from '../ledger/postingLocks';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import { ACCRUAL_ROLE, accrualJournalNumbers } from './accrualIdentity';
import { difference, linesDiffer, moneyDiffers, pairLines, type AccrualLine } from './accrualAmounts';
import { accrualAccountIds } from './accrualLocks';
import { dayIsOpen, holdYears, monthEnd, reversalDayOf } from './accrualMonths';
import type { NoteAccrual } from './accrualPlan';

type Tx = Prisma.TransactionClient;

export interface AccrualPostContext {
  month: string;
  actorId: string;
  /** A person's document: it may post into the correction window of a reopened year. */
  byPerson: boolean;
}

const ZERO = new Decimal(0);

/** A signed credit: a negative one is a debit. */
const creditLine = (accountId: string, amount: Decimal, description: string): JournalLineInput => (amount.gte(0)
  ? { accountId, debit: 0, credit: amount.toFixed(2), description }
  : { accountId, debit: amount.negated().toFixed(2), credit: 0, description });

const opposite = (line: JournalLineInput): JournalLineInput => ({ ...line, debit: line.credit, credit: line.debit });

async function journalLines(tx: Tx, partyId: string, lines: readonly AccrualLine[], label: string): Promise<JournalLineInput[]> {
  const byRevenue = lines.reduce((map, l) => new Map(map).set(l.revenueAccountId, (map.get(l.revenueAccountId) ?? ZERO).plus(l.net)), new Map<string, Decimal>());
  const vat = lines.reduce((sum, l) => sum.plus(l.vat), ZERO);
  const total = [...byRevenue.values()].reduce((sum, net) => sum.plus(net), vat);
  const receivable = await postableMappedAccount(tx, ACCRUAL_ROLE);
  return [
    { ...creditLine(receivable.id, total.negated(), label), partyId },
    ...[...byRevenue].map(([accountId, net]) => creditLine(accountId, net, label)),
    ...(vat.isZero() ? [] : [creditLine((await postableMappedAccount(tx, 'TAX_OUTPUT')).id, vat, `PPN Keluaran: ${label}`)]),
  ];
}

interface PairInput {
  note: NoteAccrual;
  partyId: string;
  lines: readonly AccrualLine[];
  seq: number;
  days: { accrual: string; reversal: string };
}

async function postPair(tx: Tx, { note, partyId, lines, seq, days }: PairInput, { month, actorId }: AccrualPostContext): Promise<void> {
  const id = randomUUID();
  const numbers = accrualJournalNumbers(note.doNumber, month, seq);
  const label = `Belum ditagih: ${note.doNumber}`;
  const entries = await journalLines(tx, partyId, lines, label);
  const post = async (day: string, entryNumber: string, sourceKey: string, narration: string, items: JournalLineInput[]) => (await postJournal(tx, {
    date: new Date(day), narration, entryNumber, lines: items, dropEmptyLines: true, sourceType: 'SYSTEM_DOC', sourceKey,
    createdBy: actorId, accountRule: DOCUMENT_RULE, partyRule: 'off',
  })).journal.id;
  const accrualJournalId = await post(
    days.accrual, numbers.accrual, sourceKeys.deliveryAccrual(id), `Akrual Surat Jalan belum ditagih: ${note.doNumber} - ${note.customerName}`, entries,
  );
  const reversalJournalId = await post(
    days.reversal, numbers.reversal, sourceKeys.deliveryAccrualReversal(id), `Pembalik akrual: ${note.doNumber} - ${note.customerName}`, entries.map(opposite),
  );
  const total = (field: 'net' | 'vat') => lines.reduce((sum, l) => sum.plus(l[field]), ZERO).toFixed(2);
  await tx.deliveryAccrual.create({
    data: {
      id, deliveryOrderId: note.deliveryOrderId, month: new Date(`${month}-01T00:00:00.000Z`), seq, partyId, net: total('net'), vat: total('vat'),
      accrualJournalId, reversalJournalId,
      lines: {
        create: lines.map((l) => ({
          deliveryOrderItemId: l.deliveryOrderItemId, inventoryItemId: l.inventoryItemId, itemName: l.itemName, unit: l.unit, quantity: l.quantity.toFixed(3),
          price: l.price.toFixed(2), priceSource: l.priceSource, netAmount: l.net.toFixed(2), vatBase: l.vatBase.toFixed(2), vatPct: l.vatPct.toFixed(2),
          vatAmount: l.vat.toFixed(2), vatStatus: l.vatStatus, revenueAccountId: l.revenueAccountId,
        })),
      },
    },
  });
}

/** The next free number of the note's pairs in the month; a voided pair keeps its own. */
async function nextSeq(tx: Tx, note: NoteAccrual, month: string): Promise<number> {
  const { _max } = await tx.deliveryAccrual.aggregate({
    where: { deliveryOrderId: note.deliveryOrderId, month: new Date(`${month}-01T00:00:00.000Z`) }, _max: { seq: true },
  });
  return (_max.seq ?? 0) + 1;
}

async function voidPairs(tx: Tx, note: NoteAccrual): Promise<void> {
  for (const pair of note.active) {
    await voidJournalByIdInTx(tx, pair.accrualJournalId, 'jurnal');
    await voidJournalByIdInTx(tx, pair.reversalJournalId, 'jurnal');
    await tx.deliveryAccrual.update({ where: { id: pair.id }, data: { status: 'Voided', voidedAt: new Date() } });
  }
}

/** Whether every journal of the active pairs can still be voided. */
async function pairsAreOpen(tx: Tx, note: NoteAccrual, byPerson: boolean): Promise<boolean> {
  const days = [...new Set(note.active.flatMap((p) => [businessDay(p.accrualJournal.date), businessDay(p.reversalJournal.date)]))];
  for (const day of days) if (!(await dayIsOpen(tx, day, byPerson))) return false;
  return true;
}

export const needsPosting = (note: NoteAccrual): boolean => linesDiffer(note.expected, note.active.flatMap(pairLines));

type Days = PairInput['days'];

/** Voids what the note has in the month and posts what it should have. */
async function replacePairs(tx: Tx, note: NoteAccrual, days: Days, ctx: AccrualPostContext): Promise<boolean> {
  await voidPairs(tx, note);
  const lines = note.expected.filter((l) => !l.net.isZero() || !l.vat.isZero());
  if (lines.length > 0) await postPair(tx, { note, partyId: lines[0].partyId, lines, seq: await nextSeq(tx, note, ctx.month), days }, ctx);
  return true;
}

/**
 * The pairs in force stay, because a day of theirs is locked; the difference gets a pair of its own, one per
 * Customer. Its reversal is on the first open day, so the locked months keep their figures.
 */
async function postDelta(tx: Tx, note: NoteAccrual, days: Days, ctx: AccrualPostContext): Promise<boolean> {
  const delta = difference(note.expected, note.active.flatMap(pairLines));
  const parties = [...new Set(delta.map((l) => l.partyId))]
    .map((partyId) => ({ partyId, lines: delta.filter((l) => l.partyId === partyId) }))
    .filter(({ lines }) => moneyDiffers(lines, []));
  for (const { partyId, lines } of parties) await postPair(tx, { note, partyId, lines, seq: await nextSeq(tx, note, ctx.month), days }, ctx);
  return parties.length > 0;
}

/**
 * Brings the pairs of the notes in line, those that need it only, and returns how many notes changed. The caller
 * holds the note rows and has planned them after taking them. Pairs whose days are all open are replaced; else
 * the difference is added (postDelta). Nothing when the month or the year after it does not take a posting.
 */
export async function applyAccruals(tx: Tx, planned: readonly NoteAccrual[], ctx: AccrualPostContext): Promise<number> {
  const changed = planned.filter(needsPosting);
  if (changed.length === 0) return 0;
  const accrual = monthEnd(ctx.month);
  const reversal = await reversalDayOf(tx, ctx.month, ctx.byPerson);
  if (reversal === null) return 0;
  await holdYears(tx, [accrual, reversal.day]);
  if (!(await dayIsOpen(tx, accrual, ctx.byPerson))) return 0;
  await lockPostingAccounts(tx, { accountIds: await accrualAccountIds(tx, changed.flatMap((n) => n.active.map((p) => p.accrualJournalId))) });
  const days = { accrual, reversal: reversal.day };
  let posted = 0;
  for (const note of changed) {
    const replace = !reversal.moved && await pairsAreOpen(tx, note, ctx.byPerson);
    if (await (replace ? replacePairs : postDelta)(tx, note, days, ctx)) posted += 1;
  }
  return posted;
}
