-- Bind each active shipment to its own available stage from the signed payment plan.
-- A cancelled ticket keeps its history and no longer reserves that payment stage.
CREATE FUNCTION shipment_payment_gate_for_stage(
  requested_tenant uuid,
  requested_order uuid,
  requested_due_event text,
  requested_stage_number integer
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  order_row record;
  stage_row record;
  paid numeric(24,6);
BEGIN
  IF requested_due_event IS NULL OR requested_due_event NOT IN ('ORDER_RELEASE','SHIPMENT') THEN
    RETURN jsonb_build_object('eligible',false,'reason','UNSUPPORTED_DUE_EVENT');
  END IF;
  IF requested_stage_number IS NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(requested_tenant::text||':'||requested_order::text,0)
    );
  END IF;

  SELECT o.payment_plan_version_id,o.currency,o.total,p.signed_total,p.currency plan_currency
    INTO order_row
    FROM sales_orders o
    JOIN contract_payment_plan_versions p ON p.tenant_id=o.tenant_id AND p.id=o.payment_plan_version_id
    JOIN contract_signature_evidence se ON se.tenant_id=o.tenant_id AND se.id=o.signature_evidence_id
      AND se.contract_revision_id=o.contract_revision_id AND se.payment_plan_version_id=p.id
    WHERE o.tenant_id=requested_tenant AND o.id=requested_order;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible',false,'reason','SIGNED_PAYMENT_PLAN_REQUIRED');
  END IF;
  IF order_row.payment_plan_version_id IS NULL OR order_row.currency<>order_row.plan_currency
     OR order_row.total<>order_row.signed_total THEN
    RETURN jsonb_build_object('eligible',false,'reason','SIGNED_PAYMENT_PLAN_REQUIRED');
  END IF;

  SELECT coalesce(sum(a.amount),0)::numeric(24,6) INTO paid
    FROM ar_documents d
    JOIN ar_open_items oi ON oi.tenant_id=d.tenant_id AND oi.ar_document_id=d.id
    JOIN allocation_entries a ON a.tenant_id=oi.tenant_id AND a.ar_open_item_id=oi.id
    WHERE d.tenant_id=requested_tenant AND d.sales_order_id=requested_order
      AND d.document_type='INVOICE' AND d.currency=order_row.plan_currency
      AND a.currency=order_row.plan_currency;

  IF requested_due_event='ORDER_RELEASE' THEN
    SELECT s.stage_number,s.stage_code,s.currency,s.cumulative_due_amount
      INTO stage_row
      FROM contract_payment_plan_stages s
      WHERE s.tenant_id=requested_tenant AND s.plan_version_id=order_row.payment_plan_version_id
        AND s.due_event='ORDER_RELEASE'
      ORDER BY s.stage_number DESC LIMIT 1;
  ELSE
    IF requested_stage_number IS NULL AND EXISTS (
      SELECT 1 FROM shipments sh
      JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
      LEFT JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
      WHERE sh.tenant_id=requested_tenant AND r.sales_order_id=requested_order
        AND sh.payment_stage_number IS NULL
        AND (sh.dispatched_at IS NOT NULL OR ss.state::text IN ('DISPATCHED','IN_TRANSIT','DELIVERED'))
    ) THEN
      RETURN jsonb_build_object('eligible',false,'reason','HISTORICAL_SHIPMENT_STAGE_UNRESOLVED');
    END IF;
    -- Confirmation reserves a stage while its ticket is active. Cancellation releases
    -- the slot; a confirmed ticket's departure always checks its own reserved stage.
    SELECT s.stage_number,s.stage_code,s.currency,s.cumulative_due_amount
      INTO stage_row
      FROM contract_payment_plan_stages s
      WHERE s.tenant_id=requested_tenant AND s.plan_version_id=order_row.payment_plan_version_id
        AND s.due_event='SHIPMENT'
        AND (
          (requested_stage_number IS NOT NULL AND s.stage_number=requested_stage_number)
          OR (requested_stage_number IS NULL AND NOT EXISTS (
            SELECT 1 FROM shipments sh
            JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
            LEFT JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
            WHERE sh.tenant_id=requested_tenant AND r.sales_order_id=requested_order
              AND sh.payment_plan_version_id=order_row.payment_plan_version_id
              AND sh.payment_stage_number=s.stage_number
              AND ss.state::text IS DISTINCT FROM 'CANCELLED'
          ))
        )
      ORDER BY s.stage_number LIMIT 1;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'orderId',requested_order,'planVersionId',order_row.payment_plan_version_id,
      'currency',order_row.plan_currency,'signedTotal',order_row.signed_total::text,
      'dueEvent',requested_due_event,'paidAmount',paid::text,'eligible',false,
      'reason','PAYMENT_STAGE_NOT_AVAILABLE'
    );
  END IF;
  IF stage_row.currency<>order_row.plan_currency THEN
    RETURN jsonb_build_object('eligible',false,'reason','PAYMENT_STAGE_CURRENCY_MISMATCH');
  END IF;

  RETURN jsonb_build_object(
    'orderId',requested_order,'planVersionId',order_row.payment_plan_version_id,
    'currency',order_row.plan_currency,'signedTotal',order_row.signed_total::text,
    'stageNumber',stage_row.stage_number,'stageCode',stage_row.stage_code,
    'dueEvent',requested_due_event,'paidAmount',paid::text,
    'requiredAmount',stage_row.cumulative_due_amount::text,
    'eligible',paid>=stage_row.cumulative_due_amount
  );
END $$;

CREATE OR REPLACE FUNCTION shipment_payment_gate(
  requested_tenant uuid,
  requested_order uuid,
  requested_due_event text
) RETURNS jsonb LANGUAGE sql AS $$
  SELECT shipment_payment_gate_for_stage(requested_tenant,requested_order,requested_due_event,NULL);
$$;

CREATE FUNCTION shipment_payment_gate_for_shipment(
  requested_tenant uuid,
  requested_shipment uuid
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE shipment_row record; payment jsonb;
BEGIN
  SELECT r.sales_order_id,sh.payment_plan_version_id,sh.payment_stage_number,sh.payment_stage_code
    INTO shipment_row
    FROM shipments sh
    JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
    WHERE sh.tenant_id=requested_tenant AND sh.id=requested_shipment;
  IF NOT FOUND OR shipment_row.payment_stage_number IS NULL THEN
    RETURN jsonb_build_object('eligible',false,'reason','CONFIRMED_PAYMENT_STAGE_REQUIRED');
  END IF;
  payment:=shipment_payment_gate_for_stage(
    requested_tenant,shipment_row.sales_order_id,'SHIPMENT',shipment_row.payment_stage_number
  );
  IF payment->>'eligible'='true' AND (
    payment->>'planVersionId' IS DISTINCT FROM shipment_row.payment_plan_version_id::text
      OR payment->>'stageCode' IS DISTINCT FROM shipment_row.payment_stage_code
  ) THEN
    RETURN jsonb_build_object('eligible',false,'reason','CONFIRMED_PAYMENT_STAGE_CHANGED');
  END IF;
  RETURN payment;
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
    IF NEW.state::text='CANCELLED' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||':'||r.sales_order_id::text,0))
        FROM shipments sh
        JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
        WHERE sh.tenant_id=NEW.tenant_id AND sh.id=NEW.shipment_id;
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
          JOIN production_rolls pr ON pr.tenant_id=wi.tenant_id AND pr.id=wi.production_roll_id
            AND pr.lot_id=wi.lot_id AND pr.production_order_id=r.production_order_id
          WHERE sh.tenant_id=NEW.tenant_id AND sh.id=NEW.shipment_id
            AND r.sales_order_line_id=wi.sales_order_line_id
            AND r.production_roll_id=wi.production_roll_id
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
        SELECT shipment_payment_gate_for_shipment(NEW.tenant_id,NEW.shipment_id) INTO current_gate;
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
