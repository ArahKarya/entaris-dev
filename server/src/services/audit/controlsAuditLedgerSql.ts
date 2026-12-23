// Query builders of the ledger sections of the read-only controls audit (controlsAudit.ts):
// ga-vehicle, control-postings and cash-duplicates. Same row shape and rules as controlsAuditSql.ts.
// Pure: nothing here touches the database.
//
// Control accounts are the roles of accountGuard.ts (AR, AP, deposits, accrued payable, inventory)
// plus item inventory accounts; former role moves are not followed (same as the sales audit).

import { Prisma } from '@prisma/client';
import { CONTROL_ACCOUNT_ROLES, TAX_ACCOUNT_ROLES } from '../ledger/accountGuard';
import { mappedTo } from './salesPaymentAuditPaymentSql';
import { bday, money, ordered } from './salesPaymentAuditSql';

const isControl = Prisma.sql`(${mappedTo(Prisma.sql`a.id`, CONTROL_ACCOUNT_ROLES)}
  OR (a."rootType"::text = 'ASSET' AND EXISTS (SELECT 1 FROM inventory_items i WHERE i.account_id = a.id)))`;
const isTax = mappedTo(Prisma.sql`a.id`, TAX_ACCOUNT_ROLES);
const isCash = mappedTo(Prisma.sql`a.id`, ['CASH']);
const live = (je: string) => Prisma.sql`${Prisma.raw(je)}.status::text <> 'Cancelled'`;
const side = Prisma.sql`CASE WHEN ji.debit > 0 THEN 'debit' ELSE 'credit' END`;
const cashBookRow = (d: string, r: string) => Prisma.sql`${Prisma.raw(d)}.draft_number || ' #' || ${Prisma.raw(r)}.idx`;

/**
 * ga-vehicle (G-31, 8.C6): service logs billed on a purchase invoice without a journal; live direct
 * vehicle journals (no invoice) debiting a non-EXPENSE account or crediting a non-CASH account; and
 * logs whose invoice journal is cancelled while the purchase invoice is still active (the AP ledger
 * dropped, the invoice outstanding did not).
 */
export function gaVehicleSql(): Prisma.Sql {
  const piWithoutJournal = Prisma.sql`
    SELECT l.id AS key, pi.invoice_number AS document, l.tanggal AS "date", ga.name AS who, ${money(Prisma.sql`l.biaya`)} AS amount,
           'pi-log-without-journal' AS cause,
           format('service log "%s" of %s (%s) billed on %s (%s) has no journal', l.deskripsi, ga.code, l.source, pi.invoice_number, pi.status) AS detail
      FROM ga_vehicle_service_logs l
      JOIN ga_assets ga ON ga.id = l.asset_id
      JOIN purchase_invoices pi ON pi.id = l.purchase_invoice_id
     WHERE l.journal_entry_id IS NULL`;
  const directLines = Prisma.sql`
    SELECT ji.id AS key, je.entry_number AS document, je.date AS "date", ga.name AS who, ${money(Prisma.sql`ji.debit + ji.credit`)} AS amount, c.cause,
           format('%s on %s %s (%s), service log "%s" of %s', ${side}, a."accountNumber", a.name, a."rootType", l.deskripsi, ga.code) AS detail
      FROM ga_vehicle_service_logs l
      JOIN ga_assets ga ON ga.id = l.asset_id
      JOIN journal_entries je ON je.id = l.journal_entry_id AND ${live('je')}
      JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
      JOIN accounts a ON a.id = ji.account_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN ji.debit > 0 AND a."rootType"::text <> 'EXPENSE' THEN 'debit-not-expense' END),
        (CASE WHEN ji.credit > 0 AND NOT ${isCash} THEN 'credit-not-cash' END)
      ) AS c(cause)
     WHERE l.purchase_invoice_id IS NULL AND c.cause IS NOT NULL`;
  const cancelledInvoiceJournal = Prisma.sql`
    SELECT l.id AS key, pi.invoice_number AS document, je.date AS "date", ga.name AS who, ${money(Prisma.sql`pi.outstanding`)} AS amount,
           'pi-journal-cancelled' AS cause,
           format('journal %s of %s is cancelled while the invoice is %s with %s outstanding (service log "%s" of %s)',
                  je.entry_number, pi.invoice_number, pi.status, pi.outstanding, l.deskripsi, ga.code) AS detail
      FROM ga_vehicle_service_logs l
      JOIN ga_assets ga ON ga.id = l.asset_id
      JOIN purchase_invoices pi ON pi.id = l.purchase_invoice_id AND pi.status::text <> 'Cancelled'
      JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status::text = 'Cancelled'`;
  return ordered([piWithoutJournal, directLines, cancelledInvoiceJournal]);
}

/**
 * control-postings (decision #28, 8.C7): lines of live cash book and payment request journals (paid,
 * settlement and reimbursement accrual) on a control account, or on a tax account (allowed today for
 * journal.control holders in the cash book; listed for the accountant). `requestJournals`: the last two from
 * payment_request_journals (10.P1a), else from settlement_journal_id on an older database.
 */
export function controlPostingsSql({ requestJournals }: { requestJournals: boolean }): Prisma.Sql {
  const settlements = requestJournals
    ? Prisma.sql`SELECT payment_request_id, journal_entry_id FROM payment_request_journals`
    : Prisma.sql`SELECT id, settlement_journal_id FROM payment_requests`;
  return ordered([Prisma.sql`
    WITH jl AS (
      SELECT ji.id, ${cashBookRow('d', 'r')} AS document, je.date, je.entry_number, ji.account_id, ji.party_id, ji.debit, ji.credit,
             'cash-book' AS src
        FROM cash_book_draft_rows r
        JOIN cash_book_drafts d ON d.id = r.draft_id
        JOIN journal_entries je ON je.id = r.journal_entry_id AND ${live('je')}
        JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
      UNION ALL
      SELECT ji.id, pr.number, je.date, je.entry_number, ji.account_id, ji.party_id, ji.debit, ji.credit, 'payment-request'
        FROM payment_requests pr
        JOIN (SELECT id AS request_id, journal_entry_id FROM payment_requests UNION ALL ${settlements}) rj ON rj.request_id = pr.id
        JOIN journal_entries je ON je.id = rj.journal_entry_id AND ${live('je')}
        JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
    )
    SELECT ji.id AS key, ji.document, ji.date AS "date", pt.name AS who, ${money(Prisma.sql`ji.debit + ji.credit`)} AS amount, ji.src || c.suffix AS cause,
           format('%s on %s %s (%s), journal %s', ${side}, a."accountNumber", a.name, a."rootType", ji.entry_number) AS detail
      FROM jl ji
      JOIN accounts a ON a.id = ji.account_id
      LEFT JOIN parties pt ON pt.id = ji.party_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN ${isControl} THEN '-control-account' END),
        (CASE WHEN ${isTax} AND NOT ${isControl} THEN '-tax-account' END)
      ) AS c(suffix)
     WHERE c.suffix IS NOT NULL`]);
}

/**
 * cash-duplicates (decision #30, 8.C8): posted cash book rows whose cash line has a twin in the
 * ledger: a live entry on the same cash account, business day, side and exact amount that is not
 * the row's own journal. `matches-cash-book-row` when the twin is another cash book row's journal,
 * else `matches-ledger` (a payment, a payment request, a manual journal...).
 */
export function cashDuplicatesSql(): Prisma.Sql {
  const twinSide = Prisma.sql`CASE WHEN r.direction = 'masuk' THEN o.debit = r.amount AND o.credit = 0 ELSE o.credit = r.amount AND o.debit = 0 END`;
  return ordered([Prisma.sql`
    SELECT r.id AS key, ${cashBookRow('d', 'r')} AS document, r.row_date AS "date", NULL::text AS who, ${money(Prisma.sql`r.amount`)} AS amount,
           CASE WHEN orow.id IS NOT NULL THEN 'matches-cash-book-row' ELSE 'matches-ledger' END AS cause,
           format('%s %s on %s %s (journal %s) is also in %s', r.direction, r.amount, a."accountNumber", a.name, je.entry_number,
                  COALESCE(${cashBookRow('od', 'orow')} || ' (' || oj.entry_number || ')', oj.entry_number, op.payment_number,
                           o.reference_type || ' ' || o.reference_id)) AS detail
      FROM cash_book_draft_rows r
      JOIN cash_book_drafts d ON d.id = r.draft_id
      JOIN accounts a ON a.id = d.cash_account_id
      JOIN journal_entries je ON je.id = r.journal_entry_id AND ${live('je')}
      JOIN accounting_ledger_entries o ON o.account_id = d.cash_account_id AND NOT o.is_cancelled AND o.reference_id <> r.journal_entry_id
           AND ${bday(Prisma.sql`o.date`)} = ${bday(Prisma.sql`r.row_date`)} AND ${twinSide}
      LEFT JOIN journal_entries oj ON oj.id = o.reference_id
      LEFT JOIN payments op ON op.id = o.reference_id
      LEFT JOIN cash_book_draft_rows orow ON orow.journal_entry_id = o.reference_id
      LEFT JOIN cash_book_drafts od ON od.id = orow.draft_id`]);
}
