-- E6-R7 (PR-6.11a): production_runs.hpp_override_reason holds why a run's HPP was set by hand or
-- a main output price was typed below the computed cost (services/production/productionCosting.ts
-- caps both; the shortfall posts to PRODUCTION_VARIANCE). Nullable: runs posted at the computed HPP
-- have none, and older runs are left as they are (scripts/repair/e6-output-above-cost.ts lists the
-- ones valued above cost). No data step. Idempotent.

ALTER TABLE "production_runs" ADD COLUMN IF NOT EXISTS "hpp_override_reason" TEXT;
