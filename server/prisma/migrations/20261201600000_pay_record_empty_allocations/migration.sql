-- E4-R9 / E5-R5 (PR-8.P3a, plan step 8 §2.3): `allocations: []` on a Receive / Pay now means "no
-- FIFO" (planPaymentAllocationInTx). Before this deploy the server ignored `allocations`, and the
-- AIRA pay_record docs said an empty list meant FIFO, so a pay_record call queued for approval
-- before this deploy may carry `allocations: []` meaning FIFO. Approved after the deploy it would
-- skip every invoice and put the whole amount on the party's opening or leave it unallocated. This
-- drops the empty list from those queued calls so they run as FIFO, the meaning they were sent
-- with. A non-empty list was a real choice and stays; decided requests are history and stay.
--
-- approval_requests.payload comes from loose SQL (20260602_approval_payload.sql), which runs after
-- this folder: on a fresh database the column is not there yet (and no request is queued), so the
-- update checks information_schema. 20261201600000_pay_record_empty_allocations_loose.sql repeats it
-- for requests created before this folder ran. Safe to run again.
-- pay-record-empty-allocations:begin
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'approval_requests' AND column_name = 'payload'
  ) THEN
    UPDATE "approval_requests"
       SET "payload" = jsonb_set("payload", '{args}', ("payload"->'args') - 'allocations')
     WHERE "document_type" = 'ai_tool:pay_record'
       AND "status" IN ('Pending', 'NeedsRevision')
       AND "payload"->'args'->'allocations' = '[]'::jsonb;
  END IF;
END $$;
-- pay-record-empty-allocations:end
