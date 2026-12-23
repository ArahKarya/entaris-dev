-- PR-10.A4b (E8-R4, plan step 10 question #5): an asset without depreciation (land, 1.6.1) has no
-- depreciation expense and no accumulated depreciation account. Both columns may be NULL, but only with
-- depreciation_method 'none': any other asset still needs them to post its schedule.
--
-- Every row stored before this has both accounts, so the CHECK holds without looking at old methods.

ALTER TABLE "fixed_assets"
  ALTER COLUMN "depreciation_account_id" DROP NOT NULL,
  ALTER COLUMN "accumulated_dep_account_id" DROP NOT NULL;

ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_depreciation_accounts_check"
  CHECK ("depreciation_method" = 'none'
    OR ("depreciation_account_id" IS NOT NULL AND "accumulated_dep_account_id" IS NOT NULL));
