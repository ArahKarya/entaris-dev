-- E4-R9 / E5-R5 (PR-8.P3a): the part of 20261201600000_pay_record_empty_allocations/ for
-- approval_requests.payload, a column loose SQL adds (20260602_approval_payload.sql). Where the
-- column was missing when that folder ran, this drops `allocations: []` from pay_record calls still
-- queued that were created before the folder ran (old meaning: FIFO). A request queued after it was
-- sent under the new meaning ("no FIFO") and keeps its empty list. Safe to run again.
DO $$
DECLARE
  cutoff TIMESTAMPTZ;
BEGIN
  SELECT "started_at" INTO cutoff FROM "_prisma_migrations"
   WHERE "migration_name" = '20261201600000_pay_record_empty_allocations' AND "rolled_back_at" IS NULL
   ORDER BY "started_at" LIMIT 1;
  IF cutoff IS NULL THEN
    RAISE EXCEPTION '20261201600000_pay_record_empty_allocations has not run; run prisma migrate deploy before the loose SQL';
  END IF;
  -- created_at is a timestamp without zone holding UTC (Prisma default).
  UPDATE "approval_requests"
     SET "payload" = jsonb_set("payload", '{args}', ("payload"->'args') - 'allocations')
   WHERE "document_type" = 'ai_tool:pay_record'
     AND "status" IN ('Pending', 'NeedsRevision')
     AND "payload"->'args'->'allocations' = '[]'::jsonb
     AND ("created_at" AT TIME ZONE 'UTC') < cutoff;
END $$;
