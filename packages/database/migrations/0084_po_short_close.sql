-- Explicitly close the unreceived remainder of an issued purchase-order line.
-- Both receipt and close serialize on purchase order, then line, and the database
-- enforces ordered = received + short-closed + still-open for every line.
CREATE TABLE purchase_order_line_short_closures(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  purchase_order_line_id uuid NOT NULL,
  closed_quantity numeric(24,6) NOT NULL CHECK(closed_quantity>0),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 1000),
  actor_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  canonical_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(tenant_id,purchase_order_line_id),
  UNIQUE(tenant_id,idempotency_key),
  FOREIGN KEY(purchase_order_id,tenant_id) REFERENCES purchase_orders(id,tenant_id),
  FOREIGN KEY(purchase_order_line_id,tenant_id) REFERENCES purchase_order_lines(id,tenant_id),
  FOREIGN KEY(actor_id,tenant_id) REFERENCES employees(id,company_id)
);

CREATE FUNCTION validate_purchase_order_line_short_close() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE po_status procurement_document_status; line_order uuid; ordered numeric(24,6); received numeric(24,6); already_closed numeric(24,6);
BEGIN
  SELECT status INTO po_status FROM purchase_orders WHERE id=NEW.purchase_order_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF po_status NOT IN('ISSUED','PARTIALLY_RECEIVED') THEN RAISE EXCEPTION 'Short close requires an open issued purchase order'; END IF;
  SELECT purchase_order_id,quantity INTO line_order,ordered FROM purchase_order_lines WHERE id=NEW.purchase_order_line_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF line_order IS NULL OR line_order<>NEW.purchase_order_id THEN RAISE EXCEPTION 'Short close line must belong to purchase order'; END IF;
  SELECT coalesce(sum(quantity),0) INTO received FROM goods_receipt_lines WHERE tenant_id=NEW.tenant_id AND purchase_order_line_id=NEW.purchase_order_line_id;
  SELECT coalesce(sum(closed_quantity),0) INTO already_closed FROM purchase_order_line_short_closures WHERE tenant_id=NEW.tenant_id AND purchase_order_line_id=NEW.purchase_order_line_id;
  IF NEW.closed_quantity<>ordered-received-already_closed OR NEW.closed_quantity<=0 THEN RAISE EXCEPTION 'Short close quantity must equal the remaining open purchase order quantity'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_line_short_close_guard BEFORE INSERT ON purchase_order_line_short_closures FOR EACH ROW EXECUTE FUNCTION validate_purchase_order_line_short_close();
CREATE TRIGGER purchase_order_line_short_close_immutable BEFORE UPDATE OR DELETE ON purchase_order_line_short_closures FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();

-- Direct SQL receipt inserts receive the same ordered-quantity guard as repository writes.
CREATE OR REPLACE FUNCTION validate_receipt_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE po_item uuid; lot_item uuid; receipt_po uuid; line_po uuid; po_status procurement_document_status; ordered numeric(24,6); received numeric(24,6); closed numeric(24,6);
BEGIN
  SELECT gr.purchase_order_id INTO receipt_po FROM goods_receipts gr WHERE gr.id=NEW.goods_receipt_id AND gr.tenant_id=NEW.tenant_id;
  IF receipt_po IS NULL THEN RAISE EXCEPTION 'receipt line must match purchase order item, lot, and order'; END IF;
  SELECT status INTO po_status FROM purchase_orders WHERE id=receipt_po AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF po_status NOT IN('ISSUED','PARTIALLY_RECEIVED') THEN RAISE EXCEPTION 'receipt requires an open issued purchase order'; END IF;
  SELECT pol.item_version_id,pol.purchase_order_id,pol.quantity INTO po_item,line_po,ordered FROM purchase_order_lines pol WHERE pol.id=NEW.purchase_order_line_id AND pol.tenant_id=NEW.tenant_id FOR UPDATE;
  SELECT l.item_version_id INTO lot_item FROM inventory_lots l WHERE l.id=NEW.lot_id AND l.tenant_id=NEW.tenant_id;
  IF po_item IS NULL OR po_item<>lot_item OR receipt_po<>line_po THEN RAISE EXCEPTION 'receipt line must match purchase order item, lot, and order'; END IF;
  SELECT coalesce(sum(quantity),0) INTO received FROM goods_receipt_lines WHERE tenant_id=NEW.tenant_id AND purchase_order_line_id=NEW.purchase_order_line_id;
  SELECT coalesce(sum(closed_quantity),0) INTO closed FROM purchase_order_line_short_closures WHERE tenant_id=NEW.tenant_id AND purchase_order_line_id=NEW.purchase_order_line_id;
  IF NEW.quantity>ordered-received-closed THEN RAISE EXCEPTION 'Receipt quantity exceeds open purchase order quantity'; END IF;
  RETURN NEW;
END $$;

-- A separate status guard preserves the historical 0077 function unchanged and prevents
-- a future idempotent replay of that migration from erasing this settlement invariant.
CREATE FUNCTION guard_purchase_order_received_settlement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.status='RECEIVED' AND EXISTS(
    SELECT 1 FROM purchase_order_lines l
    WHERE l.purchase_order_id=NEW.id AND l.tenant_id=NEW.tenant_id
      AND l.quantity>coalesce((SELECT sum(r.quantity) FROM goods_receipt_lines r WHERE r.purchase_order_line_id=l.id AND r.tenant_id=l.tenant_id),0)
        +coalesce((SELECT sum(c.closed_quantity) FROM purchase_order_line_short_closures c WHERE c.purchase_order_line_id=l.id AND c.tenant_id=l.tenant_id),0)
  ) THEN RAISE EXCEPTION 'purchase order cannot close while line quantities remain open'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zz_purchase_order_received_settlement_guard BEFORE UPDATE OF status ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION guard_purchase_order_received_settlement();
