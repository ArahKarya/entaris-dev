-- E8-R11 (PR-10.E2b): employee_advance_openings, who owes the part of the employee advance account
-- that no payment request and no Buku Kas row explains (advances from before go-live, or posted by a
-- manual journal before that account was closed). A row names money already in the ledger: it never
-- posts a journal.
--   account_id  the account the money stood on at the end of as_of; followed over later role moves;
--   as_of       the first business day the opening counts (default the cut-over date);
--   cancelled_* a cancelled opening stays as history and counts on no date.
-- No data: finance enters the openings after the deploy (open question #25).

CREATE TABLE "employee_advance_openings" (
    "id" TEXT NOT NULL,
    "employee_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "as_of" DATE NOT NULL,
    "notes" TEXT,
    "created_by" TEXT NOT NULL,
    "cancelled_at" TIMESTAMP(3),
    "cancelled_by_id" TEXT,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_advance_openings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "employee_advance_openings_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "employee_advance_openings_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "employee_advance_openings_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "employee_advance_openings_employee_id_idx" ON "employee_advance_openings"("employee_id");
