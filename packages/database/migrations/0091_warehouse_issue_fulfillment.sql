ALTER TABLE shipment_release_requests
  ADD COLUMN sales_order_line_id uuid,
  ADD COLUMN production_roll_id uuid,
  ADD COLUMN request_hash char(64);
ALTER TABLE shipment_release_requests
  ADD CONSTRAINT shipment_release_sales_order_line_fk FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  ADD CONSTRAINT shipment_release_production_roll_fk FOREIGN KEY(production_roll_id,tenant_id) REFERENCES production_rolls(id,tenant_id),
  ADD CONSTRAINT shipment_release_order_allocation_fk FOREIGN KEY(tenant_id,production_order_id,sales_order_line_id)
    REFERENCES production_order_line_allocations(tenant_id,production_order_id,sales_order_line_id);

CREATE TYPE warehouse_issue_state AS ENUM('DRAFT','POSTED','CANCELLED');

CREATE TABLE warehouse_issues(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,issue_number text NOT NULL,
  release_request_id uuid NOT NULL,sales_order_line_id uuid NOT NULL,production_roll_id uuid NOT NULL,
  item_version_id uuid NOT NULL,lot_id uuid NOT NULL,location_id uuid NOT NULL,quantity numeric(24,6) NOT NULL CHECK(quantity>0),
  created_by uuid NOT NULL,correlation_id uuid NOT NULL,idempotency_key text NOT NULL,canonical_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,tenant_id),UNIQUE(tenant_id,issue_number),UNIQUE(tenant_id,idempotency_key),
  FOREIGN KEY(release_request_id,tenant_id) REFERENCES shipment_release_requests(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(production_roll_id,tenant_id) REFERENCES production_rolls(id,tenant_id),
  FOREIGN KEY(item_version_id,tenant_id) REFERENCES manufacturing_item_versions(id,tenant_id),
  FOREIGN KEY(lot_id,tenant_id) REFERENCES inventory_lots(id,tenant_id),
  FOREIGN KEY(location_id,tenant_id) REFERENCES inventory_locations(id,tenant_id),
  FOREIGN KEY(created_by,tenant_id) REFERENCES employees(id,company_id)
);
CREATE TABLE warehouse_issue_events(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,warehouse_issue_id uuid NOT NULL,
  sequence integer NOT NULL CHECK(sequence>0),state warehouse_issue_state NOT NULL,reason text NOT NULL,
  evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object'),actor_id uuid NOT NULL,correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL,canonical_hash char(64) NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),UNIQUE(tenant_id,warehouse_issue_id,sequence),UNIQUE(tenant_id,idempotency_key),
  FOREIGN KEY(warehouse_issue_id,tenant_id) REFERENCES warehouse_issues(id,tenant_id),
  FOREIGN KEY(actor_id,tenant_id) REFERENCES employees(id,company_id)
);
CREATE VIEW warehouse_issue_effective_states AS
SELECT i.tenant_id,i.id warehouse_issue_id,e.state,e.sequence,e.reason,e.evidence,e.actor_id,e.created_at
FROM warehouse_issues i JOIN LATERAL(SELECT * FROM warehouse_issue_events e WHERE e.tenant_id=i.tenant_id AND e.warehouse_issue_id=i.id ORDER BY e.sequence DESC LIMIT 1)e ON true;

ALTER TABLE shipments
  ADD COLUMN warehouse_issue_id uuid,
  ADD COLUMN dispatched_quantity numeric(24,6) CHECK(dispatched_quantity>0),
  ADD COLUMN payment_plan_version_id uuid,
  ADD COLUMN payment_stage_number integer CHECK(payment_stage_number>0),
  ADD COLUMN payment_stage_code text,
  ADD COLUMN payment_gate_snapshot jsonb,
  ADD CONSTRAINT shipment_issue_fk FOREIGN KEY(warehouse_issue_id,tenant_id) REFERENCES warehouse_issues(id,tenant_id),
  ADD CONSTRAINT shipment_payment_plan_fk FOREIGN KEY(payment_plan_version_id,tenant_id) REFERENCES contract_payment_plan_versions(id,tenant_id),
  ADD CONSTRAINT shipment_payment_stage_snapshot_complete CHECK(
    (warehouse_issue_id IS NULL AND dispatched_quantity IS NULL AND payment_plan_version_id IS NULL AND payment_stage_number IS NULL AND payment_stage_code IS NULL AND payment_gate_snapshot IS NULL)
    OR (warehouse_issue_id IS NOT NULL AND dispatched_quantity IS NOT NULL AND payment_plan_version_id IS NOT NULL AND payment_stage_number IS NOT NULL AND payment_stage_code IS NOT NULL AND payment_gate_snapshot IS NOT NULL AND jsonb_typeof(payment_gate_snapshot)='object')
  );
CREATE UNIQUE INDEX shipment_one_dispatch_per_issue ON shipments(tenant_id,warehouse_issue_id) WHERE warehouse_issue_id IS NOT NULL;

CREATE FUNCTION shipment_line_gates(p_tenant uuid,p_order uuid,p_line uuid,p_production uuid,p_roll uuid,p_lot uuid,p_quantity numeric)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'contractOk',EXISTS(SELECT 1 FROM sales_orders o JOIN contract_signature_evidence e ON e.tenant_id=o.tenant_id AND e.id=o.signature_evidence_id WHERE o.tenant_id=p_tenant AND o.id=p_order AND o.status='RELEASED'),
    'creditOk',EXISTS(SELECT 1 FROM sales_orders o JOIN effective_credit_decisions c ON c.tenant_id=o.tenant_id AND c.id=o.credit_decision_id WHERE o.tenant_id=p_tenant AND o.id=p_order AND c.effective_status='APPROVED' AND c.valid_until>now()),
    'overdueOk',NOT EXISTS(SELECT 1 FROM ar_documents d JOIN ar_open_item_balances b ON b.tenant_id=d.tenant_id AND b.ar_document_id=d.id WHERE d.tenant_id=p_tenant AND d.sales_order_id=p_order AND d.document_type<>'CREDIT_NOTE' AND b.due_at<now() AND b.remaining_amount>0),
    'lineOk',EXISTS(SELECT 1 FROM sales_order_lines l JOIN sales_orders o ON o.tenant_id=l.tenant_id AND o.id=l.sales_order_id JOIN production_order_line_allocations a ON a.tenant_id=l.tenant_id AND a.sales_order_line_id=l.id AND a.production_order_id=p_production WHERE l.tenant_id=p_tenant AND l.id=p_line AND l.sales_order_id=p_order AND l.line_kind='PRODUCT' AND l.item_version_id=(SELECT item_version_id FROM production_orders WHERE tenant_id=p_tenant AND id=p_production) AND a.base_unit_code=l.base_unit_code AND a.base_quantity>=p_quantity),
    'qualityOk',EXISTS(SELECT 1 FROM inventory_lot_effective_quality q JOIN production_rolls r ON r.tenant_id=q.tenant_id AND r.lot_id=q.lot_id WHERE q.tenant_id=p_tenant AND q.lot_id=p_lot AND q.quality_status='RELEASED' AND r.id=p_roll),
    'productionOk',EXISTS(SELECT 1 FROM production_orders p JOIN production_order_effective_states s ON s.tenant_id=p.tenant_id AND s.production_order_id=p.id WHERE p.tenant_id=p_tenant AND p.id=p_production AND s.state IN('COMPLETED','CLOSED')),
    'costOk',EXISTS(SELECT 1 FROM production_cost_current_runs c WHERE c.tenant_id=p_tenant AND c.production_order_id=p_production AND c.state='APPROVED' AND c.bom_version_id IS NOT DISTINCT FROM c.order_bom_version_id),
    'quantityOk',EXISTS(SELECT 1 FROM production_rolls r WHERE r.tenant_id=p_tenant AND r.id=p_roll AND r.lot_id=p_lot AND r.production_order_id=p_production AND r.quantity=p_quantity),
    'stockOk',(SELECT coalesce(sum(b.quantity),0)>=p_quantity FROM inventory_balances b WHERE b.tenant_id=p_tenant AND b.lot_id=p_lot)
  )
$$;

CREATE OR REPLACE FUNCTION validate_shipment_release_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE gates jsonb; payment_gate jsonb;
BEGIN
  IF NEW.sales_order_line_id IS NULL OR NEW.production_roll_id IS NULL THEN RAISE EXCEPTION 'shipment request requires exact sales line and finished roll'; END IF;
  SELECT shipment_line_gates(NEW.tenant_id,NEW.sales_order_id,NEW.sales_order_line_id,NEW.production_order_id,NEW.production_roll_id,NEW.finished_lot_id,NEW.requested_quantity) INTO gates;
  SELECT shipment_payment_gate(NEW.tenant_id,NEW.sales_order_id,'ORDER_RELEASE') INTO payment_gate;
  IF NEW.requested_quantity IS DISTINCT FROM (SELECT quantity FROM production_rolls WHERE tenant_id=NEW.tenant_id AND id=NEW.production_roll_id) THEN RAISE EXCEPTION 'shipment request must use whole finished roll quantity'; END IF;
  IF (payment_gate->>'eligible')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'shipment payment stage is not met'; END IF;
  IF gates->>'contractOk' IS DISTINCT FROM 'true' OR gates->>'creditOk' IS DISTINCT FROM 'true' OR gates->>'overdueOk' IS DISTINCT FROM 'true' OR gates->>'lineOk' IS DISTINCT FROM 'true' OR gates->>'qualityOk' IS DISTINCT FROM 'true' OR gates->>'productionOk' IS DISTINCT FROM 'true' OR gates->>'costOk' IS DISTINCT FROM 'true' OR gates->>'quantityOk' IS DISTINCT FROM 'true' OR gates->>'stockOk' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'shipment request contains a failed gate'; END IF;
  IF (NEW.gate_snapshot->'payment') IS DISTINCT FROM payment_gate THEN RAISE EXCEPTION 'shipment payment snapshot does not match server evidence'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION validate_shipment_release_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous shipment_release_state; expected integer; req shipment_release_requests%ROWTYPE; requester uuid; gates jsonb; payment_gate jsonb; line_quantity numeric(24,6); line_used numeric(24,6); allocation_quantity numeric(24,6); allocation_used numeric(24,6);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.release_request_id::text,0));
  SELECT state,sequence+1 INTO previous,expected FROM shipment_release_events WHERE tenant_id=NEW.tenant_id AND release_request_id=NEW.release_request_id ORDER BY sequence DESC LIMIT 1 FOR UPDATE;
  IF previous IS NULL THEN
    IF NEW.sequence<>1 OR NEW.state NOT IN('READY','EXCEPTION_PENDING') THEN
      RAISE EXCEPTION 'release ledger must begin at READY or EXCEPTION_PENDING';
    END IF;
    IF (NEW.state='READY') IS DISTINCT FROM
       (coalesce(jsonb_array_length((SELECT gate_snapshot->'failures' FROM shipment_release_requests WHERE tenant_id=NEW.tenant_id AND id=NEW.release_request_id)),0)=0) THEN
      RAISE EXCEPTION 'release initial state must match gate failures';
    END IF;
  ELSE
    IF NEW.sequence<>expected THEN RAISE EXCEPTION 'release event sequence must be contiguous'; END IF;
    IF previous='READY' AND NEW.state<>'RELEASED' THEN RAISE EXCEPTION 'ready release can only be released'; END IF;
    IF previous='EXCEPTION_PENDING' AND NEW.state NOT IN('APPROVED','REJECTED') THEN RAISE EXCEPTION 'exception requires approval decision'; END IF;
    IF previous='APPROVED' AND NEW.state<>'RELEASED' THEN RAISE EXCEPTION 'approved exception can only be released'; END IF;
    IF previous IN('REJECTED','RELEASED') THEN RAISE EXCEPTION 'terminal release state is immutable'; END IF;
  END IF;
  IF NEW.state IN('APPROVED','REJECTED') THEN
    SELECT created_by INTO requester FROM shipment_release_requests WHERE tenant_id=NEW.tenant_id AND id=NEW.release_request_id;
    IF requester=NEW.actor_id THEN RAISE EXCEPTION 'shipment requester cannot approve own exception'; END IF;
  END IF;
  IF NEW.state='RELEASED' THEN
    SELECT * INTO req FROM shipment_release_requests WHERE tenant_id=NEW.tenant_id AND id=NEW.release_request_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'shipment release request not found'; END IF;
    IF req.sales_order_line_id IS NOT NULL AND req.production_roll_id IS NOT NULL THEN
      PERFORM 1 FROM sales_order_lines WHERE tenant_id=req.tenant_id AND id=req.sales_order_line_id FOR UPDATE;
      SELECT base_quantity INTO line_quantity FROM sales_order_lines WHERE tenant_id=req.tenant_id AND id=req.sales_order_line_id;
      SELECT base_quantity INTO allocation_quantity FROM production_order_line_allocations WHERE tenant_id=req.tenant_id AND production_order_id=req.production_order_id AND sales_order_line_id=req.sales_order_line_id;
      SELECT coalesce(sum(r.requested_quantity),0) INTO line_used FROM shipment_release_requests r JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id WHERE r.tenant_id=req.tenant_id AND r.sales_order_line_id=req.sales_order_line_id AND s.state='RELEASED';
      SELECT coalesce(sum(r.requested_quantity),0) INTO allocation_used FROM shipment_release_requests r JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id WHERE r.tenant_id=req.tenant_id AND r.production_order_id=req.production_order_id AND r.sales_order_line_id=req.sales_order_line_id AND s.state='RELEASED';
      IF line_used+req.requested_quantity>line_quantity OR allocation_used+req.requested_quantity>allocation_quantity THEN RAISE EXCEPTION 'shipment quota exceeds remaining sales line allocation'; END IF;
      gates:=shipment_line_gates(req.tenant_id,req.sales_order_id,req.sales_order_line_id,req.production_order_id,req.production_roll_id,req.finished_lot_id,req.requested_quantity);
      IF gates->>'contractOk' IS DISTINCT FROM 'true' OR gates->>'creditOk' IS DISTINCT FROM 'true' OR gates->>'overdueOk' IS DISTINCT FROM 'true' OR gates->>'lineOk' IS DISTINCT FROM 'true' OR gates->>'qualityOk' IS DISTINCT FROM 'true' OR gates->>'productionOk' IS DISTINCT FROM 'true' OR gates->>'costOk' IS DISTINCT FROM 'true' OR gates->>'quantityOk' IS DISTINCT FROM 'true' OR gates->>'stockOk' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'shipment release gates changed'; END IF;
      payment_gate:=shipment_payment_gate(req.tenant_id,req.sales_order_id,'ORDER_RELEASE');
      IF (payment_gate->>'eligible')::boolean IS DISTINCT FROM true OR payment_gate->>'planVersionId' IS DISTINCT FROM (req.gate_snapshot->'payment'->>'planVersionId') OR payment_gate->>'stageNumber' IS DISTINCT FROM (req.gate_snapshot->'payment'->>'stageNumber') THEN RAISE EXCEPTION 'shipment payment stage is not met'; END IF;
    ELSIF previous<>'APPROVED' THEN
      RAISE EXCEPTION 'legacy shipment release requires an approved exception';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION validate_warehouse_issue_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous warehouse_issue_state; expected integer; issue warehouse_issues%ROWTYPE; request shipment_release_requests%ROWTYPE; gates jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.warehouse_issue_id::text,0));
  SELECT state,sequence+1 INTO previous,expected FROM warehouse_issue_events WHERE tenant_id=NEW.tenant_id AND warehouse_issue_id=NEW.warehouse_issue_id ORDER BY sequence DESC LIMIT 1 FOR UPDATE;
  SELECT * INTO issue FROM warehouse_issues WHERE tenant_id=NEW.tenant_id AND id=NEW.warehouse_issue_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'warehouse issue not found'; END IF;
  IF previous IS NULL THEN IF NEW.sequence<>1 OR NEW.state<>'DRAFT' THEN RAISE EXCEPTION 'warehouse issue ledger must begin at DRAFT'; END IF;
  ELSE
    IF NEW.sequence<>expected THEN RAISE EXCEPTION 'warehouse issue event sequence must be contiguous'; END IF;
    IF previous='DRAFT' AND NEW.state NOT IN('POSTED','CANCELLED') THEN RAISE EXCEPTION 'draft warehouse issue can only post or cancel'; END IF;
    IF previous IN('POSTED','CANCELLED') THEN RAISE EXCEPTION 'warehouse issue is terminal'; END IF;
  END IF;
  IF NEW.state='POSTED' THEN
    SELECT * INTO request FROM shipment_release_requests WHERE tenant_id=issue.tenant_id AND id=issue.release_request_id FOR UPDATE;
    IF (SELECT state FROM shipment_release_effective_states WHERE tenant_id=issue.tenant_id AND release_request_id=issue.release_request_id) IS DISTINCT FROM 'RELEASED' THEN RAISE EXCEPTION 'warehouse issue requires released quota'; END IF;
    gates:=shipment_line_gates(request.tenant_id,request.sales_order_id,request.sales_order_line_id,request.production_order_id,request.production_roll_id,request.finished_lot_id,issue.quantity);
    IF gates->>'contractOk' IS DISTINCT FROM 'true' OR gates->>'creditOk' IS DISTINCT FROM 'true' OR gates->>'overdueOk' IS DISTINCT FROM 'true' OR gates->>'lineOk' IS DISTINCT FROM 'true' OR gates->>'qualityOk' IS DISTINCT FROM 'true' OR gates->>'productionOk' IS DISTINCT FROM 'true' OR gates->>'costOk' IS DISTINCT FROM 'true' OR gates->>'quantityOk' IS DISTINCT FROM 'true' OR gates->>'stockOk' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'warehouse issue gates changed'; END IF;
    IF shipment_payment_gate_ok(request.tenant_id,request.sales_order_id,'ORDER_RELEASE') IS DISTINCT FROM true THEN RAISE EXCEPTION 'shipment payment stage is not met'; END IF;
    IF EXISTS(SELECT 1 FROM warehouse_issues wi JOIN warehouse_issue_effective_states ws ON ws.tenant_id=wi.tenant_id AND ws.warehouse_issue_id=wi.id WHERE wi.tenant_id=issue.tenant_id AND wi.release_request_id=issue.release_request_id AND ws.state='POSTED' AND wi.id<>issue.id) THEN RAISE EXCEPTION 'shipment quota is already posted'; END IF;
    IF (SELECT coalesce(sum(quantity),0) FROM inventory_balances WHERE tenant_id=issue.tenant_id AND lot_id=issue.lot_id AND location_id=issue.location_id)<issue.quantity THEN RAISE EXCEPTION 'inventory movement cannot create negative lot balance'; END IF;
    INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
    VALUES(issue.tenant_id,'ISSUE',issue.item_version_id,issue.lot_id,issue.location_id,-issue.quantity,now(),'WAREHOUSE_ISSUE',issue.id,issue.canonical_hash,NEW.actor_id,NEW.correlation_id);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER shipment_release_request_guard ON shipment_release_requests;
CREATE TRIGGER shipment_release_request_guard BEFORE INSERT ON shipment_release_requests FOR EACH ROW EXECUTE FUNCTION validate_shipment_release_request();
CREATE TRIGGER warehouse_issue_event_guard BEFORE INSERT ON warehouse_issue_events FOR EACH ROW EXECUTE FUNCTION validate_warehouse_issue_event();
CREATE TRIGGER protect_warehouse_issue BEFORE UPDATE OR DELETE ON warehouse_issues FOR EACH ROW EXECUTE FUNCTION protect_shipment_evidence();
CREATE TRIGGER protect_warehouse_issue_event BEFORE UPDATE OR DELETE ON warehouse_issue_events FOR EACH ROW EXECUTE FUNCTION protect_shipment_evidence();

CREATE FUNCTION validate_warehouse_issue_movement_pair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_type='WAREHOUSE_ISSUE' AND NOT EXISTS(
    SELECT 1 FROM warehouse_issues i
    JOIN warehouse_issue_effective_states s ON s.tenant_id=i.tenant_id AND s.warehouse_issue_id=i.id AND s.state='POSTED'
    WHERE i.tenant_id=NEW.tenant_id AND i.id=NEW.source_id AND i.item_version_id=NEW.item_version_id
      AND i.lot_id=NEW.lot_id AND i.location_id=NEW.location_id AND i.quantity=-NEW.quantity_delta
      AND NEW.movement_type='ISSUE'
  ) THEN RAISE EXCEPTION 'warehouse issue movement requires one posted matching issue'; END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER warehouse_issue_movement_pair_guard AFTER INSERT ON inventory_movements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_warehouse_issue_movement_pair();

CREATE FUNCTION validate_shipment_dispatch_issue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE issue_state warehouse_issue_state; issue_quantity numeric(24,6); request_id uuid; order_id uuid; payment jsonb;
BEGIN
  IF NEW.warehouse_issue_id IS NULL OR NEW.dispatched_quantity IS NULL OR NEW.payment_plan_version_id IS NULL OR NEW.payment_stage_number IS NULL OR NEW.payment_stage_code IS NULL OR NEW.payment_gate_snapshot IS NULL THEN RAISE EXCEPTION 'new shipment requires posted warehouse issue and payment snapshot'; END IF;
  SELECT state INTO issue_state FROM warehouse_issue_effective_states WHERE tenant_id=NEW.tenant_id AND warehouse_issue_id=NEW.warehouse_issue_id;
  SELECT quantity,release_request_id INTO issue_quantity,request_id FROM warehouse_issues WHERE tenant_id=NEW.tenant_id AND id=NEW.warehouse_issue_id;
  IF issue_state IS DISTINCT FROM 'POSTED' THEN RAISE EXCEPTION 'shipment requires posted warehouse issue'; END IF;
  IF NEW.dispatched_quantity IS DISTINCT FROM issue_quantity THEN RAISE EXCEPTION 'shipment quantity must match posted issue'; END IF;
  IF NEW.release_request_id IS DISTINCT FROM request_id THEN RAISE EXCEPTION 'shipment issue release mismatch'; END IF;
  SELECT sales_order_id INTO order_id FROM shipment_release_requests WHERE tenant_id=NEW.tenant_id AND id=request_id;
  SELECT shipment_payment_gate(NEW.tenant_id,order_id,'SHIPMENT') INTO payment;
  IF (payment->>'eligible')::boolean IS DISTINCT FROM true OR payment->>'planVersionId' IS DISTINCT FROM NEW.payment_plan_version_id::text OR (payment->>'stageNumber')::integer IS DISTINCT FROM NEW.payment_stage_number OR payment->>'stageCode' IS DISTINCT FROM NEW.payment_stage_code OR payment IS DISTINCT FROM NEW.payment_gate_snapshot THEN RAISE EXCEPTION 'shipment payment stage snapshot does not match server evidence'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipment_issue_guard BEFORE INSERT ON shipments FOR EACH ROW EXECUTE FUNCTION validate_shipment_dispatch_issue();

INSERT INTO permissions(capability,description) VALUES ('warehouse:issue','Create and post physical warehouse issues') ON CONFLICT(capability) DO NOTHING;
INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT 'KT_WAREHOUSE_SHIPMENT_RELEASER',p.id FROM permissions p WHERE p.capability='warehouse:issue' ON CONFLICT DO NOTHING;
SELECT provision_atomic_business_roles(id) FROM organizations WHERE organization_type='COMPANY' AND deleted_at IS NULL;
