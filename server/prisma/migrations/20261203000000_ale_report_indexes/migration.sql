-- Report indexes for services/ledger/ledgerQueries.ts (plan step 9 §2.2/§2.8, PR-9.F1). No data change.
-- Partial on is_cancelled = false, the only rows a report reads.
-- ale_active_account_date_idx: the active rows per account up to a date (balances as of a day, trial
-- balance, ledger lines paged by (date, created_at, id)); also the all-party GL per party of an
-- account (partyBalancesAsOf without partyIds), whose WHERE has no party predicate.
-- ale_active_party_account_date_idx: only reads filtered on partyIds (one party's balances, party
-- books); its party_id IS NOT NULL predicate is implied only by a party_id IN (...) filter.
-- Both may be dropped again if the EXPLAIN (ANALYZE) on a production copy (audit 9.0, section perf)
-- shows the planner does not use them; each still costs every ledger insert and the build locks writes.

CREATE INDEX IF NOT EXISTS "ale_active_account_date_idx"
  ON "accounting_ledger_entries" ("account_id", "date")
  WHERE "is_cancelled" = false;

CREATE INDEX IF NOT EXISTS "ale_active_party_account_date_idx"
  ON "accounting_ledger_entries" ("party_id", "account_id", "date")
  WHERE "is_cancelled" = false AND "party_id" IS NOT NULL;
