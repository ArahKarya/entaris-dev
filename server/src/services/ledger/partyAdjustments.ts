// The one definition of a "manual party adjustment" (E2-R4, plan §2.8): what hand-made journals
// moved on a party's subledger account outside any document. A receivable or payable built from
// documents alone loses these, so the party recalculation and the subledger checks add them from
// here and nowhere else.
//
// Source: active ledger rows (not journal items, which have drifted from the ledger, see
// utils/accountBalance.ts recalculateAccountBalances) of a Submitted journal whose source type is
// MANUAL, IMPORT or RECURRING, carrying a party, on the role's accounts including the ones the role
// held before a remap (roleAccountIds includeFormer). The cash book, documents and journals without
// a source type (legacy rows the E1 backfill has not classified) are not adjustments.

import { Prisma, type JournalSourceType } from '@prisma/client';
import { OPENING_NARRATION } from './journalSource';
import { roleAccountIds, type PartyRole } from './partyRules';

type Tx = Prisma.TransactionClient;

/** Journal sources whose party lines adjust a subledger without a document. */
export const MANUAL_ADJUSTMENT_SOURCES = ['MANUAL', 'IMPORT', 'RECURRING'] as const satisfies readonly JournalSourceType[];

/** debit = debit − credit (debit-normal account); credit = credit − debit. */
export type AdjustmentSign = 'debit' | 'credit';

/** The normal side of each party role: receivable and supplier deposit are assets, the others liabilities. */
export const ADJUSTMENT_SIGN: Readonly<Record<PartyRole, AdjustmentSign>> = {
  AR: 'debit',
  VENDOR_DEPOSIT: 'debit',
  AP: 'credit',
  CUSTOMER_DEPOSIT: 'credit',
};

// Constants, never user input; inlined so they compare against the enum columns without a cast.
const SOURCES_SQL = Prisma.raw(MANUAL_ADJUSTMENT_SOURCES.map((s) => `'${s}'`).join(', '));

const signedAmount = (sign: AdjustmentSign): Prisma.Sql => (sign === 'debit' ? Prisma.sql`ale.debit - ale.credit` : Prisma.sql`ale.credit - ale.debit`);

/** FROM and WHERE of the definition above: ledger rows `ale` of journals `je`. */
function adjustmentRows(accountIds: readonly string[], partyIds?: readonly string[], before?: Date): Prisma.Sql {
  const parties = partyIds ? Prisma.sql`AND ale.party_id IN (${Prisma.join(partyIds)})` : Prisma.empty;
  const dated = before ? Prisma.sql`AND ale.date < ${before}` : Prisma.empty;
  return Prisma.sql`
      FROM accounting_ledger_entries ale
      JOIN journal_entries je ON je.id = ale.reference_id
     WHERE ale.is_cancelled = false
       AND ale.reference_type = 'JournalEntry'
       AND je.status = 'Submitted'
       AND je.source_type IN (${SOURCES_SQL})
       AND ale.party_id IS NOT NULL
       AND ale.account_id IN (${Prisma.join(accountIds)})
       ${parties}
       ${dated}`;
}

/**
 * `SELECT party_id, amount` per party: the manual adjustment on `accountIds`, signed by `sign`.
 * `partyIds` narrows it to those parties; `before` keeps the rows dated before that instant (the
 * aging as of a date, services/reports/agingAsOf.ts). With no account (role not mapped) or an empty
 * party list it yields no rows, so it can always be joined.
 */
export function manualPartyAdjustmentSql(
  accountIds: readonly string[],
  sign: AdjustmentSign,
  partyIds?: readonly string[],
  before?: Date,
): Prisma.Sql {
  if (accountIds.length === 0 || partyIds?.length === 0) {
    return Prisma.sql`SELECT NULL::text AS party_id, 0::numeric AS amount WHERE false`;
  }
  return Prisma.sql`
    SELECT ale.party_id, SUM(${signedAmount(sign)}) AS amount
      ${adjustmentRows(accountIds, partyIds, before)}
     GROUP BY ale.party_id`;
}

/** Party id -> manual adjustment on the role's accounts (current and former), signed by the role's normal side. */
export async function manualPartyAdjustments(
  tx: Tx,
  role: PartyRole,
  partyIds?: readonly string[],
): Promise<Map<string, Prisma.Decimal>> {
  const accountIds = await roleAccountIds(tx, role, { includeFormer: true });
  const rows = await tx.$queryRaw<{ party_id: string; amount: string }[]>`
    SELECT a.party_id, a.amount::text AS amount FROM (${manualPartyAdjustmentSql(accountIds, ADJUSTMENT_SIGN[role], partyIds)}) a`;
  return new Map(rows.map((r) => [r.party_id, new Prisma.Decimal(r.amount)]));
}

export interface ManualAdjustmentJournal {
  journalId: string;
  entryNumber: string;
  date: Date;
  createdAt: Date;
  partyId: string;
  /** Signed by the role's normal side, as in manualPartyAdjustments. */
  amount: Prisma.Decimal;
}

/**
 * The journals behind manualPartyAdjustments, one row per journal and party, oldest first. A journal and
 * the active one that reverses it are both left out: together they moved nothing.
 */
export async function manualAdjustmentJournals(tx: Tx, role: PartyRole, partyIds: readonly string[]): Promise<ManualAdjustmentJournal[]> {
  const accountIds = await roleAccountIds(tx, role, { includeFormer: true });
  if (accountIds.length === 0 || partyIds.length === 0) return [];
  const rows = await tx.$queryRaw<(Omit<ManualAdjustmentJournal, 'amount'> & { amount: string })[]>`
    SELECT je.id AS "journalId", je.entry_number AS "entryNumber", je.date, je.created_at AS "createdAt", ale.party_id AS "partyId",
           SUM(${signedAmount(ADJUSTMENT_SIGN[role])})::text AS amount
      ${adjustmentRows(accountIds, partyIds)}
       AND NOT EXISTS (SELECT 1 FROM journal_entries other WHERE other.status = 'Submitted' AND (other.id = je.reversed_by_id OR other.reversed_by_id = je.id))
     GROUP BY je.id, ale.party_id
     ORDER BY je.date, je.entry_number`;
  return rows.map((r) => ({ ...r, amount: new Prisma.Decimal(r.amount) }));
}

/** `je` was written by hand, not by a document: see handMadePartyRaises for the journals without a source type. */
const HAND_MADE_SQL = Prisma.sql`(je.source_type IN (${SOURCES_SQL}, 'CASH_BOOK')
  OR (je.source_type IS NULL AND je.entry_number ~ '^JV-[0-9]' AND COALESCE(je.narration, '') !~ ${OPENING_NARRATION.source}))`;

const netSql = (role: PartyRole): Prisma.Sql => signedAmount(ADJUSTMENT_SIGN[role]);

/**
 * Party id -> what journals no document made added to the role's accounts on their normal side, gross:
 * per journal, so a journal of the same party the other way does not hide one. For a caller asking whether
 * money left the subledger by hand (services/repair/overpaymentToDeposit.ts). Wider than an adjustment: the
 * cash book too, and journals without a source type under a plain JV number: those the E1 backfill could not
 * tell from hand-made ones, while a document names its journal after itself (JV-<document>)
 * and an old opening has its narration. `adjustmentsOnly` keeps those the subledger follows (MANUAL_ADJUSTMENT_SOURCES).
 */
export async function handMadePartyRaises(
  tx: Tx, role: PartyRole, partyIds: readonly string[], { adjustmentsOnly = false } = {},
): Promise<Map<string, Prisma.Decimal>> {
  const accountIds = await roleAccountIds(tx, role, { includeFormer: true });
  if (accountIds.length === 0 || partyIds.length === 0) return new Map();
  const net = Prisma.sql`SUM(${netSql(role)})`;
  const rows = await tx.$queryRaw<{ party_id: string; amount: string }[]>`
    SELECT j.party_id, SUM(j.net)::text AS amount
      FROM (SELECT ale.party_id, ${net} AS net
              FROM accounting_ledger_entries ale
              JOIN journal_entries je ON je.id = ale.reference_id
             WHERE ale.is_cancelled = false
               AND ale.reference_type = 'JournalEntry'
               AND je.status = 'Submitted'
               AND ${adjustmentsOnly ? Prisma.sql`je.source_type IN (${SOURCES_SQL})` : HAND_MADE_SQL}
               AND ale.party_id IN (${Prisma.join(partyIds)})
               AND ale.account_id IN (${Prisma.join(accountIds)})
             GROUP BY ale.party_id, je.id
            HAVING ${net} > 0) j
     GROUP BY j.party_id`;
  return new Map(rows.map((r) => [r.party_id, new Prisma.Decimal(r.amount)]));
}

/**
 * What openings and hand-made journals added to the role's accounts without a party, on their normal side, and
 * no journal gave to a party since. Gross, as handMadePartyRaises: a receipt posted without a party takes the
 * balance down but does not say whose opening is in there.
 */
export async function partylessRaises(tx: Tx, role: PartyRole): Promise<Prisma.Decimal> {
  const accountIds = await roleAccountIds(tx, role, { includeFormer: true });
  if (accountIds.length === 0) return new Prisma.Decimal(0);
  const [{ amount }] = await tx.$queryRaw<{ amount: string }[]>`
    SELECT COALESCE(SUM(CASE WHEN j.by_hand THEN GREATEST(j.loose + LEAST(j.given, 0), 0) ELSE 0 END
                        - LEAST(GREATEST(-j.loose, 0), GREATEST(j.given, 0))), 0)::text AS amount
      FROM (SELECT COALESCE(SUM(${netSql(role)}) FILTER (WHERE ale.party_id IS NULL), 0) AS loose,
                   COALESCE(SUM(${netSql(role)}) FILTER (WHERE ale.party_id IS NOT NULL), 0) AS given,
                   (${HAND_MADE_SQL} OR je.source_type = 'OPENING'
                    OR (je.source_type IS NULL AND (je.entry_number LIKE 'OB-%' OR je.narration ~ ${OPENING_NARRATION.source}))) IS TRUE AS by_hand
              FROM accounting_ledger_entries ale
              JOIN journal_entries je ON je.id = ale.reference_id
             WHERE ale.is_cancelled = false
               AND ale.reference_type = 'JournalEntry'
               AND je.status = 'Submitted'
               AND ale.account_id IN (${Prisma.join(accountIds)})
             GROUP BY je.id) j`;
  return new Prisma.Decimal(amount);
}
