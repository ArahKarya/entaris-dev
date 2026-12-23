// Query builders of the guarantees, advances, payment-requests and register-accounts sections of the
// read-only registers audit (registersAudit.ts). Each returns one SELECT whose columns are a
// RawAuditRow (key, document, date, who, amount, cause, detail), except the *RegisterSql ones, which
// return the register per account for registerVsGl. Pure: nothing here touches the database.

import { Prisma } from '@prisma/client';
import { TXN_TYPES, isAdvanceType } from '../../utils/cashBookRules';
import { APPROVAL_STATUSES, PR_KINDS, isAdvanceKind } from '../paymentRequestRules';
import { OUTSTANDING_SETTLEMENT_STATUSES } from '../paymentRequestSettlementRules';
import { bday, money, ordered } from './salesPaymentAuditSql';
import {
  DUPLICATE_BILL_DAYS, DUPLICATE_BILL_TOLERANCE, REGISTER_ROLES, liveJournal, reclassFrom, roleAccountsSql, roleIn,
} from './registersAuditTypes';

const ADVANCE_KINDS = PR_KINDS.filter(isAdvanceKind);
const ADVANCE_TYPES = TXN_TYPES.filter(isAdvanceType);
const day = (col: string) => bday(Prisma.raw(col));
const month = (d: Prisma.Sql) => Prisma.sql`date_trunc('month', ${d})`;
const year = (d: Prisma.Sql) => Prisma.sql`date_trunc('year', ${d})`;

/** Settlements of guarantee g that are not cancelled, summed (up to `until` when given). */
const settledSum = (until?: string) => Prisma.sql`(SELECT COALESCE(SUM(s.return_amount + s.forfeit_amount), 0) FROM project_guarantee_settlements s
  WHERE s.guarantee_id = g.id AND NOT s.is_cancelled ${until ? Prisma.sql`AND ${day('s.date')} <= ${until}::date` : Prisma.empty})`;
const debitedAccount = Prisma.sql`(SELECT ji.account_id FROM journal_entry_accounts ji WHERE ji.journal_entry_id = g.journal_entry_id AND ji.debit > 0
  ORDER BY ji.debit DESC, ji.id LIMIT 1)`;
/** The account the deposit journal of guarantee g debited; an opening guarantee has no journal, its account is stored. */
const depositAccount = (opening: boolean) =>
  (opening ? Prisma.sql`(CASE WHEN g.is_opening THEN g.guarantee_account_id ELSE ${debitedAccount} END)` : debitedAccount);

/**
 * guarantees (E8-R7, E8-R8): completed ones with a remainder, settlements above the amount,
 * settlements dated before the deposit, and deposits on an account that is not PROJECT_GUARANTEE
 * now, with the reclass journals that moved that account's balance.
 */
export function guaranteesSql(opening = false): Prisma.Sql {
  const amounts = Prisma.sql`
    SELECT g.id AS key, g.guarantee_number AS document, g.date AS "date", p.name AS who, ${money(Prisma.sql`g.amount - st.amount`)} AS amount,
           CASE WHEN st.amount > g.amount THEN 'settled-above-amount' ELSE 'completed-with-remainder' END AS cause,
           format('%s: deposit %s, settled %s', g.status, g.amount, st.amount) AS detail
      FROM project_guarantees g JOIN parties p ON p.id = g.party_id CROSS JOIN LATERAL (SELECT ${settledSum()} AS amount) st
     WHERE g.status <> 'Dibatalkan' AND (st.amount > g.amount OR (g.status = 'Selesai' AND st.amount < g.amount))`;
  const early = Prisma.sql`
    SELECT s.id AS key, g.guarantee_number AS document, s.date AS "date", p.name AS who, ${money(Prisma.sql`s.return_amount + s.forfeit_amount`)} AS amount,
           'settled-before-deposit' AS cause, format('settled %s, deposited %s', ${day('s.date')}, ${day('g.date')}) AS detail
      FROM project_guarantee_settlements s JOIN project_guarantees g ON g.id = s.guarantee_id JOIN parties p ON p.id = g.party_id
     WHERE NOT s.is_cancelled AND g.status <> 'Dibatalkan' AND ${day('s.date')} < ${day('g.date')}`;
  const moved = Prisma.sql`
    SELECT g.id AS key, g.guarantee_number AS document, g.date AS "date", p.name AS who, ${money(Prisma.sql`g.amount - ${settledSum()}`)} AS amount,
           'deposit-account-not-mapped-now' AS cause,
           format('%s: deposited on %s %s; reclass journals from that account: %s', g.status, a."accountNumber", a.name,
             COALESCE((SELECT string_agg(rj.entry_number || ' (' || ${day('rj.date')} || ')', ', ' ORDER BY rj.created_at, rj.id)
                         FROM journal_entries rj WHERE ${reclassFrom('rj', 'PROJECT_GUARANTEE', Prisma.sql`a.id`)}), 'none')) AS detail
      FROM project_guarantees g JOIN parties p ON p.id = g.party_id JOIN accounts a ON a.id = ${depositAccount(opening)}
     WHERE g.status <> 'Dibatalkan'
       AND NOT EXISTS (SELECT 1 FROM system_account_mappings m WHERE m.role = 'PROJECT_GUARANTEE' AND m.account_id = a.id)`;
  return ordered([amounts, early, moved]);
}

/**
 * Remainder of the guarantees as of `today` per deposit account (the account mapped now when the deposit
 * has no journal). With `opening` (the columns of 10.J2), one registered without a journal counts from
 * opening_as_of, the day the ledger carries it from.
 */
export function guaranteeRegisterSql(today: string, opening = false): Prisma.Sql {
  const from = opening ? Prisma.sql`COALESCE(CASE WHEN g.is_opening THEN g.opening_as_of END, ${day('g.date')})` : day('g.date');
  return Prisma.sql`
    SELECT COALESCE(${depositAccount(opening)}, (SELECT MIN(m.account_id) FROM system_account_mappings m WHERE m.role = 'PROJECT_GUARANTEE')) AS "accountId",
           SUM(g.amount - ${settledSum(today)})::text AS amount, '0' AS disposed
      FROM project_guarantees g WHERE g.status <> 'Dibatalkan' AND ${from} <= ${today}::date GROUP BY 1`;
}

/** Journals of the advance module: payment and settlement of advance requests, cash book advance rows. */
const advanceJournals = (requestJournals: boolean) => Prisma.sql`
  SELECT pr.journal_entry_id AS id FROM payment_requests pr JOIN payment_request_types t ON t.id = pr.type_id WHERE ${roleIn('t.kind', ADVANCE_KINDS)}
  UNION SELECT pr.settlement_journal_id FROM payment_requests pr
  ${requestJournals ? Prisma.sql`UNION SELECT rj.journal_entry_id FROM payment_request_journals rj` : Prisma.empty}
  UNION SELECT r.journal_entry_id FROM cash_book_draft_rows r WHERE ${roleIn('r.txn_type', ADVANCE_TYPES)}`;

/**
 * Net debit of the advance journals per account that holds or held EMPLOYEE_ADVANCE, as of `today`, and,
 * with `openings` (the table of 10.E2b), the opening balances per employee: in the ledger without a journal.
 */
export function advanceRegisterSql(today: string, requestJournals: boolean, openings = false): Prisma.Sql {
  const roleAccounts = Prisma.sql`(SELECT ra.account_id FROM (${roleAccountsSql(['EMPLOYEE_ADVANCE'])}) ra)`;
  const opening = Prisma.sql`UNION ALL
    SELECT eo.account_id, eo.amount FROM employee_advance_openings eo WHERE eo.cancelled_at IS NULL AND eo.as_of <= ${today}::date`;
  return Prisma.sql`
    SELECT x.account_id AS "accountId", SUM(x.amount)::text AS amount, '0' AS disposed FROM (
    SELECT ji.account_id, ji.debit - ji.credit AS amount
      FROM (${advanceJournals(requestJournals)}) j
      JOIN journal_entries je ON je.id = j.id AND ${liveJournal('je')} AND ${day('je.date')} <= ${today}::date
      JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
     ${openings ? opening : Prisma.empty}
    ) x WHERE x.account_id IN ${roleAccounts} GROUP BY 1`;
}

/**
 * advances (E8-R11, open questions #15 and #25): paid advance requests without a settlement
 * status (missing from the advance list); settlements that credit an account whose balance a
 * reclass had already moved; and the cash book advance rows still in the books, per description.
 */
export function advancesSql(): Prisma.Sql {
  const noStatus = Prisma.sql`
    SELECT pr.id AS key, pr.number AS document, pr.payment_date AS "date", pr.payee_name AS who, ${money(Prisma.sql`pr.total_amount`)} AS amount,
           'paid-without-settlement-status' AS cause,
           format('%s request (type %s, settlement %s) paid by %s', t.kind, t.code, CASE WHEN t.requires_settlement THEN 'required' ELSE 'not required' END,
                  COALESCE(je.entry_number, 'no journal')) AS detail
      FROM payment_requests pr
      JOIN payment_request_types t ON t.id = pr.type_id
      LEFT JOIN journal_entries je ON je.id = pr.journal_entry_id
     WHERE pr.status = 'PAID' AND pr.settlement_status IS NULL AND ${roleIn('t.kind', ADVANCE_KINDS)}`;
  const formerAccount = Prisma.sql`
    SELECT pr.id AS key, pr.number AS document, je.date AS "date", pr.payee_name AS who, ${money(Prisma.sql`SUM(ji.credit)`)} AS amount,
           'settled-on-former-account' AS cause,
           format('settlement %s credits %s %s, whose balance %s had already moved', je.entry_number, a."accountNumber", a.name, mv.numbers) AS detail
      FROM payment_requests pr
      JOIN journal_entries je ON je.id = pr.settlement_journal_id AND ${liveJournal('je')}
      JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id AND ji.credit > 0
      JOIN accounts a ON a.id = ji.account_id
      CROSS JOIN LATERAL (SELECT string_agg(rj.entry_number, ', ' ORDER BY rj.created_at, rj.id) AS numbers FROM journal_entries rj
                           WHERE ${reclassFrom('rj', 'EMPLOYEE_ADVANCE', Prisma.sql`a.id`)} AND rj.created_at < je.created_at
                             AND rj.created_at > (SELECT pj.created_at FROM journal_entries pj WHERE pj.id = pr.journal_entry_id)) mv
     WHERE mv.numbers IS NOT NULL
     GROUP BY pr.id, je.id, a.id, mv.numbers`;
  const signedAmount = Prisma.sql`CASE WHEN r.txn_type = 'uang_muka' THEN r.amount ELSE -r.amount END`;
  const cashBook = Prisma.sql`
    SELECT lower(btrim(r.description)) AS key, string_agg(DISTINCT d.draft_number, ', ') AS document, MAX(r.row_date) AS "date", MIN(btrim(r.description)) AS who,
           ${money(Prisma.sql`SUM(${signedAmount})`)} AS amount, 'cash-book-advance' AS cause,
           format('%s advance row(s), %s returned row(s), first %s', count(*) FILTER (WHERE r.txn_type = 'uang_muka'),
                  count(*) FILTER (WHERE r.txn_type <> 'uang_muka'), MIN(${day('r.row_date')})) AS detail
      FROM cash_book_draft_rows r
      JOIN cash_book_drafts d ON d.id = r.draft_id
      JOIN journal_entries je ON je.id = r.journal_entry_id AND ${liveJournal('je')}
     WHERE ${roleIn('r.txn_type', ADVANCE_TYPES)}
     GROUP BY lower(btrim(r.description))`;
  return ordered([noStatus, formerAccount, cashBook]);
}

/** One row per request and cause for lines whose expense month is not the month of `postedDay`. */
const expenseMonths = (label: string, lines: Prisma.Sql, postedDay: Prisma.Sql, where: Prisma.Sql) => {
  const spent = day('l.expense_date');
  return Prisma.sql`
    SELECT pr.id AS key, pr.number AS document, ${postedDay} AS "date", pr.payee_name AS who, ${money(Prisma.sql`SUM(l.amount)`)} AS amount, c.cause,
           format('%s: %s line(s) spent %s .. %s, booked %s', t.kind, count(*), MIN(${spent}), MAX(${spent}), ${bday(postedDay)}) AS detail
      FROM payment_requests pr
      JOIN payment_request_types t ON t.id = pr.type_id
      JOIN ${lines} l ON l.payment_request_id = pr.id
      CROSS JOIN LATERAL (SELECT CASE WHEN ${year(spent)} <> ${year(bday(postedDay))} THEN ${`${label}-year-differs`}::text
                                      WHEN ${month(spent)} <> ${month(bday(postedDay))} THEN ${`${label}-month-differs`}::text END AS cause) c
     WHERE pr.status = 'PAID' AND c.cause IS NOT NULL AND ${where}
     GROUP BY pr.id, t.kind, c.cause`;
};

/**
 * payment-requests (E8-R9, E8-R10, open questions #11, #12, #16): requests and settlements under
 * way per status; paid requests and posted settlements with an expense date in another month or
 * year than the journal; and vendor bills that look like another request or a purchase invoice of
 * the same vendor (amount within 1%, day within 60 days).
 */
export function paymentRequestsSql(): Prisma.Sql {
  const status = (cause: string, column: string, where: Prisma.Sql) => Prisma.sql`
    SELECT ${Prisma.raw(column)} || ':' || t.kind AS key, ${Prisma.raw(column)} AS document, NULL::timestamp(3) AS "date", t.kind AS who,
           ${money(Prisma.sql`SUM(pr.total_amount)`)} AS amount, ${cause}::text AS cause, format('%s request(s)', count(*)) AS detail
      FROM payment_requests pr JOIN payment_request_types t ON t.id = pr.type_id WHERE ${where} GROUP BY ${Prisma.raw(column)}, t.kind`;
  const bill = Prisma.sql`
    SELECT pr.id, pr.number, pr.status, pr.party_id, lower(btrim(pr.payee_name)) AS payee, pr.payee_name, pr.total_amount AS amount, pr.created_at,
           COALESCE((SELECT MIN(l.expense_date) FROM payment_request_lines l WHERE l.payment_request_id = pr.id), pr.submitted_at, pr.created_at) AS "date"
      FROM payment_requests pr JOIN payment_request_types t ON t.id = pr.type_id
     WHERE (pr.payee_kind = 'VENDOR' OR t.kind = 'VENDOR_PAYMENT') AND pr.status NOT IN ('DRAFT', 'REJECTED', 'CANCELLED')`;
  const near = (amount: Prisma.Sql, date: Prisma.Sql) => Prisma.sql`abs(b.amount - ${amount}) <= ${DUPLICATE_BILL_TOLERANCE}::numeric * GREATEST(b.amount, ${amount})
    AND abs(${day('b.date')} - ${bday(date)}) <= ${DUPLICATE_BILL_DAYS}::int`;
  const twins = Prisma.sql`
    SELECT b.id || ':' || o.id AS key, b.number AS document, b."date", b.payee_name AS who, ${money(Prisma.sql`b.amount`)} AS amount,
           'duplicate-bill-candidate' AS cause, format('%s, like %s (%s) of %s for %s', b.status, o.number, o.status, ${day('o.date')}, o.amount) AS detail
      FROM bill b JOIN bill o ON (o.created_at, o.id) < (b.created_at, b.id)
       AND (o.party_id = b.party_id OR ((o.party_id IS NULL OR b.party_id IS NULL) AND o.payee = b.payee))
     WHERE ${near(Prisma.sql`o.amount`, Prisma.sql`o."date"`)}`;
  const invoices = Prisma.sql`
    SELECT b.id || ':' || pi.id, b.number, b."date", b.payee_name, ${money(Prisma.sql`b.amount`)}, 'matches-purchase-invoice',
           format('%s, like %s (%s) of %s for %s, outstanding %s', b.status, pi.invoice_number, pi.status, ${day('pi.date')}, pi.grand_total, pi.outstanding)
      FROM bill b JOIN purchase_invoices pi ON pi.party_id = b.party_id AND pi.status::text NOT IN ('Draft', 'Cancelled')
     WHERE ${near(Prisma.sql`pi.grand_total`, Prisma.sql`pi.date`)}`;
  return ordered([
    status('request-in-progress', 'pr.status', roleIn('pr.status', [...APPROVAL_STATUSES, 'REVISION', 'APPROVED'])),
    status('settlement-in-progress', 'pr.settlement_status', Prisma.sql`pr.status = 'PAID' AND ${roleIn('pr.settlement_status', OUTSTANDING_SETTLEMENT_STATUSES)}`),
    expenseMonths('expense', Prisma.sql`payment_request_lines`, Prisma.sql`pr.payment_date`, Prisma.sql`NOT ${roleIn('t.kind', ADVANCE_KINDS)}`),
    expenseMonths('settlement', Prisma.sql`payment_request_settlement_lines`, Prisma.sql`pr.settlement_date`, Prisma.sql`pr.settlement_status = 'SETTLED'`),
    Prisma.sql`SELECT * FROM (WITH bill AS (${bill}) ${twins} UNION ALL ${invoices}) v`,
  ]);
}

/** Accounts with a register: the register roles (mapped or left by a move) and the accounts the asset register uses. */
export const registerAccountsSql = Prisma.sql`
  SELECT x.account_id, string_agg(DISTINCT x.role, '/') AS roles FROM (
    ${roleAccountsSql(REGISTER_ROLES)}
    UNION SELECT fa.asset_account_id, 'FIXED_ASSET' FROM fixed_assets fa
    UNION SELECT fa.accumulated_dep_account_id, 'ACCUM_DEPRECIATION' FROM fixed_assets fa WHERE fa.accumulated_dep_account_id IS NOT NULL
  ) x GROUP BY x.account_id`;

/**
 * register-accounts (open question #14): free postings on register accounts dated in the last 12
 * months, one row per user, account and way in: journals made by hand, imported or from a
 * template, cash book rows (the advance rows, whose account the server sets, apart) and manual
 * stock movements. Says whether the user's role holds journal.control. Journals without a source
 * (older than source tagging) are left out: the guarantee journals look the same.
 */
export function registerAccountsUseSql(today: string): Prisma.Sql {
  const recent = (col: string) => Prisma.sql`${day(col)} > (${today}::date - interval '12 months') AND ${day(col)} <= ${today}::date`;
  return ordered([Prisma.sql`SELECT * FROM (
    WITH reg AS (${registerAccountsSql}),
    line AS (
      SELECT ji.account_id, je.created_by AS user_id, je.date, je.entry_number AS number, ji.debit, ji.credit,
             CASE je.source_type::text WHEN 'MANUAL' THEN 'manual-journal' WHEN 'IMPORT' THEN 'journal-import' WHEN 'RECURRING' THEN 'recurring-template'
               ELSE CASE WHEN EXISTS (SELECT 1 FROM cash_book_draft_rows r WHERE r.journal_entry_id = je.id AND ${roleIn('r.txn_type', ADVANCE_TYPES)})
                 THEN 'cash-book-advance-row' ELSE 'cash-book' END END AS cause
        FROM journal_entries je JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
       WHERE ${liveJournal('je')} AND je.source_type::text IN ('MANUAL', 'IMPORT', 'RECURRING', 'CASH_BOOK') AND ${recent('je.date')}
      UNION ALL
      SELECT sm.offset_account_id, sm.created_by_id, sm.date, sm.movement_number, GREATEST(-sm.value_delta, 0), GREATEST(sm.value_delta, 0), 'stock-movement'
        FROM stock_movements sm WHERE sm.offset_account_id IS NOT NULL AND NOT sm.is_cancelled AND ${recent('sm.date')}
    )
    SELECT l.user_id || ':' || a.id AS key, a."accountNumber" AS document, MAX(l.date) AS "date", u.username AS who,
           ${money(Prisma.sql`SUM(l.debit + l.credit)`)} AS amount, l.cause,
           format('%s (%s): %s line(s), debit %s, credit %s, last %s; role %s, journal.control: %s', a.name, g.roles, count(*), SUM(l.debit), SUM(l.credit),
                  (array_agg(l.number ORDER BY l.date DESC, l.number DESC))[1], u.role,
                  CASE WHEN EXISTS (SELECT 1 FROM roles ro WHERE ro.key = u.role AND (ro.is_super_admin OR EXISTS (
                    SELECT 1 FROM role_capabilities rc WHERE rc.role_id = ro.id AND rc.capability = 'journal.control'))) THEN 'yes' ELSE 'no' END) AS detail
      FROM line l
      JOIN reg g ON g.account_id = l.account_id
      JOIN accounts a ON a.id = l.account_id
      JOIN users u ON u.id = l.user_id
     GROUP BY l.user_id, u.username, u.role, a.id, g.roles, l.cause) v`]);
}
