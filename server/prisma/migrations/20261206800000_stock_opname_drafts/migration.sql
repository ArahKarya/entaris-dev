-- Stock count drafts (PR-13.B3a): a count filled in over several sessions, by people or an agent.
-- A draft moves no stock, posts no journal and takes no SO number.
--   version         goes up with every change; a change names the version it was made on;
--   Discarded       keeps its lines and can be opened again;
--   expected_system_stock  the system stock as of the count date when the line was counted;
--   changed_by_id   who last added or changed the line;
--   stock_opname_draft_changes  who changed lines or the date at `version`, how many lines, and the date
--                   before it (previous_date NULL = same date);
--   stock_opname_draft_item_history  the lines each change replaced or removed, as they were at `version`
--                   (actual_stock NULL = the item had no line yet), so a count can be brought back.
-- stock_opname_drafts_open_warehouse_key is a partial index Prisma cannot describe: do not let
-- `migrate diff` drop it.

CREATE TABLE "stock_opname_drafts" (
    "id" TEXT NOT NULL,
    "draft_number" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "warehouse_id" TEXT NOT NULL,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'Draft',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by_id" TEXT NOT NULL,
    "updated_by_id" TEXT,
    "posted_opname_id" TEXT,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_opname_drafts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_opname_drafts_status_check" CHECK ("status" IN ('Draft', 'Posted', 'Discarded')),
    CONSTRAINT "stock_opname_drafts_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "stock_opname_drafts_draft_number_key" ON "stock_opname_drafts"("draft_number");
CREATE UNIQUE INDEX "stock_opname_drafts_open_warehouse_key" ON "stock_opname_drafts"("warehouse_id") WHERE "status" = 'Draft';
CREATE INDEX "stock_opname_drafts_warehouse_id_idx" ON "stock_opname_drafts"("warehouse_id");

CREATE TABLE "stock_opname_draft_items" (
    "id" TEXT NOT NULL,
    "draft_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "actual_stock" DECIMAL(15,3) NOT NULL,
    "expected_system_stock" DECIMAL(15,3) NOT NULL,
    "rechecked_at" TIMESTAMP(3),
    "notes" TEXT,
    "changed_by_id" TEXT NOT NULL,

    CONSTRAINT "stock_opname_draft_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_opname_draft_items_draft_id_fkey" FOREIGN KEY ("draft_id") REFERENCES "stock_opname_drafts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_opname_draft_items_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "inventory_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "stock_opname_draft_items_draft_id_item_id_key" ON "stock_opname_draft_items"("draft_id", "item_id");
CREATE INDEX "stock_opname_draft_items_item_id_idx" ON "stock_opname_draft_items"("item_id");

CREATE TABLE "stock_opname_draft_changes" (
    "id" TEXT NOT NULL,
    "draft_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "lines_added" INTEGER NOT NULL,
    "lines_changed" INTEGER NOT NULL,
    "lines_removed" INTEGER NOT NULL,
    "previous_date" TIMESTAMP(3),
    "changed_by_id" TEXT NOT NULL,
    "changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_opname_draft_changes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_opname_draft_changes_draft_id_fkey" FOREIGN KEY ("draft_id") REFERENCES "stock_opname_drafts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "stock_opname_draft_changes_draft_id_version_key" ON "stock_opname_draft_changes"("draft_id", "version");

CREATE TABLE "stock_opname_draft_item_history" (
    "id" TEXT NOT NULL,
    "draft_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "actual_stock" DECIMAL(15,3),
    "expected_system_stock" DECIMAL(15,3),
    "rechecked_at" TIMESTAMP(3),
    "notes" TEXT,

    CONSTRAINT "stock_opname_draft_item_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_opname_draft_item_history_line_check" CHECK (("actual_stock" IS NULL) = ("expected_system_stock" IS NULL)),
    CONSTRAINT "stock_opname_draft_item_history_draft_id_fkey" FOREIGN KEY ("draft_id") REFERENCES "stock_opname_drafts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_opname_draft_item_history_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "inventory_items"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "stock_opname_draft_item_history_draft_id_item_id_version_key" ON "stock_opname_draft_item_history"("draft_id", "item_id", "version");
CREATE INDEX "stock_opname_draft_item_history_item_id_idx" ON "stock_opname_draft_item_history"("item_id");
