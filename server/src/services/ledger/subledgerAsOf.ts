// Receivable, payable and customer deposit per party against the ledger as of the end of a month, for the
// month-end check (services/monthEndCheck.ts). The year-close checks compare today's balances
// (arSubledgerCheck.ts); here nothing dated after the month counts, so a month already checked does not
// change when the next one is posted.
//
// AR and AP come from the one aging reconstruction (reports/agingAsOf.ts), less what the stored outstanding
// of a document has always differed from its dated settlements: on the last day of the data the difference is
// the one of the year-close check. Parties are the ones active in the year up to the month end; ledger rows
// without a party count in their own month.
//
// Limit: that correction only covers what the stored outstanding differs by today. An old refund that cut
// its allocation row in place leaves no such difference, so the months between the payment and the refund
// show one. The check marks it historyOnly (arSubledgerCloseChecks.ts).
import { Prisma } from '@prisma/client';
import { addDays } from '../../utils/businessDate';
import type { CloseCheckMonth } from '../fiscalYearCloseTypes';
import { agingAsOf, type AgingSide } from '../reports/agingAsOf';
import { findStoredOutstandingDiffs } from '../reports/reportsAgree';
import { SUBLEDGER_TOLERANCE, activePartyIds, customerDepositLeftBefore, type PartySubledger, type PartySubledgerDiff } from './arSubledgerCheck';
import { partyBalancesAsOf } from './ledgerQueries';
import { roleAccountIds } from './partyRules';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

export type SubledgerDiffAsOf = Pick<PartySubledgerDiff, 'partyId' | 'partyName' | 'difference'>;

const ZERO = new Prisma.Decimal(0);

/** gl - subledger per party of the receivable or payable at the end of the month. */
async function agingDifferences(tx: Tx, side: AgingSide, month: CloseCheckMonth): Promise<Map<string, Decimal>> {
  const aging = await agingAsOf(tx, side, month.endDay);
  const stored = (await findStoredOutstandingDiffs(tx, month.today, {}, [side])).filter((d) => d.document.day <= month.endDay);
  const differences = new Map(aging.parties.flatMap((p) => (p.partyId === null ? [] : [[p.partyId, p.difference] as const])));
  for (const { document, difference } of stored) {
    differences.set(document.partyId, (differences.get(document.partyId) ?? ZERO).sub(difference));
  }
  return differences;
}

async function depositDifferences(tx: Tx, accountIds: string[], month: CloseCheckMonth): Promise<Map<string, Decimal>> {
  const [gl, left] = [await partyBalancesAsOf(tx, month.endDay, accountIds), await customerDepositLeftBefore(tx, month.lt)];
  const ids = [...new Set([...gl.keys(), ...left.keys()])].filter((id): id is string => id !== null);
  return new Map(ids.map((id) => [id, (gl.get(id) ?? ZERO).sub(left.get(id) ?? ZERO)]));
}

/** The month's ledger rows without a party on the accounts. */
async function withoutParty(tx: Tx, accountIds: string[], month: CloseCheckMonth): Promise<Decimal> {
  const [end, before] = [await partyBalancesAsOf(tx, month.endDay, accountIds), await partyBalancesAsOf(tx, addDays(month.startDay, -1), accountIds)];
  return (end.get(null) ?? ZERO).sub(before.get(null) ?? ZERO);
}

/** The differences beyond the rounding tolerance, largest first; [] while the role is not mapped. */
export async function findSubledgerDiffsAsOf(tx: Tx, subledger: PartySubledger, month: CloseCheckMonth): Promise<SubledgerDiffAsOf[]> {
  const accountIds = await roleAccountIds(tx, subledger, { includeFormer: true });
  if (accountIds.length === 0) return [];
  const differences = subledger === 'CUSTOMER_DEPOSIT'
    ? await depositDifferences(tx, accountIds, month)
    : await agingDifferences(tx, subledger === 'AR' ? 'RECEIVABLE' : 'PAYABLE', month);
  const active = await activePartyIds(tx, subledger, accountIds, { gte: month.yearGte, lt: month.lt });
  const found: [string | null, Decimal][] = [...differences].filter(([id]) => active.has(id));
  const over = [...found, [null, await withoutParty(tx, accountIds, month)] as [null, Decimal]]
    .filter(([, difference]) => difference.abs().gt(SUBLEDGER_TOLERANCE));
  const names = new Map((await tx.party.findMany({
    where: { id: { in: over.flatMap(([id]) => (id === null ? [] : [id])) } }, select: { id: true, name: true },
  })).map((p) => [p.id, p.name]));
  return over
    .map(([partyId, difference]) => ({ partyId, partyName: partyId === null ? null : names.get(partyId) ?? null, difference }))
    .sort((a, b) => b.difference.abs().cmp(a.difference.abs()) || (a.partyName ?? '').localeCompare(b.partyName ?? ''));
}
