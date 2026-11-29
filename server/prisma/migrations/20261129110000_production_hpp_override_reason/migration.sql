-- E6-R7 (PR-6.11a): production_runs.hpp_override_reason holds why a run's HPP was set by hand or
-- a main output price was typed below the computed cost (services/production/productionCosting.ts
-- caps both; the shortfall posts to PRODUCTION_VARIANCE). Nullable: runs posted at the computed HPP
-- have none, and older runs are left as they are (scripts/repair/e6-output-above-cost.ts lists the
-- ones valued above cost).
--
-- hpp_manual_override now also means "a main output price was typed", so hpp_overridden keeps
-- whether computed_hpp itself was set by hand (the run edit and the form tell the two apart with
-- it). Data step: before this migration hpp_manual_override was set by an override only, so those
-- runs are marked overridden; it runs only when the column is added and
-- hpp_manual_override already exists (loose SQL creates it, so a fresh database has no such runs). Idempotent.

ALTER TABLE "production_runs" ADD COLUMN IF NOT EXISTS "hpp_override_reason" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'production_runs' AND column_name = 'hpp_overridden'
  ) THEN
    ALTER TABLE "production_runs" ADD COLUMN "hpp_overridden" BOOLEAN NOT NULL DEFAULT false;
    -- hpp_manual_override comes from loose SQL (20260518_add_production_loaded_hpp_phase1.sql), which
    -- runs after the folder migrations: on a fresh database the column is not there yet and there are
    -- no runs to mark.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'production_runs' AND column_name = 'hpp_manual_override'
    ) THEN
      UPDATE "production_runs" SET "hpp_overridden" = true WHERE "hpp_manual_override" = true;
    END IF;
  END IF;
END $$;
