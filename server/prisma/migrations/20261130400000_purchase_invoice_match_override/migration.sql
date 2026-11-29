-- E5-R11 (PR-7.8b): what a purchase invoice was posted against when its lines differed from the PO
-- beyond the soft match rules (unit price above the net PO price + 2%, or a PO line billed past its
-- ordered quantity across active invoices; services/purchaseInvoiceMatch.ts):
--   purchase_invoices.match_override_reason  the reason of the poster, or the approval note of the
--                                            approver of a queued invoice (owner decision #7);
--   purchase_invoices.match_override_by      the user id who gave it (no FK, as cancelled_by_id);
--   purchase_invoices.match_status           the three-way match snapshot taken when it was posted.
-- All nullable, no backfill: invoices posted before this have no snapshot. purchase_invoices is
-- created by a folder migration, so no loose SQL pair is needed.

ALTER TABLE "purchase_invoices" ADD COLUMN "match_override_reason" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN "match_override_by" TEXT;
ALTER TABLE "purchase_invoices" ADD COLUMN "match_status" JSONB;
