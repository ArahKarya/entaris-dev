-- Normal and above-normal part of a count difference per line, with the figures used, so a later run never
-- changes a posted count (rules 15, 25). Old lines keep NULL: nothing is split again.
-- owner_party_id: whose goods were counted, NULL = own goods; one open draft per warehouse and owner.
-- The index is partial and on an expression, Prisma cannot describe it: do not let `migrate diff` drop it.
ALTER TABLE "stock_opnames"
  ADD COLUMN "owner_party_id" TEXT,
  ADD CONSTRAINT "stock_opnames_owner_party_id_fkey" FOREIGN KEY ("owner_party_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_opname_drafts"
  ADD COLUMN "owner_party_id" TEXT,
  ADD CONSTRAINT "stock_opname_drafts_owner_party_id_fkey" FOREIGN KEY ("owner_party_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX "stock_opname_drafts_open_warehouse_key";
CREATE UNIQUE INDEX "stock_opname_drafts_open_warehouse_key"
  ON "stock_opname_drafts"("warehouse_id", (COALESCE("owner_party_id", ''))) WHERE "status" = 'Draft';

ALTER TABLE "stock_opname_items"
  ADD COLUMN "normal_rate_pct" DECIMAL(9,4),
  ADD COLUMN "rate_basis" TEXT,
  ADD COLUMN "rate_run_count" INTEGER,
  ADD COLUMN "limit_qty" DECIMAL(15,3),
  ADD COLUMN "normal_qty" DECIMAL(15,3),
  ADD COLUMN "above_qty" DECIMAL(15,3),
  ADD COLUMN "normal_value" DECIMAL(20,2),
  ADD COLUMN "above_value" DECIMAL(20,2),
  ADD COLUMN "reason" TEXT,
  ADD CONSTRAINT "stock_opname_items_rate_basis_check" CHECK ("rate_basis" IN ('ITEM', 'COMPANY', 'NONE'));
ALTER TABLE "stock_opname_draft_items" ADD COLUMN "reason" TEXT;
