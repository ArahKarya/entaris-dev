// Query builders of the read-only reports audit (reportsAudit.ts): cash-prefix, report-groups,
// opening-source, recon-duplicates and sales-cost. Each returns one SELECT whose columns are a
// RawAuditRow (key, document, date, who, amount, cause, detail). Pure: nothing here touches the
// database. Live journal = status other than Draft and Cancelled; live ledger row = not is_cancelled.

import { Prisma } from '@prisma/client';
import { BILLED_WHOLE, bday, money, ordered } from './salesPaymentAuditSql';
import {
  BY_ROOT, CASH_ACCOUNT_USERS, CASH_NUMBER_PREFIX, GROUPS_OF_ROOT, REPORT_GROUP_PROPOSAL, type ColumnRef,
} from './reportsAuditTypes';

const roleAccounts = (role: string) => Prisma.sql`(SELECT m.account_id FROM system_account_mappings m WHERE m.role = ${role})`;
const liveJournal = (je: string) => Prisma.sql`${Prisma.raw(je)}.status::text NOT IN ('Draft', 'Cancelled')`;

/** Rows per account in one table that points at a cash account (the table and column come from CASH_ACCOUNT_USERS). */
const usesOf = (ref: ColumnRef) => Prisma.sql`
  SELECT ${Prisma.raw(ref.column)} AS account_id, ${`${ref.table}.${ref.column}`}::text AS src, count(*) AS n
    FROM ${Prisma.raw(ref.table)} WHERE ${Prisma.raw(ref.column)} IS NOT NULL GROUP BY 1`;

/**
 * cash-prefix (open question #3): accounts not mapped to CASH whose number starts with the number
 * of a CASH account (today's isCashAccount prefix rule, services/systemAccounts.ts) or with 1.1
 * (assertCashAccount), and that the ledger or a cash document uses. Once 9.F2 matches cash by id,
 * these are refused until they are mapped. `users` = the CASH_ACCOUNT_USERS columns this database has.
 */
export function cashPrefixSql(users: readonly ColumnRef[]): Prisma.Sql {
  const known = CASH_ACCOUNT_USERS.filter((u) => users.some((h) => h.table === u.table && h.column === u.column));
  const uses = [
    Prisma.sql`SELECT account_id, 'ledger rows' AS src, count(*) AS n FROM accounting_ledger_entries WHERE NOT is_cancelled GROUP BY 1`,
    ...known.map(usesOf),
  ];
  const underCash = Prisma.sql`EXISTS (SELECT 1 FROM system_account_mappings m JOIN accounts c ON c.id = m.account_id
    WHERE m.role = 'CASH' AND left(a."accountNumber", length(c."accountNumber")) = c."accountNumber")`;
  return ordered([Prisma.sql`
    WITH used AS (${Prisma.join(uses, ' UNION ALL ')})
    SELECT a.id AS key, a."accountNumber" AS document, NULL::timestamp(3) AS "date", a.name AS who, ${money(Prisma.sql`bal.amount`)} AS amount,
           CASE WHEN ${underCash} THEN 'under-cash-account-number' ELSE 'under-1.1' END AS cause,
           format('%s%s%s account not mapped to CASH, used by %s; ledger balance %s', a."rootType", CASE WHEN a."isGroup" THEN ' group' ELSE '' END,
                  CASE WHEN a."isActive" THEN '' ELSE ' inactive' END, u.list, bal.amount) AS detail
      FROM accounts a
      CROSS JOIN LATERAL (SELECT string_agg(u.n || ' ' || u.src, ', ' ORDER BY u.src) AS list FROM used u WHERE u.account_id = a.id) u
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(e.debit - e.credit), 0) AS amount FROM accounting_ledger_entries e
                           WHERE e.account_id = a.id AND NOT e.is_cancelled) bal
     WHERE u.list IS NOT NULL AND a.id NOT IN ${roleAccounts('CASH')}
       AND (left(a."accountNumber", ${Prisma.raw(String(CASH_NUMBER_PREFIX.length))}) = ${CASH_NUMBER_PREFIX} OR ${underCash})`]);
}

/**
 * report-groups (open question #1): every account with the presentation pair it would get from the
 * seed pattern of REPORT_GROUP_PROPOSAL, from its own number (`pattern`) or the nearest parent that
 * has one (`inherited`); `unclassified` when no account up the chain has a pattern, and
 * `root-type-mismatch` when the proposed group does not fit the account's root type.
 */
export function reportGroupsSql(): Prisma.Sql {
  const proposal = Prisma.join(REPORT_GROUP_PROPOSAL.map(([n, g, c]) => Prisma.sql`(${n}, ${g}, ${c})`));
  const allowed = Prisma.join(Object.entries(GROUPS_OF_ROOT).flatMap(([root, groups]) => groups.map((g) => Prisma.sql`(${root}, ${g})`)));
  const group = Prisma.sql`CASE WHEN h.report_group <> ${BY_ROOT} THEN h.report_group
    WHEN a."rootType"::text = 'REVENUE' THEN 'OTHER_INCOME' WHEN a."rootType"::text = 'EXPENSE' THEN 'OTHER_EXPENSE' END`;
  return ordered([Prisma.sql`
    WITH RECURSIVE proposal(number, report_group, cash_flow) AS (VALUES ${proposal}),
    allowed(root, report_group) AS (VALUES ${allowed}),
    chain(account_id, at_id, depth) AS (
      SELECT a.id, a.id, 0 FROM accounts a
      UNION ALL
      SELECT c.account_id, p."parentId", c.depth + 1 FROM chain c JOIN accounts p ON p.id = c.at_id
       WHERE p."parentId" IS NOT NULL AND c.depth < 32
    ),
    hit AS (
      SELECT DISTINCT ON (c.account_id) c.account_id, c.depth, s."accountNumber" AS source, pr.report_group, pr.cash_flow
        FROM chain c JOIN accounts s ON s.id = c.at_id JOIN proposal pr ON pr.number = s."accountNumber"
       ORDER BY c.account_id, c.depth
    ),
    posted AS (SELECT account_id, count(*) AS n FROM accounting_ledger_entries WHERE NOT is_cancelled GROUP BY account_id),
    -- Columns by name: accounts has its own report_group since 9.G1, which a.* would make ambiguous.
    resolved AS (SELECT a.id, a."accountNumber", a.name, a."rootType", a."isGroup", a."isActive", h.depth, h.source, h.cash_flow, ${group} AS report_group
                   FROM accounts a LEFT JOIN hit h ON h.account_id = a.id)
    SELECT r.id AS key, r."accountNumber" AS document, NULL::timestamp(3) AS "date",
           CASE WHEN r.depth IS NULL THEN NULL ELSE COALESCE(r.report_group, '-') || ' / ' || r.cash_flow END AS who, NULL::text AS amount,
           CASE WHEN r.depth IS NULL THEN 'unclassified'
                WHEN NOT EXISTS (SELECT 1 FROM allowed x WHERE x.root = r."rootType"::text AND x.report_group = r.report_group) THEN 'root-type-mismatch'
                WHEN r.depth = 0 THEN 'pattern' ELSE 'inherited' END AS cause,
           format('%s (%s%s%s), %s active ledger row(s); %s', r.name, r."rootType", CASE WHEN r."isGroup" THEN ', group' ELSE '' END,
                  CASE WHEN r."isActive" THEN '' ELSE ', inactive' END, COALESCE(p.n, 0),
                  CASE WHEN r.depth IS NULL THEN 'no account up the parent chain has a seed pattern'
                       WHEN r.depth = 0 THEN 'seed pattern of its own number' ELSE 'inherited from ' || r.source END) AS detail
      FROM resolved r LEFT JOIN posted p ON p.account_id = r.id`]);
}

/**
 * opening-source (open question #11): live journals tagged OPENING (with whether they touch a CASH
 * account); live journals that look like an opening balance but are not tagged (number OB-,
 * narration "Saldo awal", or a line on the OPENING_EQUITY account), which 9.K1 would count as cash
 * flows; and opening deposit payments (on the OPENING_EQUITY account), tagged or not.
 */
export function openingSourceSql(): Prisma.Sql {
  const journals = Prisma.sql`
    SELECT j.id AS key, j.entry_number AS document, j.date AS "date", NULL::text AS who, ${money(Prisma.sql`j.total`)} AS amount,
           CASE WHEN j.source = 'OPENING' THEN 'opening-journal' ELSE 'opening-untagged' END AS cause,
           format('source %s; touches cash: %s; matched by: %s; narration: %s', COALESCE(j.source, 'none'), CASE WHEN j.on_cash THEN 'yes' ELSE 'no' END,
                  concat_ws(', ', CASE WHEN j.source = 'OPENING' THEN 'OPENING tag' END, CASE WHEN j.entry_number LIKE 'OB-%' THEN 'OB- number' END,
                            CASE WHEN j.narration ILIKE 'saldo awal%' THEN 'saldo awal narration' END,
                            CASE WHEN j.on_equity THEN 'opening equity line' END),
                  COALESCE(j.narration, '-')) AS detail
      FROM (
        SELECT je.id, je.entry_number, je.date, je.narration, je.source_type::text AS source, SUM(ji.debit) AS total,
               bool_or(ji.account_id IN ${roleAccounts('CASH')}) AS on_cash, bool_or(ji.account_id IN ${roleAccounts('OPENING_EQUITY')}) AS on_equity
          FROM journal_entries je JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
         WHERE ${liveJournal('je')}
         GROUP BY je.id
      ) j
     WHERE j.source = 'OPENING' OR j.entry_number LIKE 'OB-%' OR j.narration ILIKE 'saldo awal%' OR j.on_equity`;
  const payments = Prisma.sql`
    SELECT p.id AS key, p.payment_number AS document, p.date AS "date", pt.name AS who, ${money(Prisma.sql`p.amount`)} AS amount,
           CASE WHEN je.source_type::text = 'OPENING' THEN 'opening-payment' ELSE 'opening-payment-untagged' END AS cause,
           format('%s on the opening equity account, journal %s (source %s)', p.payment_type, COALESCE(je.entry_number, 'none'),
                  COALESCE(je.source_type::text, 'none')) AS detail
      FROM payments p
      LEFT JOIN parties pt ON pt.id = p.party_id
      LEFT JOIN journal_entries je ON je.id = p.journal_entry_id
     WHERE p.status::text <> 'Cancelled' AND p.account_id IN ${roleAccounts('OPENING_EQUITY')}`;
  return ordered([journals, payments]);
}

/**
 * recon-duplicates (open question #8): ledger rows matched in more than one reconciliation (the
 * unique index of 9.B1 fails while any is left); Completed reconciliations whose statement balance
 * differs from the stored book balance, or from the ledger balance at the statement day. The
 * amount is statement - stored book balance, or (when those agree) statement - ledger at that day.
 */
export function reconDuplicatesSql(): Prisma.Sql {
  const duplicates = Prisma.sql`
    SELECT e.id AS key, a."accountNumber" AS document, e.date AS "date", a.name AS who, ${money(Prisma.sql`e.debit - e.credit`)} AS amount,
           'matched-in-several' AS cause,
           format('ledger row of %s matched in %s reconciliations: %s', COALESCE(e.reference_type, '-'), count(*),
                  string_agg(${bday(Prisma.sql`r.statement_date`)}::text || ' ' || r.status, ', ' ORDER BY r.statement_date, r.id)) AS detail
      FROM bank_reconciliation_items i
      JOIN bank_reconciliations r ON r.id = i.reconciliation_id
      JOIN accounting_ledger_entries e ON e.id = i.ledger_entry_id
      JOIN accounts a ON a.id = e.account_id
     WHERE i.is_matched AND i.ledger_entry_id IS NOT NULL
     GROUP BY e.id, a."accountNumber", a.name
    HAVING count(*) > 1`;
  const completed = Prisma.sql`
    SELECT r.id AS key, a."accountNumber" AS document, r.statement_date AS "date", a.name AS who,
           ${money(Prisma.sql`CASE WHEN r.statement_balance <> r.book_balance THEN r.statement_balance - r.book_balance
                                   ELSE r.statement_balance - g.amount END`)} AS amount,
           CASE WHEN r.statement_balance <> r.book_balance THEN 'completed-with-difference' ELSE 'completed-book-not-as-of' END AS cause,
           format('statement %s, stored book balance %s, ledger balance at the statement day %s', r.statement_balance, r.book_balance, g.amount) AS detail
      FROM bank_reconciliations r
      JOIN accounts a ON a.id = r.account_id
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(e.debit - e.credit), 0) AS amount FROM accounting_ledger_entries e
                           WHERE e.account_id = r.account_id AND NOT e.is_cancelled
                             AND ${bday(Prisma.sql`e.date`)} <= ${bday(Prisma.sql`r.statement_date`)}) g
     WHERE r.status = 'Completed' AND (r.statement_balance <> r.book_balance OR r.statement_balance <> g.amount)`;
  return ordered([duplicates, completed]);
}

/**
 * sales-cost (open question #7), per live sales invoice and inventory item: no active stock-out
 * (the Surat Jalan line's movement, or the invoice's own legacy Out movement); lines without
 * unit_cost_loaded (the backfill 9.H1 does not do: it reads the movement); and loaded cost
 * (qty x unit_cost_loaded) differing from the posted movement value (-value_delta). An invoice that
 * bills a part of a note line carries that part of its movement, at most all of it; an old Invoice that billed its
 * note whole carries the whole movement, so billing more than was delivered still shows as a difference.
 */
export function salesCostSql(): Prisma.Sql {
  return ordered([Prisma.sql`
    WITH line AS (
      SELECT si.id AS invoice_id, si.invoice_number, si.date, si.party_id, sii.inventory_item_id AS item_id, SUM(sii.quantity) AS qty,
             ROUND(SUM(sii.quantity * sii.unit_cost_loaded), 2) AS loaded, count(*) FILTER (WHERE sii.unit_cost_loaded IS NULL) AS missing
        FROM sales_invoice_items sii JOIN sales_invoices si ON si.id = sii.sales_invoice_id
       WHERE si.status::text NOT IN ('Draft', 'Cancelled') AND sii.inventory_item_id IS NOT NULL
       GROUP BY si.id, sii.inventory_item_id
    ),
    owned AS (
      SELECT sii.sales_invoice_id AS invoice_id, sii.inventory_item_id AS item_id, doi.stock_movement_id AS movement_id,
             CASE WHEN bool_or(${BILLED_WHOLE}) THEN 1 ELSE LEAST(SUM(sii.quantity / NULLIF(doi.quantity, 0)), 1) END AS part
        FROM sales_invoice_items sii
        JOIN delivery_order_items doi ON doi.id = sii.delivery_order_item_id
        JOIN delivery_orders dn ON dn.id = doi.delivery_order_id
        JOIN stock_movements dm ON dm.id = doi.stock_movement_id AND dm.reference_type <> 'SalesInvoice'
       WHERE sii.inventory_item_id IS NOT NULL
       GROUP BY 1, 2, 3
      UNION ALL
      SELECT sm.reference_id, sm.item_id, sm.id, 1 FROM stock_movements sm
       WHERE sm.reference_type = 'SalesInvoice' AND sm.movement_type::text = 'Out'
    ),
    moved AS (
      SELECT x.invoice_id, x.item_id, ROUND(SUM(-sm.value_delta * x.part), 2) AS value, count(*) AS n
        FROM owned x
        JOIN stock_movements sm ON sm.id = x.movement_id AND NOT sm.is_cancelled
       GROUP BY x.invoice_id, x.item_id
    )
    SELECT l.invoice_id || ':' || l.item_id AS key, l.invoice_number AS document, l.date AS "date", ii.name AS who,
           ${money(Prisma.sql`CASE WHEN m.n IS NULL THEN NULL WHEN l.missing > 0 THEN m.value ELSE l.loaded - m.value END`)} AS amount,
           CASE WHEN m.n IS NULL THEN 'line-without-movement' WHEN l.missing > 0 THEN 'unit-cost-missing' ELSE 'unit-cost-differs' END AS cause,
           format('%s: qty %s, loaded cost %s, posted movement value %s (%s movement(s))', COALESCE(pt.name, '-'), l.qty,
                  COALESCE(l.loaded::text, 'missing'), COALESCE(m.value::text, 'none'), COALESCE(m.n, 0)) AS detail
      FROM line l
      JOIN inventory_items ii ON ii.id = l.item_id
      LEFT JOIN parties pt ON pt.id = l.party_id
      LEFT JOIN moved m ON m.invoice_id = l.invoice_id AND m.item_id = l.item_id
     WHERE m.n IS NULL OR l.missing > 0 OR abs(l.loaded - m.value) > GREATEST(0.01, l.qty * 0.000001)`]);
}
