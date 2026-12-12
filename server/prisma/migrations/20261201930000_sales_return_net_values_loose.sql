-- E4-R5 (PR-8.R1): the part of 20261201930000_sales_return_net_values/ for sales_returns and
-- sales_return_items, tables that loose SQL creates (20260602b_add_sales_return.sql). On an existing
-- database the folder's DO block already did this. `prisma migrate deploy` runs before loose SQL, so
-- on a fresh database the tables do not exist yet when that folder runs and this file adds the
-- columns right after the loose file that creates them. No data: a fresh database has no returns.
-- Re-running is harmless.
ALTER TABLE "sales_return_items"
  ADD COLUMN IF NOT EXISTS "adjustment_share" NUMERIC(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "net_amount" NUMERIC(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "tax_amount" NUMERIC(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "pph_amount" NUMERIC(15,2) NOT NULL DEFAULT 0;

ALTER TABLE "sales_returns"
  ADD COLUMN IF NOT EXISTS "pph_amount" NUMERIC(15,2) NOT NULL DEFAULT 0;
