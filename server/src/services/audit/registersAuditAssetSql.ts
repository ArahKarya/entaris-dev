// Query builders of the asset sections of the read-only registers audit (registersAudit.ts):
// asset-schedule, asset-gl and depreciation-orphans. Each returns one SELECT whose columns are a
// RawAuditRow (key, document, date, who, amount, cause, detail). Pure: nothing here touches the
// database. Months are business months (WIB) of the stored instants.

import { Prisma } from '@prisma/client';
import { bday, money, ordered } from './salesPaymentAuditSql';
import { liveJournal } from './registersAuditTypes';

const monthOf = (day: Prisma.Sql) => Prisma.sql`date_trunc('month', ${day})::date`;
/** The months of a group as text, the first 12 of them. */
const monthList = (col: Prisma.Sql) => Prisma.sql`array_to_string((array_agg(to_char(${col}, 'YYYY-MM') ORDER BY ${col}))[1:12], ', ')
  || CASE WHEN count(*) > 12 THEN ', ...' ELSE '' END`;
const fyStart = bday(Prisma.sql`f.start_date`);
const fyEnd = bday(Prisma.sql`f.end_date`);
const acquired = bday(Prisma.sql`fa.acquisition_date`);

/** Which step 10 columns of fixed_assets this database has. */
export interface AssetSqlOptions {
  disposalJournal: boolean;
  /** opening_accumulated, opening_as_of and acquisition_source, one migration. */
  openingAccumulated: boolean;
  /** depreciation_start: whether the purchase month is the first month of depreciation. */
  depreciationStart: boolean;
}

const BEFORE_STEP_10: AssetSqlOptions = { disposalJournal: false, openingAccumulated: false, depreciationStart: false };
const openingOf = (o: AssetSqlOptions) => (o.openingAccumulated ? Prisma.sql`fa.opening_accumulated` : Prisma.sql`0`);
const openingDay = (o: AssetSqlOptions) => (o.openingAccumulated ? Prisma.sql`fa.opening_as_of` : Prisma.sql`NULL::date`);

/** Months between the acquisition month and the first depreciated one. */
const firstMonth = (o: AssetSqlOptions) =>
  (o.depreciationStart ? Prisma.sql`CASE WHEN fa.depreciation_start = 'PURCHASE_MONTH' THEN 0 ELSE 1 END` : Prisma.sql`1`);

/** Posted entries of one asset whose journal is in the books. */
const postedLive = Prisma.sql`depreciation_entries de JOIN journal_entries pj ON pj.id = de.journal_entry_id AND ${liveJournal('pj')} AND de.is_posted`;

/**
 * asset-schedule (E8-R2, open question #18), one row per asset and cause: months with several
 * entries, months without one and months outside the expected range (as many months as the
 * useful life, from the acquisition month or the one after it: fixed_assets.depreciation_start); a schedule that does not add up to cost - salvage - opening
 * accumulated depreciation; entries of 0; and unposted entries up to today in a closed year, without a
 * fiscal year, or in a locked month of an open year. Unposted months after a disposal are not counted.
 * An asset with an opening position starts in the first month on or after opening_as_of. How many months
 * were left is not stored, so its range ends at its last entry (a schedule cut short shows in the total);
 * months it posted itself before that day are in the ledger next to the opening figure and stay in range.
 */
export function assetScheduleSql(today: string, o: AssetSqlOptions = BEFORE_STEP_10): Prisma.Sql {
  const row = (cause: Prisma.Sql, amount: Prisma.Sql, detail: Prisma.Sql, from: Prisma.Sql, group = Prisma.empty) => Prisma.sql`
    SELECT a.id AS key, a.asset_number AS document, a.acquisition_date AS "date", a.name AS who, ${amount} AS amount, ${cause} AS cause,
           a.status || ': ' || ${detail} AS detail
      FROM asset a JOIN ${from}
     GROUP BY a.id, a.asset_number, a.acquisition_date, a.name, a.status, a.total ${group}`;
  const duplicate = row(Prisma.sql`'duplicate-month'`, money(Prisma.sql`SUM(m.amount)`),
    Prisma.sql`format('%s month(s) with several entries: %s; %s of these %s entries posted', count(*), ${monthList(Prisma.sql`m.month`)}, SUM(m.posted), SUM(m.n))`,
    Prisma.sql`(SELECT asset_id, month, SUM(amount) AS amount, count(*) AS n, count(*) FILTER (WHERE is_posted) AS posted
                  FROM entry GROUP BY asset_id, month HAVING count(*) > 1) m ON m.asset_id = a.id`);
  const missing = row(Prisma.sql`'missing-month'`, Prisma.sql`NULL::text`,
    Prisma.sql`format('%s month(s) without an entry: %s', count(*), ${monthList(Prisma.sql`x.month`)})`,
    Prisma.sql`expected x ON x.asset_id = a.id AND NOT EXISTS (SELECT 1 FROM entry e WHERE e.asset_id = a.id AND e.month = x.month)`);
  const outside = row(Prisma.sql`'month-out-of-range'`, money(Prisma.sql`SUM(m.amount)`),
    Prisma.sql`format('%s month(s) outside the useful life: %s', count(*), ${monthList(Prisma.sql`m.month`)})`,
    Prisma.sql`(SELECT asset_id, month, SUM(amount) AS amount FROM entry GROUP BY asset_id, month) m ON m.asset_id = a.id
       AND NOT EXISTS (SELECT 1 FROM expected x WHERE x.asset_id = a.id AND x.month = m.month)`);
  const total = Prisma.sql`${row(Prisma.sql`'total-differs'`, money(Prisma.sql`COALESCE(SUM(e.amount), 0) - a.total`),
    Prisma.sql`format('schedule adds up to %s, cost less salvage and opening accumulated depreciation is %s', COALESCE(SUM(e.amount), 0), a.total)`,
    Prisma.sql`LATERAL (SELECT 1) one ON true LEFT JOIN entry e ON e.asset_id = a.id`)} HAVING COALESCE(SUM(e.amount), 0) <> a.total`;
  const zero = row(Prisma.sql`'zero-amount'`, Prisma.sql`'0.00'`,
    Prisma.sql`format('%s entry(ies) of 0, %s posted', count(*), count(*) FILTER (WHERE e.is_posted))`,
    Prisma.sql`entry e ON e.asset_id = a.id AND e.amount = 0`);
  const unposted = row(Prisma.sql`e.cause`, money(Prisma.sql`SUM(e.amount)`),
    Prisma.sql`format('%s unposted entry(ies): %s', count(*), ${monthList(Prisma.sql`e.day`)})`,
    Prisma.sql`(
      SELECT e.*, CASE WHEN f.id IS NULL THEN 'unposted-without-year' WHEN f.is_closed THEN 'unposted-closed-year'
                       WHEN e.day <= (SELECT l.lock_date FROM period_lock l WHERE l.id = 1) THEN 'unposted-locked-month' END AS cause
        FROM entry e LEFT JOIN fiscal_years f ON e.day BETWEEN ${fyStart} AND ${fyEnd}
       WHERE NOT e.is_posted AND e.day <= ${today}::date
    ) e ON e.asset_id = a.id AND e.cause IS NOT NULL AND (a.disposal_date IS NULL OR e.day <= ${bday(Prisma.sql`a.disposal_date`)})`,
    Prisma.sql`, e.cause`);
  // The branches read the CTEs, so the ordering wrapper goes around the whole WITH.
  return ordered([Prisma.sql`SELECT * FROM (
    WITH asset AS (
      SELECT fa.id, fa.asset_number, fa.name, fa.status, fa.acquisition_date, fa.disposal_date, fa.useful_life_months,
             CASE WHEN fa.depreciation_method = 'none' THEN 0 ELSE fa.acquisition_cost - fa.salvage_value END - ${openingOf(o)} AS total,
             ${openingDay(o)} AS opening_day, ${firstMonth(o)} AS first_month
        FROM fixed_assets fa WHERE fa.status <> 'Cancelled'
    ),
    entry AS (
      SELECT de.id, de.fixed_asset_id AS asset_id, de.amount, de.is_posted, ${bday(Prisma.sql`de.period_date`)} AS day,
             ${monthOf(bday(Prisma.sql`de.period_date`))} AS month
        FROM depreciation_entries de
    ),
    expected AS (
      SELECT a.id AS asset_id, (${monthOf(bday(Prisma.sql`a.acquisition_date`))} + n * interval '1 month')::date AS month
        FROM asset a CROSS JOIN LATERAL generate_series(a.first_month, a.first_month + a.useful_life_months - 1) n
       WHERE a.opening_day IS NULL
      UNION
      SELECT a.id, m::date
        FROM asset a CROSS JOIN LATERAL generate_series(
          ${monthOf(Prisma.sql`(a.opening_day - 1)`)} + interval '1 month', (SELECT MAX(e.month) FROM entry e WHERE e.asset_id = a.id), interval '1 month') m
       WHERE a.opening_day IS NOT NULL
      UNION
      SELECT a.id, e.month FROM asset a JOIN entry e ON e.asset_id = a.id AND e.is_posted WHERE a.opening_day IS NOT NULL
    )
    ${Prisma.join([duplicate, missing, outside, total, zero, unposted], ' UNION ALL ')}) s`]);
}

const disposedWithoutJournal = (o: AssetSqlOptions) =>
  (o.disposalJournal ? Prisma.sql`(fa.status = 'Disposed' AND fa.disposal_journal_entry_id IS NULL)` : Prisma.sql`fa.status = 'Disposed'`);

/** First day the register counts asset fa, as recognisedOn in services/assets/assetRegisterAsOf.ts. */
const recognisedDay = (o: AssetSqlOptions) => (o.openingAccumulated
  ? Prisma.sql`CASE fa.acquisition_source
      WHEN 'OPENING' THEN COALESCE(fa.opening_as_of, ${acquired})
      WHEN 'LEGACY' THEN GREATEST(${acquired}, COALESCE((SELECT MAX(c.cutover_date) FROM company_settings c), (SELECT MIN(${fyStart}) FROM fiscal_years f)))
      ELSE COALESCE((SELECT ${bday(Prisma.sql`aj.date`)} FROM journal_entries aj WHERE aj.id = fa.acquisition_journal_entry_id), ${acquired}) END`
  : acquired);

/**
 * Cost or accumulated depreciation per account as of `today`: Active assets, and Disposed ones
 * without a disposal journal apart (no journal took them off the ledger). Accumulated = the opening
 * figure from opening_as_of on, plus posted entries whose journal is in the books and dated up to that
 * day. The same figures as findFixedAssetRegisterDiffs.
 */
export function assetRegisterSql(kind: 'COST' | 'ACCUM', today: string, o: AssetSqlOptions): Prisma.Sql {
  const posted = Prisma.sql`(SELECT COALESCE(SUM(de.amount), 0) FROM ${postedLive}
    WHERE de.fixed_asset_id = fa.id AND ${bday(Prisma.sql`pj.date`)} <= ${today}::date)`;
  const opening = o.openingAccumulated ? Prisma.sql`CASE WHEN fa.opening_as_of <= ${today}::date THEN fa.opening_accumulated ELSE 0 END` : Prisma.sql`0`;
  const [account, value] = kind === 'COST'
    ? [Prisma.sql`fa.asset_account_id`, Prisma.sql`fa.acquisition_cost`]
    : [Prisma.sql`fa.accumulated_dep_account_id`, Prisma.sql`${opening} + ${posted}`];
  return Prisma.sql`
    SELECT ${account} AS "accountId", COALESCE(SUM(${value}) FILTER (WHERE fa.status = 'Active'), 0)::text AS amount,
           COALESCE(SUM(${value}) FILTER (WHERE ${disposedWithoutJournal(o)}), 0)::text AS disposed
      FROM fixed_assets fa
     WHERE ${account} IS NOT NULL AND ${recognisedDay(o)} <= ${today}::date
     GROUP BY 1`;
}

/**
 * asset-gl, the rows per asset (the comparison per account is registerVsGl): Disposed assets without
 * a disposal journal (open question #3); assets acquired before the first fiscal year without an
 * opening position (#4), apart when later months are posted already; accounts used by
 * the register but not mapped to the role; salvage above cost; and a stored accumulated figure
 * that differs from the posted entries.
 */
export function assetGlSql(o: AssetSqlOptions): Prisma.Sql {
  const asset = Prisma.sql`fa.id AS key, fa.asset_number AS document`;
  const disposed = Prisma.sql`
    SELECT ${asset}, fa.disposal_date AS "date", fa.name AS who, ${money(Prisma.sql`fa.acquisition_cost - fa.accumulated_depreciation`)} AS amount,
           'disposed-without-journal' AS cause,
           format('cost %s and accumulated depreciation %s never taken off the ledger; recorded proceeds %s; %s unposted month(s) up to the disposal',
                  fa.acquisition_cost, fa.accumulated_depreciation, COALESCE(fa.disposal_amount, 0),
                  (SELECT count(*) FROM depreciation_entries de WHERE de.fixed_asset_id = fa.id AND NOT de.is_posted
                      AND ${bday(Prisma.sql`de.period_date`)} <= ${bday(Prisma.sql`fa.disposal_date`)})) AS detail
      FROM fixed_assets fa WHERE ${disposedWithoutJournal(o)}`;
  const beforeFirstYear = Prisma.sql`
    SELECT ${asset}, fa.acquisition_date AS "date", fa.name AS who, ${money(Prisma.sql`fa.acquisition_cost`)} AS amount,
           CASE WHEN fa.accumulated_depreciation = 0 THEN 'acquired-before-first-year' ELSE 'acquired-before-first-year-posted' END AS cause,
           format('%s: acquired before the first fiscal year (%s) without an opening accumulated depreciation; stored accumulated %s; %s unposted month(s) before that year, %s',
                  fa.status, y.day, fa.accumulated_depreciation, m.n, m.amount) AS detail
      FROM fixed_assets fa
      CROSS JOIN (SELECT MIN(${fyStart}) AS day FROM fiscal_years f) y
      CROSS JOIN LATERAL (SELECT count(*) AS n, COALESCE(SUM(de.amount), 0) AS amount FROM depreciation_entries de
                           WHERE de.fixed_asset_id = fa.id AND NOT de.is_posted AND ${bday(Prisma.sql`de.period_date`)} < y.day) m
     WHERE fa.status <> 'Cancelled' AND ${openingOf(o)} = 0 AND ${openingDay(o)} IS NULL AND ${acquired} < y.day`;
  const outsideRole = Prisma.sql`
    SELECT a.id AS key, a."accountNumber" AS document, NULL::timestamp(3) AS "date", a.name AS who, ${money(Prisma.sql`SUM(fa.acquisition_cost)`)} AS amount,
           u.cause, format('%s asset(s) of the register use this account, not mapped to %s: %s', count(*), u.role,
             array_to_string((array_agg(fa.asset_number ORDER BY fa.asset_number))[1:5], ', ')) AS detail
      FROM fixed_assets fa
      CROSS JOIN LATERAL (VALUES
        (fa.asset_account_id, 'FIXED_ASSET', 'asset-account-outside-role'),
        (fa.accumulated_dep_account_id, 'ACCUM_DEPRECIATION', 'accumulated-account-outside-role'),
        (fa.depreciation_account_id, 'DEPRECIATION_EXPENSE', 'expense-account-outside-role')
      ) AS u(account_id, role, cause)
      JOIN accounts a ON a.id = u.account_id
     WHERE fa.status <> 'Cancelled' AND NOT EXISTS (SELECT 1 FROM system_account_mappings m WHERE m.account_id = u.account_id AND m.role = u.role)
     GROUP BY a.id, u.cause, u.role`;
  const salvage = Prisma.sql`
    SELECT ${asset}, fa.acquisition_date AS "date", fa.name AS who, ${money(Prisma.sql`fa.salvage_value - fa.acquisition_cost`)} AS amount,
           'salvage-above-cost' AS cause, format('salvage value %s above cost %s: the schedule is negative', fa.salvage_value, fa.acquisition_cost) AS detail
      FROM fixed_assets fa WHERE fa.salvage_value > fa.acquisition_cost`;
  const drift = Prisma.sql`
    SELECT ${asset}, NULL::timestamp(3) AS "date", fa.name AS who, ${money(Prisma.sql`fa.accumulated_depreciation - p.amount`)} AS amount,
           'stored-accumulated-differs' AS cause,
           format('stored accumulated depreciation %s, posted entries with a live journal %s', fa.accumulated_depreciation, p.amount) AS detail
      FROM fixed_assets fa
      CROSS JOIN LATERAL (SELECT ${openingOf(o)} + COALESCE(SUM(de.amount), 0) AS amount FROM ${postedLive} WHERE de.fixed_asset_id = fa.id) p
     WHERE fa.status <> 'Cancelled' AND fa.accumulated_depreciation <> p.amount`;
  return ordered([disposed, beforeFirstYear, outsideRole, salvage, drift]);
}

/**
 * depreciation-orphans: live depreciation journals (tagged DEPRECIATION or numbered DEP-) that no
 * schedule entry points at, with the live journals of the same narration (the likely twin); and
 * posted entries without a live journal. A journal undone by a reversing journal is left out.
 */
export function depreciationOrphansSql(): Prisma.Sql {
  const orphans = Prisma.sql`
    SELECT je.id AS key, je.entry_number AS document, je.date AS "date", NULL::text AS who,
           ${money(Prisma.sql`(SELECT COALESCE(SUM(ji.debit), 0) FROM journal_entry_accounts ji WHERE ji.journal_entry_id = je.id)`)} AS amount,
           'journal-without-entry' AS cause,
           format('%s; same narration: %s', COALESCE(je.narration, '-'), COALESCE((SELECT string_agg(o.entry_number, ', ' ORDER BY o.entry_number)
             FROM journal_entries o WHERE o.narration = je.narration AND o.id <> je.id AND ${liveJournal('o')}), 'none')) AS detail
      FROM journal_entries je
     WHERE (je.source_type::text = 'DEPRECIATION' OR je.entry_number LIKE 'DEP-%') AND ${liveJournal('je')} AND je.reversed_by_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM journal_entries o WHERE o.reversed_by_id = je.id)
       AND NOT EXISTS (SELECT 1 FROM depreciation_entries de WHERE de.journal_entry_id = je.id)`;
  const entries = Prisma.sql`
    SELECT de.id AS key, fa.asset_number AS document, de.period_date AS "date", fa.name AS who, ${money(Prisma.sql`de.amount`)} AS amount,
           'posted-without-journal' AS cause, format('entry marked posted, journal %s', COALESCE(je.entry_number || ' is ' || je.status, 'missing')) AS detail
      FROM depreciation_entries de
      JOIN fixed_assets fa ON fa.id = de.fixed_asset_id
      LEFT JOIN journal_entries je ON je.id = de.journal_entry_id
     WHERE de.is_posted AND (je.id IS NULL OR NOT (${liveJournal('je')}))`;
  return ordered([orphans, entries]);
}
