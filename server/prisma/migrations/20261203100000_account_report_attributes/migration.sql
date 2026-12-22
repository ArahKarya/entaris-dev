-- PR-9.G1 (E2-R22, plan step 9 §2.4): how an account is presented in the reports. report_group
-- places it in the balance sheet / profit and loss sections; cash_flow_category tells the cash flow
-- report where a cash journal against it belongs. NULL = inherit from the parent; the one resolver
-- is services/coa/reportAttributes.ts (own value, else the nearest ancestor's, else the seed pattern
-- below). TEXT + CHECK rather than a Postgres enum, so a new value needs no ALTER TYPE folder.

ALTER TABLE "accounts" ADD COLUMN "report_group" TEXT, ADD COLUMN "cash_flow_category" TEXT;

ALTER TABLE "accounts" ADD CONSTRAINT "accounts_report_group_check" CHECK ("report_group" IS NULL OR "report_group" IN (
  'CURRENT_ASSET', 'NON_CURRENT_ASSET', 'CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY', 'EQUITY', 'REVENUE',
  'COGS', 'OPERATING_EXPENSE', 'OTHER_INCOME', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX'
));

ALTER TABLE "accounts" ADD CONSTRAINT "accounts_cash_flow_category_check" CHECK ("cash_flow_category" IS NULL OR "cash_flow_category" IN (
  'CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH'
));

-- Backfill: the seed pattern (open question #1, PRD defaults) on the accounts that carry the seed
-- number and its root type; children inherit. 1.8 Uang Jaminan Proyek and 1.2.3 Piutang Owner are
-- non-current + investing, 6.17 is income tax, 7 and 8 are other income/expense by root type
-- without an exchange-rate split, 8.1 interest is finance cost. A NULL category inherits. Keep in
-- step with SEED_PATTERN in services/coa/reportAttributes.ts (a unit test compares the two).
UPDATE "accounts" a
SET "report_group" = p.report_group, "cash_flow_category" = p.cash_flow_category
FROM (VALUES
  ('1.1',   'ASSET',     'CURRENT_ASSET',         'CASH'),
  ('1.2',   'ASSET',     'CURRENT_ASSET',         'OPERATING'),
  ('1.2.3', 'ASSET',     'NON_CURRENT_ASSET',     'INVESTING'),
  ('1.3',   'ASSET',     'CURRENT_ASSET',         'OPERATING'),
  ('1.4',   'ASSET',     'CURRENT_ASSET',         'OPERATING'),
  ('1.5',   'ASSET',     'CURRENT_ASSET',         'OPERATING'),
  ('1.6',   'ASSET',     'NON_CURRENT_ASSET',     'INVESTING'),
  ('1.7',   'ASSET',     'NON_CURRENT_ASSET',     'INVESTING'),
  ('1.8',   'ASSET',     'NON_CURRENT_ASSET',     'INVESTING'),
  ('2.1',   'LIABILITY', 'CURRENT_LIABILITY',     'OPERATING'),
  ('2.2',   'LIABILITY', 'CURRENT_LIABILITY',     'OPERATING'),
  ('2.3',   'LIABILITY', 'NON_CURRENT_LIABILITY', 'FINANCING'),
  ('3',     'EQUITY',    'EQUITY',                'FINANCING'),
  ('4',     'REVENUE',   'REVENUE',               'OPERATING'),
  ('5',     'EXPENSE',   'COGS',                  'OPERATING'),
  ('6',     'EXPENSE',   'OPERATING_EXPENSE',     'OPERATING'),
  ('6.17',  'EXPENSE',   'INCOME_TAX',            NULL),
  ('7',     'REVENUE',   'OTHER_INCOME',          'OPERATING'),
  ('7',     'EXPENSE',   'OTHER_EXPENSE',         'OPERATING'),
  ('8',     'EXPENSE',   'OTHER_EXPENSE',         'OPERATING'),
  ('8',     'REVENUE',   'OTHER_INCOME',          'OPERATING'),
  ('8.1',   'EXPENSE',   'FINANCE_COST',          NULL)
) AS p(account_number, root_type, report_group, cash_flow_category)
WHERE a."accountNumber" = p.account_number AND a."rootType"::text = p.root_type;

-- Self-check (NOTICE, not RAISE): revenue and expense accounts that end up without a report group,
-- i.e. no fitting value on the account or an ancestor and a number outside the pattern for its root
-- type. They show as "Belum diklasifikasi" in the profit and loss until someone sets one.
DO $$
DECLARE
  missing TEXT;
BEGIN
  WITH RECURSIVE chain AS (
    SELECT a.id AS account_id, a."rootType"::text AS root_type, a."parentId" AS next_id, a."report_group" AS report_group, 0 AS depth
    FROM "accounts" a
    WHERE a."rootType" IN ('REVENUE', 'EXPENSE')
    UNION ALL
    SELECT c.account_id, c.root_type, p."parentId", p."report_group", c.depth + 1
    FROM chain c JOIN "accounts" p ON p.id = c.next_id
    WHERE c.depth < 32
  )
  SELECT string_agg(a."accountNumber", ', ' ORDER BY a."accountNumber") INTO missing
  FROM "accounts" a
  WHERE a."rootType" IN ('REVENUE', 'EXPENSE')
    AND NOT EXISTS (
      SELECT 1 FROM chain c
      WHERE c.account_id = a.id
        AND ((c.root_type = 'REVENUE' AND c.report_group IN ('REVENUE', 'OTHER_INCOME'))
          OR (c.root_type = 'EXPENSE' AND c.report_group IN ('COGS', 'OPERATING_EXPENSE', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX')))
    )
    AND NOT ((a."rootType" = 'REVENUE' AND split_part(a."accountNumber", '.', 1) IN ('4', '7', '8'))
          OR (a."rootType" = 'EXPENSE' AND split_part(a."accountNumber", '.', 1) IN ('5', '6', '7', '8')));
  IF missing IS NOT NULL THEN
    RAISE NOTICE 'account_report_attributes: revenue/expense accounts without a report group: %', missing;
  END IF;
END $$;
