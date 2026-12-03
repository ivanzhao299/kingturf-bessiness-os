ALTER TABLE quality_inspections
  ADD COLUMN inspection_purpose text NOT NULL DEFAULT 'INITIAL'
    CHECK (inspection_purpose IN ('INITIAL', 'REINSPECTION'));

CREATE FUNCTION shipment_credit_is_current(p_approved boolean,p_valid_until timestamptz,p_as_of timestamptz)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(p_approved,false) AND p_valid_until IS NOT NULL AND p_valid_until>p_as_of
$$;

CREATE OR REPLACE FUNCTION shipment_line_gates(
  p_tenant uuid,p_order uuid,p_line uuid,p_production uuid,p_roll uuid,p_lot uuid,p_quantity numeric
) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'contractOk',EXISTS(SELECT 1 FROM sales_orders o JOIN contract_signature_evidence e ON e.tenant_id=o.tenant_id AND e.id=o.signature_evidence_id WHERE o.tenant_id=p_tenant AND o.id=p_order AND o.status='RELEASED'),
    'creditOk',EXISTS(SELECT 1 FROM sales_orders o JOIN effective_credit_decisions c ON c.tenant_id=o.tenant_id AND c.id=o.credit_decision_id WHERE o.tenant_id=p_tenant AND o.id=p_order AND shipment_credit_is_current(c.effective_status='APPROVED',c.valid_until,now())),
    'overdueOk',NOT EXISTS(SELECT 1 FROM ar_documents d JOIN ar_open_item_balances b ON b.tenant_id=d.tenant_id AND b.ar_document_id=d.id WHERE d.tenant_id=p_tenant AND d.sales_order_id=p_order AND d.document_type<>'CREDIT_NOTE' AND b.due_at<now() AND b.remaining_amount>0),
    'lineOk',EXISTS(SELECT 1 FROM sales_order_lines l JOIN sales_orders o ON o.tenant_id=l.tenant_id AND o.id=l.sales_order_id JOIN production_order_line_allocations a ON a.tenant_id=l.tenant_id AND a.sales_order_line_id=l.id AND a.production_order_id=p_production WHERE l.tenant_id=p_tenant AND l.id=p_line AND l.sales_order_id=p_order AND l.line_kind='PRODUCT' AND l.item_version_id=(SELECT item_version_id FROM production_orders WHERE tenant_id=p_tenant AND id=p_production) AND a.base_unit_code=l.base_unit_code AND a.base_quantity>=p_quantity),
    'qualityOk',EXISTS(SELECT 1 FROM inventory_lot_effective_quality q JOIN production_rolls r ON r.tenant_id=q.tenant_id AND r.lot_id=q.lot_id WHERE q.tenant_id=p_tenant AND q.lot_id=p_lot AND q.quality_status='RELEASED' AND r.id=p_roll),
    'productionOk',EXISTS(SELECT 1 FROM production_orders p JOIN production_order_effective_states s ON s.tenant_id=p.tenant_id AND s.production_order_id=p.id WHERE p.tenant_id=p_tenant AND p.id=p_production AND s.state IN('COMPLETED','CLOSED')),
    'costOk',EXISTS(SELECT 1 FROM production_cost_current_runs c WHERE c.tenant_id=p_tenant AND c.production_order_id=p_production AND c.state='APPROVED' AND c.bom_version_id IS NOT DISTINCT FROM c.order_bom_version_id),
    'quantityOk',EXISTS(SELECT 1 FROM production_rolls r WHERE r.tenant_id=p_tenant AND r.id=p_roll AND r.lot_id=p_lot AND r.production_order_id=p_production AND r.quantity=p_quantity),
    'stockOk',(SELECT coalesce(sum(b.quantity),0)>=p_quantity FROM inventory_balances b WHERE b.tenant_id=p_tenant AND b.lot_id=p_lot)
  )
$$;

CREATE OR REPLACE FUNCTION validate_lot_quality_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous quality_disposition_state; expected integer; inspection_state quality_inspection_state;
        failed integer; inspection_lot uuid; purpose text; source_kind text; source_key uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.lot_id::text,0));
  SELECT state,sequence+1 INTO previous,expected FROM inventory_lot_quality_events
    WHERE tenant_id=NEW.tenant_id AND lot_id=NEW.lot_id ORDER BY sequence DESC LIMIT 1 FOR UPDATE;
  IF previous IS NULL THEN
    IF NEW.sequence<>1 OR NEW.state<>'QUARANTINE' THEN RAISE EXCEPTION 'lot quality ledger must begin at QUARANTINE sequence 1'; END IF;
  ELSE
    IF NEW.sequence<>expected THEN RAISE EXCEPTION 'lot quality event sequence must be contiguous'; END IF;
    IF previous='RELEASED' THEN
      SELECT q.inspection_purpose,q.source_type,q.source_id,s.state,q.lot_id
        INTO purpose,source_kind,source_key,inspection_state,inspection_lot
        FROM quality_inspections q JOIN quality_inspection_effective_states s
          ON s.tenant_id=q.tenant_id AND s.inspection_id=q.id
        WHERE q.tenant_id=NEW.tenant_id AND q.id=NEW.inspection_id;
      IF NEW.state<>'QUARANTINE' OR NEW.inspection_id IS NULL OR purpose<>'REINSPECTION'
        OR source_kind<>'PRODUCTION_ROLL' OR inspection_state<>'OPEN' OR inspection_lot<>NEW.lot_id
        OR NOT EXISTS (
          SELECT 1 FROM production_rolls r
          JOIN warehouse_issues wi ON wi.tenant_id=r.tenant_id AND wi.production_roll_id=r.id AND wi.lot_id=r.lot_id
          JOIN warehouse_issue_effective_states wis ON wis.tenant_id=wi.tenant_id AND wis.warehouse_issue_id=wi.id AND wis.state='POSTED'
          JOIN shipments sh ON sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id
          JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id AND ss.state='CONFIRMED'
          WHERE r.tenant_id=NEW.tenant_id AND r.id=source_key AND r.lot_id=NEW.lot_id
            AND NOT EXISTS (SELECT 1 FROM shipment_events se WHERE se.tenant_id=sh.tenant_id
              AND se.shipment_id=sh.id AND se.state IN ('DISPATCHED','IN_TRANSIT','DELIVERED'))
        ) THEN RAISE EXCEPTION 'released lot reinspection requires a posted issue and confirmed undeparted shipment'; END IF;
    ELSIF previous='QUARANTINE' THEN
      IF NEW.state NOT IN('RELEASED','REJECTED') OR NEW.inspection_id IS NULL THEN
        RAISE EXCEPTION 'quarantined lot requires inspected release or rejection';
      END IF;
      SELECT s.state,q.lot_id INTO inspection_state,inspection_lot FROM quality_inspections q
        JOIN quality_inspection_effective_states s ON s.tenant_id=q.tenant_id AND s.inspection_id=q.id
        WHERE q.tenant_id=NEW.tenant_id AND q.id=NEW.inspection_id;
      IF inspection_state<>'COMPLETED' OR inspection_lot<>NEW.lot_id THEN
        RAISE EXCEPTION 'lot disposition requires its completed inspection';
      END IF;
      SELECT count(*) INTO failed FROM quality_inspection_results
        WHERE tenant_id=NEW.tenant_id AND inspection_id=NEW.inspection_id AND NOT passed;
      IF NEW.state='RELEASED' AND failed>0 THEN RAISE EXCEPTION 'failed inspection cannot release lot'; END IF;
    ELSE
      RAISE EXCEPTION 'dispositioned lot quality is immutable';
    END IF;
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
      WHERE tenant_id=NEW.tenant_id AND shipment_id=NEW.shipment_id ORDER BY sequence DESC LIMIT 1 FOR UPDATE;
    IF previous IS NULL THEN
      IF NEW.sequence<>1 OR NOT (NEW.state::text='CONFIRMED' OR
        (NEW.state='DISPATCHED' AND EXISTS (SELECT 1 FROM shipments sh WHERE sh.tenant_id=NEW.tenant_id AND sh.id=NEW.shipment_id AND sh.warehouse_issue_id IS NULL)))
      THEN RAISE EXCEPTION 'new shipment ledger must begin at CONFIRMED'; END IF;
    ELSE
      IF NEW.sequence<>expected THEN RAISE EXCEPTION 'shipment event sequence must be contiguous'; END IF;
      IF previous::text='CONFIRMED' AND NEW.state::text NOT IN('DISPATCHED','CANCELLED') THEN RAISE EXCEPTION 'confirmed shipment can only dispatch or cancel'; END IF;
      IF previous='DISPATCHED' AND NEW.state NOT IN('IN_TRANSIT','DELIVERED') THEN RAISE EXCEPTION 'invalid shipment transition'; END IF;
      IF previous='IN_TRANSIT' AND NEW.state<>'DELIVERED' THEN RAISE EXCEPTION 'in-transit shipment can only be delivered'; END IF;
      IF previous='DELIVERED' OR previous::text='CANCELLED' THEN RAISE EXCEPTION 'terminal shipment is immutable'; END IF;
    END IF;
    IF NEW.state='DISPATCHED' THEN
      IF NOT (NEW.evidence ? 'paymentGate') THEN RAISE EXCEPTION 'dispatch requires payment gate evidence'; END IF;
      DECLARE current_gate jsonb; line_gate jsonb; order_key uuid; lot_key uuid;
              line_key uuid; production_key uuid; roll_key uuid; quantity_key numeric;
              issue_key uuid; quality_state text;
      BEGIN
        SELECT r.sales_order_id,wi.lot_id,r.sales_order_line_id,r.production_order_id,
               r.production_roll_id,r.requested_quantity,wi.id
          INTO order_key,lot_key,line_key,production_key,roll_key,quantity_key,issue_key
          FROM shipments sh
          JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
          JOIN warehouse_issues wi ON wi.tenant_id=sh.tenant_id AND wi.id=sh.warehouse_issue_id
          JOIN warehouse_issue_effective_states wis ON wis.tenant_id=wi.tenant_id
            AND wis.warehouse_issue_id=wi.id AND wis.state='POSTED'
          WHERE sh.tenant_id=NEW.tenant_id AND sh.id=NEW.shipment_id
            AND r.sales_order_line_id=wi.sales_order_line_id
            AND r.production_roll_id=wi.production_roll_id
            AND r.production_order_id=wi.production_order_id
            AND r.finished_lot_id=wi.lot_id AND r.requested_quantity=wi.quantity
            AND EXISTS (SELECT 1 FROM inventory_movements m
              WHERE m.tenant_id=wi.tenant_id AND m.source_type='WAREHOUSE_ISSUE'
                AND m.source_id=wi.id AND m.lot_id=wi.lot_id
                AND m.location_id=wi.location_id AND m.quantity_delta=-wi.quantity
                AND m.movement_type='ISSUE');
        IF order_key IS NULL THEN RAISE EXCEPTION 'shipment dispatch source assignment changed'; END IF;
        PERFORM 1 FROM sales_orders WHERE tenant_id=NEW.tenant_id AND id=order_key FOR UPDATE;
        PERFORM 1 FROM sales_order_lines WHERE tenant_id=NEW.tenant_id AND id=line_key FOR UPDATE;
        PERFORM 1 FROM production_orders WHERE tenant_id=NEW.tenant_id AND id=production_key FOR UPDATE;
        PERFORM 1 FROM production_rolls WHERE tenant_id=NEW.tenant_id AND id=roll_key FOR UPDATE;
        PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||lot_key::text,0));
        line_gate:=shipment_line_gates(NEW.tenant_id,order_key,line_key,production_key,roll_key,lot_key,quantity_key);
        IF line_gate->>'contractOk' IS DISTINCT FROM 'true'
        THEN RAISE EXCEPTION 'shipment dispatch contract gate failed'; END IF;
        IF line_gate->>'productionOk' IS DISTINCT FROM 'true'
        THEN RAISE EXCEPTION 'shipment dispatch production gate failed'; END IF;
        IF line_gate->>'costOk' IS DISTINCT FROM 'true'
        THEN RAISE EXCEPTION 'shipment dispatch cost gate failed'; END IF;
        IF line_gate->>'lineOk' IS DISTINCT FROM 'true' OR line_gate->>'quantityOk' IS DISTINCT FROM 'true'
        THEN RAISE EXCEPTION 'shipment dispatch sales line gate failed'; END IF;
        SELECT shipment_payment_gate(NEW.tenant_id,order_key,'SHIPMENT') INTO current_gate;
        IF (current_gate->>'eligible')::boolean IS DISTINCT FROM true OR NEW.evidence->'paymentGate' IS DISTINCT FROM current_gate
        THEN RAISE EXCEPTION 'shipment payment gate changed before dispatch'; END IF;
        IF line_gate->>'creditOk' IS DISTINCT FROM 'true'
        THEN RAISE EXCEPTION 'shipment credit decision is not approved or current'; END IF;
        IF line_gate->>'overdueOk' IS DISTINCT FROM 'true'
        THEN RAISE EXCEPTION 'shipment has overdue receivable'; END IF;
        SELECT quality_status INTO quality_state FROM inventory_lot_effective_quality
          WHERE tenant_id=NEW.tenant_id AND lot_id=lot_key;
        IF quality_state IS DISTINCT FROM 'RELEASED' THEN RAISE EXCEPTION 'shipment roll quality is not released'; END IF;
      END;
    END IF;
    IF NEW.state='DELIVERED' AND NOT (NEW.evidence ? 'receiverName' AND NEW.evidence ? 'receivedAt' AND NEW.evidence ? 'proofReference')
    THEN RAISE EXCEPTION 'delivery requires receiver, timestamp, and proof reference'; END IF;
  END IF;
  RETURN NEW;
END $$;
