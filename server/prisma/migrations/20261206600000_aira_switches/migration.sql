-- PR-13.C0: aira_switches, the options a super-admin sets for the AIRA layer. No row = off, so this
-- migration writes none; services/airaSwitches.ts is the only writer and knows the valid keys.
--   kind  pengaman = a guard that restricts an agent more; fitur = a feature that opens something.
-- changed_by has no foreign key: the table outlives a data reset, which empties users.

CREATE TABLE IF NOT EXISTS "aira_switches" (
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "changed_by" TEXT,
    "changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "aira_switches_pkey" PRIMARY KEY ("key"),
    CONSTRAINT "aira_switches_kind_check" CHECK ("kind" IN ('pengaman', 'fitur'))
);
