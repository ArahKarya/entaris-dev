-- PR-13.J1: events for the AIRA engine about requests its agents made (services/aira/eventOutbox.ts),
-- written in the transaction that moves the request and sent afterwards (eventSender.ts). Stays empty
-- while AIRA_EVENTS_URL or the shared secret is empty.
--   seq      order in which the events of one request are sent; id is what the receiver removes repeats by.
--   payload  the exact body that is signed and sent.
-- No foreign key: an event never keeps a request from being deleted.

CREATE TABLE IF NOT EXISTS "aira_event_outbox" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "event_type" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'menunggu',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL,
    "sent_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "aira_event_outbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "aira_event_outbox_status_check" CHECK ("status" IN ('menunggu', 'terkirim', 'gagal'))
);

CREATE INDEX IF NOT EXISTS "aira_event_outbox_waiting_idx" ON "aira_event_outbox" ("request_id", "seq") WHERE "status" = 'menunggu';
