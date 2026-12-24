// Query builders of the payment and deposit sections of the read-only sales, payment and deposit
// audit (salesPaymentAudit.ts): payment-splits, allocation-history, overpayment, refund-unsourced,
// deposits and small-remainders. Same row shape and rules as
// salesPaymentAuditSql.ts. Pure: nothing here touches the database.
//
// Opening* allocations (services/ledger/partyOpeningConsumption.ts) count as allocated: they are
// the part of a payment that settled the party's opening balance.

import { Prisma } from '@prisma/client';
import { CONTROL_ACCOUNT_ROLES, TAX_ACCOUNT_ROLES } from '../ledger/accountGuard';
import { OUTSTANDING_TOLERANCE } from '../salesInvoiceStatus';
import { bday, money, ordered } from './salesPaymentAuditSql';

export interface PaymentSqlOptions {
  /** payment_allocations.is_cancelled exists (8.P2). */
  softCancel: boolean;
  /** payments.source_payment_id exists (8.F1). */
  sourceLink: boolean;
  /** Only these parties (scripts/repair/e11-overpayment-to-deposit.ts); default every party. */
  partyIds?: readonly string[];
}

/** Withheld income tax account (PPh dipotong): found by number, as the sales invoice does; it has no role yet. */
export const WITHHELD_TAX_NUMBER = '1.5.4';

const tolerance = Prisma.sql`${OUTSTANDING_TOLERANCE.toString()}::numeric`;
const roleList = (roles: readonly string[]) => Prisma.join(roles.map((r) => Prisma.sql`${r}`));
/** The account is mapped under one of the roles (system_account_mappings). */
export const mappedTo = (account: Prisma.Sql, roles: readonly string[]): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM system_account_mappings m WHERE m.account_id = ${account} AND m.role IN (${roleList(roles)}))`;

const ofParties = (o: PaymentSqlOptions, column: string): Prisma.Sql =>
  (o.partyIds ? Prisma.sql`AND ${Prisma.raw(column)} = ANY(${[...o.partyIds]}::text[])` : Prisma.empty);

/** Remainder of a live Receive/Pay: amount less its live allocations (Opening* included) and, once linked, its deposit credits (CTE `rem`). */
const remainderCte = (o: PaymentSqlOptions) => {
  const credits = o.sourceLink
    ? Prisma.sql`(SELECT COALESCE(SUM(c.amount), 0) FROM payments c
         WHERE c.source_payment_id = p.id AND c.status::text <> 'Cancelled' AND c.payment_type::text IN ('CustomerDeposit', 'VendorDeposit'))`
    : Prisma.sql`0`;
  const allocWhere = o.softCancel ? Prisma.sql`pa.payment_id = p.id AND NOT pa.is_cancelled` : Prisma.sql`pa.payment_id = p.id`;
  return Prisma.sql`rem AS (
    SELECT p.id, p.payment_number, p.date, p.payment_type::text AS type, p.party_id, p.amount,
           COALESCE(a.invoices, 0) AS invoices, COALESCE(a.opening, 0) AS opening, ${credits} AS credits,
           p.amount - COALESCE(a.invoices, 0) - COALESCE(a.opening, 0) - ${credits} AS remainder
      FROM payments p
      LEFT JOIN LATERAL (
        SELECT SUM(pa.allocated_amount) FILTER (WHERE pa.invoice_type NOT LIKE 'Opening%') AS invoices,
               SUM(pa.allocated_amount) FILTER (WHERE pa.invoice_type LIKE 'Opening%') AS opening
          FROM payment_allocations pa WHERE ${allocWhere} /* is_cancelled: allocWhere filters it once the column exists (o.softCancel) */
      ) a ON true
     WHERE p.payment_type::text IN ('Receive', 'Pay') AND p.status::text <> 'Cancelled' ${ofParties(o, 'p.party_id')}
  )`;
};

/** Refunds not linked to the payment they refund: all of them before 8.F1, those without a source after. */
const unsourced = (o: PaymentSqlOptions, alias: string) =>
  (o.sourceLink ? Prisma.sql`${Prisma.raw(alias)}.source_payment_id IS NULL` : Prisma.sql`true`);

/**
 * payment-splits: splits of live payments on a group, inactive, control (AR, AP, deposits, accrued
 * payable, inventory and item inventory accounts), tax or non-cash asset account, or a liability /
 * equity account (decision #11); the withheld tax account on a Receive is listed apart (allowed by
 * #11). And live cash payments without splits whose account is not exactly a CASH account
 * (`cash-by-prefix-only` when the number prefix rule used before E2-R19 let it through; cash is now
 * the CASH role by id, services/systemAccounts.ts getCashAccountIds).
 * Return credits and opening deposits are not cash payments and are skipped.
 */
export function paymentSplitsSql(): Prisma.Sql {
  const control = Prisma.sql`(${mappedTo(Prisma.sql`a.id`, CONTROL_ACCOUNT_ROLES)}
    OR (a."rootType"::text = 'ASSET' AND EXISTS (SELECT 1 FROM inventory_items i WHERE i.account_id = a.id)))`;
  const tax = mappedTo(Prisma.sql`a.id`, TAX_ACCOUNT_ROLES);
  const cash = mappedTo(Prisma.sql`a.id`, ['CASH']);
  const withheld = Prisma.sql`a."accountNumber" = ${WITHHELD_TAX_NUMBER}`;
  const splits = Prisma.sql`
    SELECT s.id AS key, p.payment_number AS document, p.date AS "date", pt.name AS party, s.amount::text AS amount, c.cause,
           format('%s split on %s %s (%s)', p.payment_type, a."accountNumber", a.name, a."rootType") AS detail
      FROM payment_splits s
      JOIN payments p ON p.id = s.payment_id
      JOIN accounts a ON a.id = s.account_id
      LEFT JOIN parties pt ON pt.id = p.party_id
      CROSS JOIN LATERAL (VALUES
        (CASE WHEN a."isGroup" THEN 'split-account-group' END),
        (CASE WHEN NOT a."isActive" THEN 'split-account-inactive' END),
        (CASE WHEN ${control} THEN 'split-control-account' END),
        (CASE WHEN ${tax} OR (${withheld} AND p.payment_type::text <> 'Receive') THEN 'split-tax-account' END),
        (CASE WHEN ${withheld} AND p.payment_type::text = 'Receive' THEN 'split-withheld-tax-receive' END),
        (CASE WHEN a."rootType"::text = 'ASSET' AND NOT ${cash} AND NOT ${control} AND NOT ${tax} AND NOT ${withheld} THEN 'split-asset-not-cash' END),
        (CASE WHEN a."rootType"::text IN ('LIABILITY', 'EQUITY') AND NOT ${control} AND NOT ${tax} THEN 'split-root-not-allowed' END)
      ) AS c(cause)
     WHERE p.status::text <> 'Cancelled' AND c.cause IS NOT NULL`;
  const notCash = Prisma.sql`
    SELECT p.id AS key, p.payment_number AS document, p.date AS "date", pt.name AS party, p.amount::text AS amount,
           CASE WHEN EXISTS (
             SELECT 1 FROM system_account_mappings m JOIN accounts ca ON ca.id = m.account_id
              WHERE m.role = 'CASH' AND a."accountNumber" LIKE ca."accountNumber" || '%'
           ) THEN 'cash-by-prefix-only' ELSE 'payment-account-not-cash' END AS cause,
           format('%s on %s %s, not a CASH account', p.payment_type, a."accountNumber", a.name) AS detail
      FROM payments p
      JOIN accounts a ON a.id = p.account_id
      LEFT JOIN parties pt ON pt.id = p.party_id
     WHERE p.status::text <> 'Cancelled'
       AND NOT EXISTS (SELECT 1 FROM payment_splits s WHERE s.payment_id = p.id)
       AND NOT ${cash}
       AND NOT (p.payment_type::text IN ('CustomerDeposit', 'VendorDeposit')
                AND (p.journal_entry_id IS NULL OR ${mappedTo(Prisma.sql`a.id`, ['OPENING_EQUITY', 'CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT'])}))`;
  return ordered([splits, notCash]);
}

/**
 * allocation-history: cancelled Receive/Pay without allocation rows. Before soft-cancel a cancel
 * deleted them, so a payment that once settled invoices and one that never had an allocation look
 * the same: the posting credits AR (debits AP) with the whole amount either way and nothing else
 * records the allocations. The cause says only what is known; the count is an upper bound of the
 * history lost (decision #16).
 */
export function allocationHistorySql(): Prisma.Sql {
  return ordered([Prisma.sql`
    SELECT p.id AS key, p.payment_number AS document, p.date AS "date", pt.name AS party, p.amount::text AS amount,
           'cancelled-without-allocation-rows'::text AS cause,
           format('%s cancelled%s; no allocation rows left: deleted by the cancel or never allocated (cannot be told apart)', p.payment_type,
             CASE WHEN p.cancelled_at IS NULL THEN '' ELSE ' on ' || ${bday(Prisma.sql`p.cancelled_at`)}::text END) AS detail
      FROM payments p
      LEFT JOIN parties pt ON pt.id = p.party_id
     WHERE p.payment_type::text IN ('Receive', 'Pay') AND p.status::text = 'Cancelled'
       AND NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.payment_id = p.id /* any row, is_cancelled too: history kept */)`]);
}

/**
 * overpayment: live Receive/Pay whose amount is not fully allocated (to invoices, the opening
 * balance or, once linked, a deposit credit) or is allocated above it; and party balances on the
 * wrong side of the AR (credit) or AP (debit) account.
 */
export function overpaymentSql(o: PaymentSqlOptions): Prisma.Sql {
  const payments = Prisma.sql`
    SELECT r.id AS key, r.payment_number AS document, r.date AS "date", pt.name AS party, r.remainder::text AS amount,
           CASE WHEN r.remainder > 0 THEN 'unallocated-remainder' ELSE 'allocated-above-amount' END AS cause,
           format('%s %s: invoices %s, opening %s, deposit credits %s', r.type, r.amount, r.invoices, r.opening, r.credits) AS detail
      FROM rem r LEFT JOIN parties pt ON pt.id = r.party_id
     WHERE abs(r.remainder) > ${tolerance}`;
  const side = (role: string, cause: string, sign: Prisma.Sql) => Prisma.sql`
    SELECT pt.id AS key, a."accountNumber" AS document, NULL::timestamp AS "date", pt.name AS party, ${money(sign)} AS amount,
           ${cause}::text AS cause, format('balance %s on %s %s', ${money(sign)}, a."accountNumber", a.name) AS detail
      FROM accounting_ledger_entries e
      JOIN system_account_mappings m ON m.account_id = e.account_id AND m.role = ${role}
      JOIN accounts a ON a.id = e.account_id
      JOIN parties pt ON pt.id = e.party_id
     WHERE NOT e.is_cancelled ${ofParties(o, 'e.party_id')}
     GROUP BY pt.id, pt.name, a."accountNumber", a.name
    HAVING ${sign} < 0`;
  return Prisma.sql`WITH ${remainderCte(o)} ${ordered([
    payments,
    side('AR', 'ar-credit-balance', Prisma.sql`SUM(e.debit - e.credit)`),
    side('AP', 'ap-debit-balance', Prisma.sql`SUM(e.credit - e.debit)`),
  ])}`;
}

/**
 * refund-unsourced: live refunds without a source payment; and live Receive/Pay with an
 * unallocated remainder while the same party has later unsourced refunds of the matching kind (a
 * legacy refund that reduced the source allocations in place, decision #16).
 */
export function refundUnsourcedSql(o: PaymentSqlOptions): Prisma.Sql {
  const refunds = Prisma.sql`
    SELECT f.id AS key, f.payment_number AS document, f.date AS "date", pt.name AS party, f.amount::text AS amount,
           'refund-without-source'::text AS cause, format('%s %s without a source payment', f.payment_type, f.amount) AS detail
      FROM payments f LEFT JOIN parties pt ON pt.id = f.party_id
     WHERE f.payment_type::text IN ('CustomerRefund', 'VendorRefund') AND f.status::text <> 'Cancelled' AND ${unsourced(o, 'f')} ${ofParties(o, 'f.party_id')}`;
  const inPlace = Prisma.sql`
    SELECT r.id AS key, r.payment_number AS document, r.date AS "date", pt.name AS party, r.remainder::text AS amount,
           'refund-in-place-candidate'::text AS cause,
           format('%s %s allocated %s; later refunds %s', r.type, r.amount, r.invoices + r.opening, f.numbers) AS detail
      FROM rem r
      LEFT JOIN parties pt ON pt.id = r.party_id
      JOIN LATERAL (
        SELECT string_agg(rf.payment_number || ' ' || rf.amount, ', ' ORDER BY rf.date, rf.payment_number) AS numbers
          FROM payments rf
         WHERE rf.party_id = r.party_id AND rf.status::text <> 'Cancelled' AND rf.date >= r.date AND ${unsourced(o, 'rf')}
           AND rf.payment_type::text = CASE r.type WHEN 'Receive' THEN 'CustomerRefund' ELSE 'VendorRefund' END
      ) f ON f.numbers IS NOT NULL
     WHERE r.remainder > ${tolerance}`;
  return Prisma.sql`WITH ${remainderCte(o)} ${ordered([refunds, inPlace])}`;
}

/** Deposit applications of both sides with their deposit, invoice and journal (CTE `app`). */
const applications = Prisma.sql`app AS (
  SELECT a.id, 'Customer' AS side, a.applied_at, a.applied_amount, a.journal_entry_id, dp.payment_number, dp.date AS deposit_date,
         dp.party_id, si.invoice_number, si.date AS invoice_date
    FROM customer_deposit_applications a
    JOIN payments dp ON dp.id = a.deposit_payment_id
    JOIN sales_invoices si ON si.id = a.sales_invoice_id
   WHERE NOT a.is_cancelled
  UNION ALL
  SELECT a.id, 'Supplier', a.applied_at, a.applied_amount, a.journal_entry_id, dp.payment_number, dp.date,
         dp.party_id, pi.invoice_number, pi.date
    FROM vendor_deposit_applications a
    JOIN payments dp ON dp.id = a.deposit_payment_id
    JOIN purchase_invoices pi ON pi.id = a.purchase_invoice_id
   WHERE NOT a.is_cancelled
)`;

/**
 * deposits: cancelled deposits with a refund; cancelled return credits whose return is active;
 * active applications dated before their deposit or invoice, or on another day than their journal;
 * live deposits without a journal (return credits, opening deposits and the rest of an overpaid
 * payment named apart: the journal of the source document, or of a repair, holds those); refunds made
 * as journals (8.D3a makes them payments); deposits applied and refunded above their amount; and
 * party balances on the wrong side of the deposit accounts. `purchaseReturns`: the step-7 table
 * exists, so Supplier return credits are checked too. `sourceLink`: as in PaymentSqlOptions.
 */
export function depositsSql(opts: { purchaseReturns: boolean; sourceLink: boolean }): Prisma.Sql {
  const deposit = Prisma.sql`p.payment_type::text IN ('CustomerDeposit', 'VendorDeposit')`;
  const row = (key: Prisma.Sql, amount: Prisma.Sql, cause: Prisma.Sql, detail: Prisma.Sql) =>
    Prisma.sql`SELECT ${key} AS key, p.payment_number AS document, p.date AS "date", pt.name AS party, ${amount} AS amount, ${cause} AS cause, ${detail} AS detail`;
  const refundedCancelled = Prisma.sql`
    ${row(Prisma.sql`p.id`, Prisma.sql`p.refunded_amount::text`, Prisma.sql`'cancelled-deposit-refunded'::text`,
    Prisma.sql`format('%s %s cancelled with %s refunded', p.payment_type, p.amount, p.refunded_amount)`)}
      FROM payments p LEFT JOIN parties pt ON pt.id = p.party_id
     WHERE ${deposit} AND p.status::text = 'Cancelled' AND p.refunded_amount > 0`;
  const creditCancelled = (table: string, link: string, number: string) => Prisma.sql`
    ${row(Prisma.sql`p.id`, Prisma.sql`p.amount::text`, Prisma.sql`'return-credit-cancelled-return-active'::text`,
    Prisma.sql`format('credit of return %s (%s) is cancelled', r.${Prisma.raw(number)}, r.status)`)}
      FROM ${Prisma.raw(table)} r JOIN payments p ON p.id = r.${Prisma.raw(link)} LEFT JOIN parties pt ON pt.id = p.party_id
     WHERE r.status::text <> 'Cancelled' AND p.status::text = 'Cancelled'`;
  const appRow = (cause: string, when: Prisma.Sql, detail: Prisma.Sql) => Prisma.sql`
    SELECT x.id AS key, x.payment_number AS document, x.applied_at AS "date", pt.name AS party, x.applied_amount::text AS amount,
           ${cause}::text AS cause, ${detail} AS detail
      FROM app x LEFT JOIN parties pt ON pt.id = x.party_id LEFT JOIN journal_entries je ON je.id = x.journal_entry_id
     WHERE ${when}`;
  const applied = bday(Prisma.sql`x.applied_at`);
  const noJournal = Prisma.sql`
    ${row(Prisma.sql`p.id`, Prisma.sql`p.amount::text`, Prisma.sql`CASE
        WHEN EXISTS (SELECT 1 FROM sales_returns sr WHERE sr.customer_deposit_id = p.id)${opts.purchaseReturns
    ? Prisma.sql` OR EXISTS (SELECT 1 FROM purchase_returns pr WHERE pr.vendor_deposit_id = p.id)` : Prisma.empty} THEN 'return-credit-without-journal'
        WHEN ${mappedTo(Prisma.sql`p.account_id`, ['OPENING_EQUITY'])} THEN 'opening-deposit-without-journal'${opts.sourceLink
    ? Prisma.sql` WHEN p.source_payment_id IS NOT NULL THEN 'overpayment-credit-without-journal'` : Prisma.empty}
        ELSE 'deposit-without-journal' END`, Prisma.sql`format('%s %s has no journal of its own%s', p.payment_type, p.amount, ${opts.sourceLink
    ? Prisma.sql`(SELECT ', the rest of ' || src.payment_number FROM payments src WHERE src.id = p.source_payment_id)` : Prisma.sql`''::text`})`)}
      FROM payments p LEFT JOIN parties pt ON pt.id = p.party_id
     WHERE ${deposit} AND p.status::text <> 'Cancelled' AND p.journal_entry_id IS NULL`;
  const refundJournals = Prisma.sql`
    SELECT je.id AS key, je.entry_number AS document, je.date AS "date", pt.name AS party,
           (SELECT SUM(ji.debit) FROM journal_entry_accounts ji WHERE ji.journal_entry_id = je.id)::numeric(15,2)::text AS amount,
           'refund-as-journal'::text AS cause, format('deposit refund journal of %s', COALESCE(p.payment_number, '-')) AS detail
      FROM journal_entries je
      LEFT JOIN payments p ON je.source_key = 'DEPOSIT_REFUND:' || p.id
        OR (je.source_key IS NULL AND substring(je.narration FROM '^Refund UM (?:Vendor|Pelanggan): (\\S+)') = p.payment_number)
      LEFT JOIN parties pt ON pt.id = p.party_id
     WHERE je.status::text = 'Submitted'
       AND (je.source_type::text = 'DEPOSIT_REFUND' OR je.narration ~ '^Refund UM (Vendor|Pelanggan):')`;
  const overUsed = Prisma.sql`
    ${row(Prisma.sql`p.id`, money(Prisma.sql`p.amount - COALESCE(u.applied, 0) - p.refunded_amount`), Prisma.sql`'deposit-balance-negative'::text`,
    Prisma.sql`format('%s %s: applied %s, refunded %s', p.payment_type, p.amount, COALESCE(u.applied, 0), p.refunded_amount)`)}
      FROM payments p
      LEFT JOIN parties pt ON pt.id = p.party_id
      LEFT JOIN LATERAL (
        SELECT SUM(x.applied_amount) AS applied FROM (
          SELECT applied_amount FROM customer_deposit_applications WHERE deposit_payment_id = p.id AND NOT is_cancelled
          UNION ALL SELECT applied_amount FROM vendor_deposit_applications WHERE deposit_payment_id = p.id AND NOT is_cancelled
        ) x
      ) u ON true
     WHERE ${deposit} AND p.status::text <> 'Cancelled' AND p.amount - COALESCE(u.applied, 0) - p.refunded_amount < 0`;
  const reversed = (role: string, sign: Prisma.Sql) => Prisma.sql`
    SELECT pt.id AS key, a."accountNumber" AS document, NULL::timestamp AS "date", pt.name AS party, ${money(sign)} AS amount,
           'party-deposit-balance-reversed'::text AS cause, format('balance %s on %s %s', ${money(sign)}, a."accountNumber", a.name) AS detail
      FROM accounting_ledger_entries e
      JOIN system_account_mappings m ON m.account_id = e.account_id AND m.role = ${role}
      JOIN accounts a ON a.id = e.account_id
      JOIN parties pt ON pt.id = e.party_id
     WHERE NOT e.is_cancelled
     GROUP BY pt.id, pt.name, a."accountNumber", a.name
    HAVING ${sign} < 0`;
  return Prisma.sql`WITH ${applications} ${ordered([
    refundedCancelled,
    creditCancelled('sales_returns', 'customer_deposit_id', 'return_number'),
    ...(opts.purchaseReturns ? [creditCancelled('purchase_returns', 'vendor_deposit_id', 'return_number')] : []),
    appRow('applied-before-deposit', Prisma.sql`${applied} < ${bday(Prisma.sql`x.deposit_date`)}`,
      Prisma.sql`format('%s applied %s on %s, deposit dated %s', x.side, x.invoice_number, ${applied}, ${bday(Prisma.sql`x.deposit_date`)})`),
    appRow('applied-before-invoice', Prisma.sql`${applied} < ${bday(Prisma.sql`x.invoice_date`)}`,
      Prisma.sql`format('%s applied %s on %s, invoice dated %s', x.side, x.invoice_number, ${applied}, ${bday(Prisma.sql`x.invoice_date`)})`),
    appRow('applied-at-not-journal-date', Prisma.sql`${applied} <> ${bday(Prisma.sql`je.date`)}`,
      Prisma.sql`format('%s applied %s on %s, journal %s dated %s', x.side, x.invoice_number, ${applied}, je.entry_number, ${bday(Prisma.sql`je.date`)})`),
    noJournal,
    refundJournals,
    overUsed,
    reversed('CUSTOMER_DEPOSIT', Prisma.sql`SUM(e.credit - e.debit)`),
    reversed('VENDOR_DEPOSIT', Prisma.sql`SUM(e.debit - e.credit)`),
  ])}`;
}

/** Open (not Draft, not Cancelled) invoices of a table. */
const open = Prisma.sql`d.status::text NOT IN ('Draft', 'Cancelled')`;

/** small-remainders: open sales and purchase invoices with an outstanding from 0.01 up to `max` (decision #15). */
export function smallRemaindersSql(max: number): Prisma.Sql {
  const side = (kind: string, table: string) => Prisma.sql`
    SELECT d.id AS key, d.invoice_number AS document, d.date AS "date", pt.name AS party, d.outstanding::text AS amount,
           'small-remainder'::text AS cause, format('%s %s: outstanding %s of %s', ${kind}::text, d.status, d.outstanding, d.grand_total) AS detail
      FROM ${Prisma.raw(table)} d LEFT JOIN parties pt ON pt.id = d.party_id
     WHERE ${open} AND d.outstanding >= 0.01 AND d.outstanding <= ${max}::numeric`;
  return ordered([side('Invoice', 'sales_invoices'), side('Purchase Invoice', 'purchase_invoices')]);
}
