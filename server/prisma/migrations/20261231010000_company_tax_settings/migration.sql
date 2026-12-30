-- Tax status of the company (rule 1) and VAT status of items and services. Everything stays empty on an
-- upgraded database, and empty means the behaviour of before: nothing is guessed.
-- purchase_month_depreciation_from is stamped by 20261231060000_fixed_asset_vat_start.
CREATE TYPE "CompanyTaxStatus" AS ENUM ('PKP', 'NON_PKP');
CREATE TYPE "VatStatus" AS ENUM ('TAXABLE', 'EXEMPT', 'NOT_TAXABLE');
CREATE TYPE "VatTreatment" AS ENUM ('CREDITABLE', 'NON_CREDITABLE', 'SHARED');

ALTER TABLE "company_settings"
  ADD COLUMN "tax_status" "CompanyTaxStatus",
  ADD COLUMN "pkp_since" DATE,
  ADD COLUMN "pkp_until" DATE,
  ADD COLUMN "default_vat_pct" DECIMAL(5,2),
  ADD COLUMN "shared_vat_credit_pct" DECIMAL(5,2),
  ADD COLUMN "delivery_accrual_from" DATE,
  ADD COLUMN "purchase_month_depreciation_from" DATE,
  ADD CONSTRAINT "company_settings_default_vat_pct_check" CHECK ("default_vat_pct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "company_settings_shared_vat_credit_pct_check" CHECK ("shared_vat_credit_pct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "company_settings_pkp_since_check" CHECK ("tax_status" IS DISTINCT FROM 'PKP' OR "pkp_since" IS NOT NULL),
  ADD CONSTRAINT "company_settings_pkp_until_check" CHECK ("pkp_until" >= "pkp_since"),
  ADD CONSTRAINT "company_settings_delivery_accrual_from_check" CHECK (EXTRACT(DAY FROM "delivery_accrual_from") = 1);

ALTER TABLE "inventory_items" ADD COLUMN "vat_status" "VatStatus";
ALTER TABLE "service_items" ADD COLUMN "vat_status" "VatStatus";
