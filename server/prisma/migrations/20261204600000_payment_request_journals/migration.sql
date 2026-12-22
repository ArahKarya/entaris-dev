-- E8-R9, E8-R11 (PR-10.P1a): payment_request_journals, every journal a payment request posted besides
-- its payment: settlements (SETTLEMENT) and, from PR-10.P2, accruals (ACCRUAL).
--   origin_day      the business day the entry belongs to, also when it is posted on a later day;
--   advance_amount  the total credited to the employee advance account in that journal, including the
--                   remainder handed back: a settlement with a remainder credits that account twice.
-- Rows of a cancelled journal stay as history; readers join journal_entries.status <> 'Cancelled'.
-- payment_requests.settlement_journal_id stays and keeps naming the current settlement journal.
--
-- Backfill: one SETTLEMENT row per settlement_journal_id. The advance account is the one the payment
-- journal debited (the account the settlement credited). Without a payment journal the credits off
-- the settlement's cash account count: those are the only two accounts a settlement credits.
--
-- payment_requests comes from loose SQL (2026100700000_payment_requests.sql), which runs after this
-- folder: on a fresh database it is not there yet, so the block checks information_schema and
-- 20261204600000_payment_request_journals_loose.sql repeats the same block after the loose files that
-- create it. No journal, ledger row or request changes. Safe to run again.

DO $payment_request_journals$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'payment_requests') THEN
    CREATE TABLE IF NOT EXISTS "payment_request_journals" (
      "id" TEXT NOT NULL,
      "payment_request_id" TEXT NOT NULL,
      "journal_entry_id" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "origin_day" DATE NOT NULL,
      "advance_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT "payment_request_journals_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "payment_request_journals_kind_check" CHECK ("kind" IN ('SETTLEMENT', 'ACCRUAL')),
      CONSTRAINT "payment_request_journals_advance_amount_check" CHECK ("advance_amount" >= 0),
      CONSTRAINT "payment_request_journals_payment_request_id_fkey" FOREIGN KEY ("payment_request_id") REFERENCES "payment_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "payment_request_journals_journal_entry_id_fkey" FOREIGN KEY ("journal_entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "payment_request_journals_journal_entry_id_key" ON "payment_request_journals"("journal_entry_id");
    CREATE INDEX IF NOT EXISTS "payment_request_journals_payment_request_id_idx" ON "payment_request_journals"("payment_request_id");

    INSERT INTO "payment_request_journals"
      ("id", "payment_request_id", "journal_entry_id", "kind", "origin_day", "advance_amount", "created_at")
    SELECT gen_random_uuid()::text, pr.id, je.id, 'SETTLEMENT',
           ((COALESCE(pr.settlement_date, je.date) AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')::date,
           COALESCE((SELECT SUM(ji.credit) FROM "journal_entry_accounts" ji
                      WHERE ji.journal_entry_id = je.id
                        AND CASE WHEN adv.account_id IS NOT NULL THEN ji.account_id = adv.account_id
                                 ELSE ji.account_id IS DISTINCT FROM pr.settlement_cash_account_id END), 0),
           je.created_at
      FROM "payment_requests" pr
      JOIN "journal_entries" je ON je.id = pr.settlement_journal_id
      LEFT JOIN LATERAL (SELECT pay.account_id FROM "journal_entry_accounts" pay
                          WHERE pay.journal_entry_id = pr.journal_entry_id AND pay.debit > 0
                          ORDER BY pay.debit DESC LIMIT 1) adv ON true
    ON CONFLICT ("journal_entry_id") DO NOTHING;
  END IF;
END
$payment_request_journals$;
