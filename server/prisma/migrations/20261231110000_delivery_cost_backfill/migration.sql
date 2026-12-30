-- Fills the derived columns of 20261231020000_delivery_cost_billing on notes stored before it (rules 13, 28).
-- Columns only: no journal, no stock, no balance.
--   * Invoice made first, note made from it (its lines point at the Invoice's own Out movement, or the note moved
--     no stock itself): cost by the Invoice, Billed in full.
--   * Any other note with an active Invoice: cost by the Invoice, qty_invoiced from the linked lines (never more
--     than was delivered), Billed when every line is full, else Partial. That rest waits for the owner's decision.
--   * Submitted, no active Invoice, inventory lines, but neither an active movement of its own nor a line at any
--     active movement: made from a direct Invoice that was cancelled later, which put the goods back in stock and
--     left the note open. Nothing left on it, so ZERO and NotBillable; the owner cancels it.
--   * Any other note without an active Invoice: cost_posted_by stays NULL, the cost waits for the transition.
--   * Cancelled notes keep the defaults.
CREATE TEMPORARY TABLE "s12_billed_notes" AS
SELECT n."id" AS note_id,
       (EXISTS (SELECT 1 FROM "delivery_order_items" l JOIN "stock_movements" m ON m."id" = l."stock_movement_id"
                 WHERE l."delivery_order_id" = n."id" AND m."reference_type" = 'SalesInvoice')
        OR (EXISTS (SELECT 1 FROM "delivery_order_items" l WHERE l."delivery_order_id" = n."id" AND l."inventory_item_id" IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM "stock_movements" m
                             WHERE m."reference_type" = 'DeliveryOrder' AND m."reference_id" = n."id" AND NOT m."is_cancelled"))) AS from_invoice
  FROM "delivery_orders" n
 WHERE n."status" <> 'Cancelled'
   AND (EXISTS (SELECT 1 FROM "sales_invoices" i WHERE i."id" = n."invoice_id" AND i."status" <> 'Cancelled')
        OR EXISTS (SELECT 1 FROM "delivery_order_items" l
                     JOIN "sales_invoice_items" s ON s."delivery_order_item_id" = l."id"
                     JOIN "sales_invoices" i ON i."id" = s."sales_invoice_id" AND i."status" <> 'Cancelled'
                    WHERE l."delivery_order_id" = n."id"));

UPDATE "delivery_order_items" l
   SET "qty_invoiced" = CASE WHEN b.from_invoice THEN l."quantity" ELSE LEAST(l."quantity", COALESCE(
         (SELECT SUM(s."quantity") FROM "sales_invoice_items" s
            JOIN "sales_invoices" i ON i."id" = s."sales_invoice_id" AND i."status" <> 'Cancelled'
           WHERE s."delivery_order_item_id" = l."id"), 0)) END
  FROM "s12_billed_notes" b
 WHERE b.note_id = l."delivery_order_id" AND l."quantity" > 0;

UPDATE "delivery_orders" n
   SET "cost_posted_by" = 'INVOICE',
       "billing_status" = CASE WHEN EXISTS (SELECT 1 FROM "delivery_order_items" l
                                             WHERE l."delivery_order_id" = n."id" AND l."qty_invoiced" < l."quantity")
                               THEN 'Partial' ELSE 'Billed' END
  FROM "s12_billed_notes" b
 WHERE b.note_id = n."id";

UPDATE "delivery_orders" n
   SET "cost_posted_by" = 'ZERO', "billing_status" = 'NotBillable'
 WHERE n."status" = 'Submitted'
   AND NOT EXISTS (SELECT 1 FROM "s12_billed_notes" b WHERE b.note_id = n."id")
   AND EXISTS (SELECT 1 FROM "delivery_order_items" l WHERE l."delivery_order_id" = n."id" AND l."inventory_item_id" IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM "stock_movements" m
                    WHERE m."reference_type" = 'DeliveryOrder' AND m."reference_id" = n."id" AND NOT m."is_cancelled")
   AND NOT EXISTS (SELECT 1 FROM "delivery_order_items" l JOIN "stock_movements" m ON m."id" = l."stock_movement_id"
                    WHERE l."delivery_order_id" = n."id" AND NOT m."is_cancelled");

DROP TABLE "s12_billed_notes";
