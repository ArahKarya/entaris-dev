// The PPN accounts in the ledger, per month, beside the events of the tax report (GET /api/tax/report): events plus
// manual journals = ledger, on 2.2.1 and on 1.5.3. A manual journal is not a tax event (it is the PPN of an asset
// sold as well as the monthly payment), so it is shown on its own and never added to the report's totals.
import { Prisma } from '@prisma/client';
import { sqlBusinessTs } from '../../utils/businessDate';
import { MENU_CANCELLABLE_SOURCES } from '../ledger/journalSource';
import { documentNetsSql } from '../ledger/ledgerQueries';
import { loadFormerRoleMoves } from '../ledger/partyRules';

type Db = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

export const VAT_ROLES = { output: 'TAX_OUTPUT', input: 'TAX_INPUT' } as const;
export type VatSide = keyof typeof VAT_ROLES;

export interface VatAccount {
  id: string;
  accountNumber: string;
  name: string;
}

/** What a PPN side took in a month: credit less debit for output PPN, debit less credit for input PPN. */
export interface VatLedgerMonth {
  month: string;
  /** From journals people made: manual, cash book, recurring, imported. */
  manual: Decimal;
  /** Every journal, the manual ones included. */
  total: Decimal;
}

export interface VatManualJournal {
  id: string;
  number: string;
  date: Date;
  narration: string | null;
  amount: Decimal;
}

interface Bounds { gte: Date; lt: Date }

/** Opening balances and the year-end close are not PPN of the period. */
const NOT_OF_THE_PERIOD = ['OPENING', 'FY_CLOSE'] as const;

/**
 * A journal a person made. One without a source is from before sources were stored: a document's number starts with
 * its letters (JV-SI-...), a manual one with its month (services/ledger/journalSource.ts).
 */
const manualSql = Prisma.sql`(je.source_type::text IN (${Prisma.join([...MENU_CANCELLABLE_SOURCES])})
  OR (je.source_type IS NULL AND je.entry_number !~ '^JV-[A-Z]'))`;

/**
 * The accounts mapped to the role now, then those it was moved away from: documents from before the move stay on them.
 * An account that has another role today is left out, since what it holds is not PPN.
 */
export async function vatAccounts(db: Db, side: VatSide): Promise<{ mapped: VatAccount[]; all: VatAccount[] }> {
  const role = VAT_ROLES[side];
  const [mappings, moves] = [await db.systemAccountMapping.findMany({ select: { role: true, accountId: true }, orderBy: { sortOrder: 'asc' } }), await loadFormerRoleMoves(db)];
  const now = mappings.filter((m) => m.role === role).map((m) => m.accountId);
  const taken = new Set(mappings.map((m) => m.accountId));
  const former = moves.filter((m) => m.role === role && !taken.has(m.accountId)).map((m) => m.accountId);
  const ids = [...new Set([...now, ...former])];
  const found = new Map((await db.account.findMany({ where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true } })).map((a) => [a.id, a]));
  const list = (of: readonly string[]) => of.flatMap((id) => found.get(id) ?? []);
  return { mapped: list(now), all: list(ids) };
}

const netsOf = (accounts: readonly VatAccount[], bounds: Bounds) =>
  documentNetsSql(bounds, { accountIds: accounts.map((a) => a.id), excludeSourceTypes: NOT_OF_THE_PERIOD });

/** nets are debit less credit. */
const signed = (side: VatSide, net: Decimal): Decimal => (side === 'output' ? net.negated() : net);

/** Per month with a movement, oldest first. Ledger rows without a journal count in `firstMonth`, so the check still sees them. */
export async function vatLedgerMonths(db: Db, side: VatSide, accounts: readonly VatAccount[], bounds: Bounds, firstMonth: string): Promise<VatLedgerMonth[]> {
  if (accounts.length === 0) return [];
  const rows = await db.$queryRaw<{ month: string; manual: Decimal; total: Decimal }[]>`
    SELECT COALESCE(to_char(${sqlBusinessTs(Prisma.sql`je.date`)}, 'YYYY-MM'), ${firstMonth}) AS month,
           COALESCE(SUM(doc.net) FILTER (WHERE ${manualSql}), 0) AS manual, SUM(doc.net) AS total
      FROM (${netsOf(accounts, bounds)}) doc
      LEFT JOIN journal_entries je ON doc.reference_type = 'JournalEntry' AND je.id = doc.reference_id
     GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => ({ month: r.month, manual: signed(side, r.manual), total: signed(side, r.total) }));
}

/** The manual journals behind `manual`, oldest first. */
export async function vatManualJournals(db: Db, side: VatSide, accounts: readonly VatAccount[], bounds: Bounds): Promise<VatManualJournal[]> {
  if (accounts.length === 0) return [];
  const rows = await db.$queryRaw<{ id: string; number: string; date: Date; narration: string | null; net: Decimal }[]>`
    SELECT je.id, je.entry_number AS number, je.date, je.narration, doc.net
      FROM (${netsOf(accounts, bounds)}) doc
      JOIN journal_entries je ON doc.reference_type = 'JournalEntry' AND je.id = doc.reference_id
     WHERE ${manualSql} AND doc.net <> 0
     ORDER BY je.date, je.entry_number`;
  return rows.map(({ net, ...r }) => ({ ...r, amount: signed(side, net) }));
}
