-- PR-10.A0 (E8-R3, E8-R4, plan step 10 §2.4): where a fixed asset's cost came from, its opening
-- position and its disposal, so the register can be read as of any date from journal dates
-- (services/assets/assetRegisterAsOf.ts).
--
-- Every row already stored becomes LEGACY: registered before sources existed, so nothing proves
-- that its cost is in the ledger. The accountant confirms those assets later (10.A4c); the ledger
-- is not touched here. TEXT + CHECK rather than Postgres enums, so a new value needs no ALTER TYPE.

ALTER TABLE "fixed_assets"
  ADD COLUMN "acquisition_source" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "acquisition_journal_entry_id" TEXT,
  ADD COLUMN "acquisition_purchase_invoice_id" TEXT,
  ADD COLUMN "opening_accumulated" DECIMAL(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN "opening_as_of" DATE,
  ADD COLUMN "disposal_journal_entry_id" TEXT,
  ADD COLUMN "disposal_kind" TEXT,
  ADD COLUMN "proceeds_account_id" TEXT,
  ADD COLUMN "buyer_party_id" TEXT,
  ADD COLUMN "disposal_notes" TEXT;

ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_acquisition_source_check"
  CHECK ("acquisition_source" IN ('NEW_JOURNAL', 'LINK_JOURNAL', 'LINK_PI', 'OPENING', 'LEGACY'));

ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_disposal_kind_check"
  CHECK ("disposal_kind" IS NULL OR "disposal_kind" IN ('SALE', 'SCRAP', 'LOST'));

-- NOT VALID: rows already stored are not checked now, so the migration never fails on old data.
-- PostgreSQL still checks the constraint on every UPDATE of a row, old rows included: an old asset
-- with a residual value above its cost must be corrected before it can be depreciated or disposed
-- of. The NOTICE below lists those rows.
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_salvage_within_cost_check"
  CHECK ("salvage_value" <= "acquisition_cost") NOT VALID;

DO $$
DECLARE
  bad_count INT;
  bad_list TEXT;
BEGIN
  SELECT COUNT(*), string_agg("asset_number", ', ' ORDER BY "asset_number")
    INTO bad_count, bad_list
  FROM "fixed_assets" WHERE "salvage_value" > "acquisition_cost";
  IF bad_count > 0 THEN
    RAISE NOTICE 'fixed_asset_register_columns: % assets have a residual value above their cost; correct them before their next change: %',
      bad_count, bad_list;
  END IF;
END $$;

-- RESTRICT: a journal, Purchase Invoice, account or party an asset points at is not deleted from
-- under it. One disposal journal belongs to one asset; several assets may share one acquisition
-- journal (one purchase, several machines).
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_acquisition_journal_entry_id_fkey"
  FOREIGN KEY ("acquisition_journal_entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_acquisition_purchase_invoice_id_fkey"
  FOREIGN KEY ("acquisition_purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_disposal_journal_entry_id_fkey"
  FOREIGN KEY ("disposal_journal_entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_proceeds_account_id_fkey"
  FOREIGN KEY ("proceeds_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_buyer_party_id_fkey"
  FOREIGN KEY ("buyer_party_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "fixed_assets_acquisition_journal_entry_id_idx" ON "fixed_assets"("acquisition_journal_entry_id");
CREATE INDEX "fixed_assets_acquisition_purchase_invoice_id_idx" ON "fixed_assets"("acquisition_purchase_invoice_id");
CREATE UNIQUE INDEX "fixed_assets_disposal_journal_entry_id_key" ON "fixed_assets"("disposal_journal_entry_id");
