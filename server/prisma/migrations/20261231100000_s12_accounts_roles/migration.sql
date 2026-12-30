-- Accounts and system roles of step 12, and 1.8 Uang Jaminan Proyek as a current asset (rule 38). Data only: no
-- balance changes. Keep the list in step with prisma/seedStep12Accounts.ts (a unit test compares them); on a
-- fresh database there are no accounts yet, this does nothing and the seed creates them.
--
-- Per role, only while it has no mapping:
--   1. the wanted number is that account already (same name, active detail account of that kind) -> use it;
--   2. the number is free -> create it under its parent;
--   3. the number is someone else's account: never renamed, the next free number under the same parent is used
--      and a NOTICE says so.
-- DONATION_EXPENSE uses the seeded 6.18 and creates nothing.
DO $s12_accounts$
DECLARE
  item RECORD;
  parent_id TEXT;
  target_id TEXT;
  taken TEXT;
  number TEXT;
  suffix INT;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('UNBILLED_RECEIVABLE',        '1.2.6', 'Piutang Belum Ditagih',          '1.2', 'ASSET',     true),
      ('EMPLOYEE_REIMBURSE_PAYABLE', '2.2.8', 'Hutang Reimburse Karyawan',      '2.2', 'LIABILITY', true),
      ('PRODUCTION_VARIANCE',        '5.13',  'Varians Produksi',               '5',   'EXPENSE',   true),
      ('DONATION_EXPENSE',           '6.18',  'Beban Sumbangan Sosial',         '6',   'EXPENSE',   false),
      ('SAMPLE_EXPENSE',             '6.42',  'Beban Sampel dan Promosi',       '6',   'EXPENSE',   true),
      ('REPLACEMENT_EXPENSE',        '6.43',  'Beban Penggantian Barang Rusak', '6',   'EXPENSE',   true),
      ('INVENTORY_LOSS',             '6.44',  'Kehilangan Persediaan',          '6',   'EXPENSE',   true)
    ) AS v(role, account_number, account_name, parent_number, root_type, may_create)
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM "system_account_mappings" m WHERE m."role" = item.role);
    SELECT a."id" INTO parent_id FROM "accounts" a
     WHERE a."accountNumber" = item.parent_number AND a."isGroup" AND a."rootType"::text = item.root_type;
    CONTINUE WHEN parent_id IS NULL;

    number := item.account_number;
    target_id := NULL;
    SELECT a."id" INTO target_id FROM "accounts" a
     WHERE a."accountNumber" = number AND a."name" = item.account_name
       AND a."rootType"::text = item.root_type AND NOT a."isGroup" AND a."isActive";

    IF target_id IS NULL AND item.may_create THEN
      suffix := split_part(number, '.', array_length(string_to_array(number, '.'), 1))::int;
      SELECT a."name" INTO taken FROM "accounts" a WHERE a."accountNumber" = number;
      WHILE EXISTS (SELECT 1 FROM "accounts" a WHERE a."accountNumber" = number) LOOP
        suffix := suffix + 1;
        number := item.parent_number || '.' || suffix;
      END LOOP;
      IF number <> item.account_number THEN
        RAISE NOTICE 's12_accounts: % is already "%", so % "%" is created for role %', item.account_number, taken, number, item.account_name, item.role;
      END IF;
      target_id := gen_random_uuid()::text;
      INSERT INTO "accounts" ("id", "name", "accountNumber", "accountType", "rootType", "isGroup", "isActive", "balance", "currency", "parentId", "createdAt", "updatedAt")
      VALUES (target_id, item.account_name, number, item.root_type::"AccountType", item.root_type::"RootType", false, true, 0, 'IDR', parent_id, now(), now());
    END IF;

    IF target_id IS NULL THEN
      RAISE NOTICE 's12_accounts: role % is not mapped, % "%" was not found; map it in Pengaturan > Akun Sistem', item.role, item.account_number, item.account_name;
    ELSE
      INSERT INTO "system_account_mappings" ("id", "role", "account_id", "sort_order", "created_at", "updated_at")
      VALUES (gen_random_uuid()::text, item.role, target_id, 0, now(), now());
    END IF;
  END LOOP;
END
$s12_accounts$;

-- Rule 38. Only where both values are still the ones 20261203100000_account_report_attributes wrote; a value the
-- accountant chose stays. 1.2.3 Piutang Owner does not change.
UPDATE "accounts"
   SET "report_group" = 'CURRENT_ASSET', "cash_flow_category" = 'OPERATING'
 WHERE "accountNumber" = '1.8' AND "rootType" = 'ASSET'
   AND "report_group" = 'NON_CURRENT_ASSET' AND "cash_flow_category" = 'INVESTING';

DO $s12_guarantee$
DECLARE
  others TEXT;
BEGIN
  SELECT string_agg(a."accountNumber" || ' ' || a."name", ', ') INTO others
    FROM "system_account_mappings" m JOIN "accounts" a ON a."id" = m."account_id"
   WHERE m."role" = 'PROJECT_GUARANTEE' AND a."accountNumber" <> '1.8';
  IF others IS NOT NULL THEN
    RAISE NOTICE 's12_accounts: PROJECT_GUARANTEE is mapped to %, not to 1.8; check its report group by hand', others;
  END IF;
END
$s12_guarantee$;
