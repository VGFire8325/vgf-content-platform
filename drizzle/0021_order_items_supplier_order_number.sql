-- Dec 2026: portal orders (Touchstone) are placed in the supplier's
-- dealer portal, not emailed. The orders page now records when Brendan
-- placed one and the supplier's own order number (e.g. Touchstone's
-- "WS..." number). Nullable, no default: email orders leave it empty.
ALTER TABLE "order_items" ADD COLUMN "supplier_order_number" text;
