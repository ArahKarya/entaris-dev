-- Depreciation from the month of purchase (rule 31), VAT of an asset (rule 34) and what a disposal warning and
-- proof need (rules 33, 36). Every asset stored before keeps NEXT_MONTH and its schedule.
ALTER TABLE "fixed_assets"
  ADD COLUMN "depreciation_start" TEXT NOT NULL DEFAULT 'NEXT_MONTH',
  ADD COLUMN "purchase_price" DECIMAL(20,2),
  ADD COLUMN "vat_pct" DECIMAL(5,2),
  ADD COLUMN "vat_amount" DECIMAL(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN "vat_treatment" "VatTreatment",
  ADD COLUMN "vat_share_pct" DECIMAL(5,2),
  ADD COLUMN "vat_credited" DECIMAL(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN "is_land_or_building" BOOLEAN,
  ADD COLUMN "disposal_proof" TEXT,
  ADD CONSTRAINT "fixed_assets_depreciation_start_check" CHECK ("depreciation_start" IN ('NEXT_MONTH', 'PURCHASE_MONTH')),
  ADD CONSTRAINT "fixed_assets_vat_pct_check" CHECK ("vat_pct" BETWEEN 0 AND 100 AND "vat_share_pct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "fixed_assets_vat_credited_check" CHECK ("vat_credited" >= 0 AND "vat_credited" <= "vat_amount"),
  ADD CONSTRAINT "fixed_assets_purchase_price_check" CHECK ("purchase_price" IS NULL
    OR "acquisition_cost" = "purchase_price" + "vat_amount" - "vat_credited");

-- The day this version is installed on a database in use: assets bought from then on start in their purchase
-- month. A fresh installation (no company row, no asset) keeps NULL, every asset follows the new rule.
INSERT INTO "company_settings" ("id", "company_name")
SELECT gen_random_uuid()::text, ''
 WHERE EXISTS (SELECT 1 FROM "fixed_assets")
   AND NOT EXISTS (SELECT 1 FROM "company_settings" WHERE "slug" = 'default');
UPDATE "company_settings"
   SET "purchase_month_depreciation_from" = (now() AT TIME ZONE 'Asia/Jakarta')::date
 WHERE "slug" = 'default' AND "purchase_month_depreciation_from" IS NULL;
