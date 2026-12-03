ALTER TYPE shipment_state ADD VALUE 'CONFIRMED' BEFORE 'DISPATCHED';
ALTER TYPE shipment_state ADD VALUE 'CANCELLED' AFTER 'DELIVERED';
DROP INDEX IF EXISTS shipment_one_dispatch_per_issue;
ALTER TABLE shipments ALTER COLUMN dispatched_at DROP NOT NULL;
ALTER TABLE shipments ADD COLUMN confirmed_at timestamptz NOT NULL DEFAULT now();

-- A posted warehouse issue may be divided across multiple shipment tickets.
-- A ticket consumes issue quantity while active; cancelling before departure releases
-- only the assignment and never reverses the warehouse ISSUE movement.
CREATE OR REPLACE FUNCTION validate_shipment_dispatch_issue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE issue_state warehouse_issue_state; issue_quantity numeric(24,6); request_id uuid;
        order_id uuid; payment jsonb; assigned numeric(24,6);
BEGIN
  IF NEW.warehouse_issue_id IS NULL OR NEW.dispatched_quantity IS NULL OR
     NEW.payment_plan_version_id IS NULL OR NEW.payment_stage_number IS NULL OR
     NEW.payment_stage_code IS NULL OR NEW.payment_gate_snapshot IS NULL THEN
    RAISE EXCEPTION 'confirmed shipment requires posted issue, allocation and payment snapshot';
  END IF;
  SELECT state INTO issue_state FROM warehouse_issue_effective_states
  WHERE tenant_id=NEW.tenant_id AND warehouse_issue_id=NEW.warehouse_issue_id;
  SELECT quantity,release_request_id INTO issue_quantity,request_id FROM warehouse_issues
  WHERE tenant_id=NEW.tenant_id AND id=NEW.warehouse_issue_id FOR UPDATE;
  IF issue_state IS DISTINCT FROM 'POSTED' THEN RAISE EXCEPTION 'shipment requires posted warehouse issue'; END IF;
  IF NEW.dispatched_quantity<=0 OR NEW.dispatched_quantity>issue_quantity THEN
    RAISE EXCEPTION 'shipment allocation exceeds posted issue quantity';
  END IF;
  IF NEW.release_request_id IS DISTINCT FROM request_id THEN RAISE EXCEPTION 'shipment issue release mismatch'; END IF;
  SELECT coalesce(sum(sh.dispatched_quantity),0) INTO assigned
  FROM shipments sh JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
  WHERE sh.tenant_id=NEW.tenant_id AND sh.warehouse_issue_id=NEW.warehouse_issue_id
    AND ss.state<>'CANCELLED';
  IF assigned+NEW.dispatched_quantity>issue_quantity THEN
    RAISE EXCEPTION 'shipment allocations exceed posted issue quantity';
  END IF;
  SELECT sales_order_id INTO order_id FROM shipment_release_requests
  WHERE tenant_id=NEW.tenant_id AND id=request_id;
  SELECT shipment_payment_gate(NEW.tenant_id,order_id,'SHIPMENT') INTO payment;
  IF (payment->>'eligible')::boolean IS DISTINCT FROM true OR
     payment->>'planVersionId' IS DISTINCT FROM NEW.payment_plan_version_id::text OR
     (payment->>'stageNumber')::integer IS DISTINCT FROM NEW.payment_stage_number OR
     payment->>'stageCode' IS DISTINCT FROM NEW.payment_stage_code OR
     payment IS DISTINCT FROM NEW.payment_gate_snapshot THEN
    RAISE EXCEPTION 'shipment payment stage snapshot does not match server evidence';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION validate_shipment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE release_state shipment_release_state; previous shipment_state; expected integer;
BEGIN
  IF TG_TABLE_NAME='shipments' THEN
    SELECT state INTO release_state FROM shipment_release_effective_states
    WHERE tenant_id=NEW.tenant_id AND release_request_id=NEW.release_request_id;
    IF release_state<>'RELEASED' THEN RAISE EXCEPTION 'shipment requires released gate'; END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.shipment_id::text,0));
    SELECT state,sequence+1 INTO previous,expected FROM shipment_events
    WHERE tenant_id=NEW.tenant_id AND shipment_id=NEW.shipment_id
    ORDER BY sequence DESC LIMIT 1 FOR UPDATE;
    IF previous IS NULL THEN
      IF NEW.sequence<>1 OR NOT (NEW.state::text='CONFIRMED' OR (NEW.state='DISPATCHED' AND EXISTS (SELECT 1 FROM shipments sh WHERE sh.tenant_id=NEW.tenant_id AND sh.id=NEW.shipment_id AND sh.warehouse_issue_id IS NULL))) THEN
        RAISE EXCEPTION 'new shipment ledger must begin at CONFIRMED';
      END IF;
    ELSE
      IF NEW.sequence<>expected THEN RAISE EXCEPTION 'shipment event sequence must be contiguous'; END IF;
      IF previous::text='CONFIRMED' AND NEW.state::text NOT IN('DISPATCHED','CANCELLED') THEN
        RAISE EXCEPTION 'confirmed shipment can only dispatch or cancel';
      END IF;
      IF previous='DISPATCHED' AND NEW.state NOT IN('IN_TRANSIT','DELIVERED') THEN
        RAISE EXCEPTION 'invalid shipment transition';
      END IF;
      IF previous='IN_TRANSIT' AND NEW.state<>'DELIVERED' THEN
        RAISE EXCEPTION 'in-transit shipment can only be delivered';
      END IF;
      IF previous='DELIVERED' OR previous::text='CANCELLED' THEN
        RAISE EXCEPTION 'terminal shipment is immutable';
      END IF;
    END IF;
    IF NEW.state='DISPATCHED' THEN
      IF NOT (NEW.evidence ? 'paymentGate') THEN RAISE EXCEPTION 'dispatch requires payment gate evidence'; END IF;
      DECLARE current_gate jsonb; order_key uuid;
      BEGIN
        SELECT r.sales_order_id INTO order_key FROM shipments sh
        JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
        WHERE sh.tenant_id=NEW.tenant_id AND sh.id=NEW.shipment_id;
        SELECT shipment_payment_gate(NEW.tenant_id,order_key,'SHIPMENT') INTO current_gate;
        IF (current_gate->>'eligible')::boolean IS DISTINCT FROM true OR
           NEW.evidence->'paymentGate' IS DISTINCT FROM current_gate THEN
          RAISE EXCEPTION 'shipment payment gate changed before dispatch';
        END IF;
      END;
    END IF;
    IF NEW.state='DELIVERED' AND NOT (NEW.evidence ? 'receiverName' AND NEW.evidence ? 'receivedAt' AND NEW.evidence ? 'proofReference') THEN
      RAISE EXCEPTION 'delivery requires receiver, timestamp, and proof reference';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE shipment_return_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  return_number text NOT NULL,
  shipment_id uuid NOT NULL,
  source_lot_id uuid NOT NULL,
  return_lot_id uuid NOT NULL,
  item_version_id uuid NOT NULL,
  quantity numeric(24,6) NOT NULL CHECK (quantity > 0),
  quarantine_location_id uuid NOT NULL,
  reason text NOT NULL,
  received_at timestamptz NOT NULL,
  received_by uuid NOT NULL,
  correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, return_number),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (shipment_id, tenant_id) REFERENCES shipments(id, tenant_id),
  FOREIGN KEY (source_lot_id, tenant_id) REFERENCES inventory_lots(id, tenant_id),
  FOREIGN KEY (return_lot_id, tenant_id) REFERENCES inventory_lots(id, tenant_id),
  FOREIGN KEY (item_version_id, tenant_id) REFERENCES manufacturing_item_versions(id, tenant_id),
  FOREIGN KEY (quarantine_location_id, tenant_id) REFERENCES inventory_locations(id, tenant_id),
  FOREIGN KEY (received_by, tenant_id) REFERENCES employees(id, company_id),
  CHECK (source_lot_id <> return_lot_id)
);

CREATE TABLE shipment_return_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  return_receipt_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  state text NOT NULL CHECK (state IN ('RECEIVED', 'POSTED', 'REJECTED')),
  reason text NOT NULL,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  actor_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  canonical_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, return_receipt_id, sequence),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (return_receipt_id, tenant_id) REFERENCES shipment_return_receipts(id, tenant_id),
  FOREIGN KEY (actor_id, tenant_id) REFERENCES employees(id, company_id)
);

CREATE VIEW shipment_return_effective_states AS
SELECT r.tenant_id, r.id return_receipt_id, e.state, e.sequence, e.reason, e.evidence, e.actor_id, e.created_at
FROM shipment_return_receipts r
JOIN LATERAL (
  SELECT * FROM shipment_return_events e
  WHERE e.tenant_id = r.tenant_id AND e.return_receipt_id = r.id
  ORDER BY e.sequence DESC LIMIT 1
) e ON true;

CREATE FUNCTION validate_shipment_return_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  shipment_row shipments%ROWTYPE;
  shipment_state shipment_state;
  source_lot inventory_lots%ROWTYPE;
  used_quantity numeric(24,6);
  location_kind text;
BEGIN
  SELECT * INTO shipment_row FROM shipments
  WHERE tenant_id = NEW.tenant_id AND id = NEW.shipment_id FOR UPDATE;
  IF shipment_row.id IS NULL THEN RAISE EXCEPTION 'shipment return requires an existing shipment'; END IF;
  SELECT state INTO shipment_state FROM shipment_effective_states
  WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id;
  IF shipment_state NOT IN ('DISPATCHED', 'IN_TRANSIT', 'DELIVERED') THEN
    RAISE EXCEPTION 'shipment return requires physically dispatched shipment';
  END IF;
  IF shipment_row.warehouse_issue_id IS NULL OR shipment_row.dispatched_quantity IS NULL THEN
    RAISE EXCEPTION 'shipment return requires a posted warehouse issue';
  END IF;
  SELECT l.* INTO source_lot FROM inventory_lots l
  JOIN warehouse_issues wi ON wi.tenant_id = l.tenant_id AND wi.lot_id = l.id
  WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.source_lot_id
    AND wi.id = shipment_row.warehouse_issue_id;
  IF source_lot.id IS NULL OR source_lot.item_version_id <> NEW.item_version_id THEN
    RAISE EXCEPTION 'shipment return lot does not match the dispatched item';
  END IF;
  SELECT location_type INTO location_kind FROM inventory_locations
  WHERE tenant_id = NEW.tenant_id AND id = NEW.quarantine_location_id AND active;
  IF location_kind IS DISTINCT FROM 'QUARANTINE' THEN
    RAISE EXCEPTION 'shipment return requires an active quarantine location';
  END IF;
  SELECT coalesce(sum(quantity), 0) INTO used_quantity FROM shipment_return_receipts
  WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id;
  IF used_quantity + NEW.quantity > shipment_row.dispatched_quantity THEN
    RAISE EXCEPTION 'shipment returns exceed dispatched quantity';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM inventory_lots l
    WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.return_lot_id
      AND l.item_version_id = NEW.item_version_id AND l.quality_status = 'QUARANTINE'
      AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.tenant_id = l.tenant_id AND m.lot_id = l.id)
      AND NOT EXISTS (SELECT 1 FROM shipment_return_receipts r WHERE r.tenant_id = l.tenant_id AND r.return_lot_id = l.id)
  ) THEN RAISE EXCEPTION 'shipment return requires a new quarantined lot'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipment_return_receipt_guard BEFORE INSERT ON shipment_return_receipts
FOR EACH ROW EXECUTE FUNCTION validate_shipment_return_receipt();

CREATE FUNCTION validate_shipment_return_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous text;
  expected integer;
  receipt shipment_return_receipts%ROWTYPE;
  quality_state text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || NEW.return_receipt_id::text, 0));
  SELECT state, sequence + 1 INTO previous, expected FROM shipment_return_events
  WHERE tenant_id = NEW.tenant_id AND return_receipt_id = NEW.return_receipt_id
  ORDER BY sequence DESC LIMIT 1 FOR UPDATE;
  SELECT * INTO receipt FROM shipment_return_receipts
  WHERE tenant_id = NEW.tenant_id AND id = NEW.return_receipt_id;
  IF receipt.id IS NULL THEN RAISE EXCEPTION 'shipment return receipt not found'; END IF;
  IF previous IS NULL THEN
    IF NEW.sequence <> 1 OR NEW.state <> 'RECEIVED' THEN RAISE EXCEPTION 'shipment return ledger must begin at RECEIVED'; END IF;
  ELSE
    IF NEW.sequence <> expected THEN RAISE EXCEPTION 'shipment return sequence must be contiguous'; END IF;
    IF previous <> 'RECEIVED' OR NEW.state NOT IN ('POSTED', 'REJECTED') THEN
      RAISE EXCEPTION 'received return can only be posted or rejected';
    END IF;
  END IF;
  IF NEW.state = 'RECEIVED' THEN
    INSERT INTO inventory_movements (
      tenant_id, movement_type, item_version_id, lot_id, location_id, quantity_delta,
      occurred_at, source_type, source_id, canonical_hash, actor_id, correlation_id
    ) VALUES (
      NEW.tenant_id, 'RETURN', receipt.item_version_id, receipt.return_lot_id,
      receipt.quarantine_location_id, receipt.quantity, now(), 'SHIPMENT_RETURN', receipt.id,
      NEW.canonical_hash, NEW.actor_id, NEW.correlation_id
    );
  ELSIF NEW.state = 'POSTED' THEN
    SELECT q.quality_status INTO quality_state FROM inventory_lot_effective_quality q
    WHERE q.tenant_id = NEW.tenant_id AND q.lot_id = receipt.return_lot_id;
    IF quality_state IS DISTINCT FROM 'RELEASED' THEN
      RAISE EXCEPTION 'shipment return requires completed passing inspection';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipment_return_event_guard BEFORE INSERT ON shipment_return_events
FOR EACH ROW EXECUTE FUNCTION validate_shipment_return_event();

-- Passing inspection does not leave stock in a quarantine bin. The immutable
-- POSTED event carries the destination; one transfer-out and one transfer-in
-- move the same received quantity into active storage.
CREATE FUNCTION validate_shipment_return_putaway_pair() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE receipt shipment_return_receipts%ROWTYPE; disposition jsonb; destination uuid; quantity_out numeric(24,6); quantity_in numeric(24,6);
BEGIN
  IF NEW.source_type <> 'SHIPMENT_RETURN_PUTAWAY' THEN RETURN NEW; END IF;
  SELECT * INTO receipt FROM shipment_return_receipts WHERE tenant_id=NEW.tenant_id AND id=NEW.source_id;
  SELECT evidence INTO disposition FROM shipment_return_effective_states
    WHERE tenant_id=NEW.tenant_id AND return_receipt_id=NEW.source_id AND state='POSTED';
  IF receipt.id IS NULL OR disposition IS NULL THEN RAISE EXCEPTION 'shipment return putaway requires a posted quality disposition'; END IF;
  destination := (disposition->>'putawayLocationId')::uuid;
  IF destination IS NULL OR NOT EXISTS (
    SELECT 1 FROM inventory_locations WHERE tenant_id=NEW.tenant_id AND id=destination AND active AND location_type='STORAGE'
  ) THEN RAISE EXCEPTION 'shipment return putaway requires an active storage location'; END IF;
  SELECT coalesce(sum(quantity_delta) FILTER (WHERE movement_type='TRANSFER_OUT' AND location_id=receipt.quarantine_location_id),0),
         coalesce(sum(quantity_delta) FILTER (WHERE movement_type='TRANSFER_IN' AND location_id=destination),0)
    INTO quantity_out,quantity_in
    FROM inventory_movements WHERE tenant_id=NEW.tenant_id AND source_type='SHIPMENT_RETURN_PUTAWAY' AND source_id=NEW.source_id;
  IF NEW.item_version_id<>receipt.item_version_id OR NEW.lot_id<>receipt.return_lot_id OR
     quantity_out<>-receipt.quantity OR quantity_in<>receipt.quantity THEN
    RAISE EXCEPTION 'shipment return putaway must transfer the full received quantity';
  END IF;
  IF (NEW.movement_type='TRANSFER_OUT' AND NEW.location_id<>receipt.quarantine_location_id) OR
     (NEW.movement_type='TRANSFER_IN' AND NEW.location_id<>destination) OR
     NEW.movement_type NOT IN ('TRANSFER_OUT','TRANSFER_IN') THEN
    RAISE EXCEPTION 'shipment return putaway movement locations do not match its evidence';
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER shipment_return_putaway_pair_guard AFTER INSERT ON inventory_movements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_shipment_return_putaway_pair();

CREATE TRIGGER shipment_return_receipt_immutable BEFORE UPDATE OR DELETE ON shipment_return_receipts
FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();
CREATE TRIGGER shipment_return_event_immutable BEFORE UPDATE OR DELETE ON shipment_return_events
FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();

CREATE FUNCTION validate_shipment_return_quality_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_type = 'SHIPMENT_RETURN' AND NOT EXISTS (
    SELECT 1 FROM shipment_return_receipts r
    JOIN shipment_return_effective_states s ON s.tenant_id = r.tenant_id AND s.return_receipt_id = r.id
    WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.source_id
      AND r.return_lot_id = NEW.lot_id AND r.item_version_id = (
        SELECT p.item_version_id FROM quality_inspection_plan_versions v
        JOIN quality_inspection_plans p ON p.tenant_id = v.tenant_id AND p.id = v.inspection_plan_id
        WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.inspection_plan_version_id
      ) AND s.state = 'RECEIVED'
  ) THEN
    RAISE EXCEPTION 'shipment return inspection must reference its received quarantined lot';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipment_return_inspection_source_guard BEFORE INSERT ON quality_inspections
FOR EACH ROW EXECUTE FUNCTION validate_shipment_return_quality_source();

CREATE UNIQUE INDEX shipment_return_single_movement ON inventory_movements(tenant_id,source_id)
WHERE source_type='SHIPMENT_RETURN';
CREATE FUNCTION validate_shipment_return_movement_pair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_type='SHIPMENT_RETURN' AND NOT EXISTS (
    SELECT 1 FROM shipment_return_receipts r
    JOIN shipment_return_events e ON e.tenant_id=r.tenant_id AND e.return_receipt_id=r.id AND e.sequence=1 AND e.state='RECEIVED'
    WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.source_id
      AND r.return_lot_id=NEW.lot_id AND r.item_version_id=NEW.item_version_id
      AND r.quarantine_location_id=NEW.location_id AND r.quantity=NEW.quantity_delta
      AND NEW.movement_type='RETURN'
  ) THEN RAISE EXCEPTION 'shipment return movement requires its matching received return'; END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER shipment_return_movement_pair_guard AFTER INSERT ON inventory_movements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_shipment_return_movement_pair();

INSERT INTO permissions (capability, description)
VALUES ('shipment:return', 'Receive and post inspected shipment returns')
ON CONFLICT (capability) DO NOTHING;
INSERT INTO atomic_role_template_permissions (role_code, permission_id)
SELECT 'KT_WAREHOUSE_SHIPMENT_RELEASER', p.id FROM permissions p
WHERE p.capability = 'shipment:return' ON CONFLICT DO NOTHING;
SELECT provision_atomic_business_roles(id) FROM organizations
WHERE organization_type = 'COMPANY' AND deleted_at IS NULL;
