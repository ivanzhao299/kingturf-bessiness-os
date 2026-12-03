-- Resolve the signed payment-plan stage from server evidence. The API and shipment
-- triggers share this projection so no client amount or stage selection is trusted.
CREATE FUNCTION shipment_payment_gate(
  requested_tenant uuid,
  requested_order uuid,
  requested_due_event text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  order_row record;
  stage_row record;
  paid numeric(24,6);
  shipped_count integer := 0;
BEGIN
  IF requested_due_event IS NULL OR requested_due_event NOT IN ('ORDER_RELEASE','SHIPMENT') THEN
    RETURN jsonb_build_object('eligible',false,'reason','UNSUPPORTED_DUE_EVENT');
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended(requested_tenant::text||':'||requested_order::text,0)
  );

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
    -- A shipment stage is consumed only when a shipment is dispatched; a release
    -- draft or an unshipped released request does not reserve the next milestone.
    SELECT count(*)::integer INTO shipped_count
      FROM shipments sh
      JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
      WHERE sh.tenant_id=requested_tenant AND r.sales_order_id=requested_order
        AND sh.payment_plan_version_id=order_row.payment_plan_version_id
        AND sh.payment_stage_number IS NOT NULL;
    SELECT s.stage_number,s.stage_code,s.currency,s.cumulative_due_amount
      INTO stage_row
      FROM contract_payment_plan_stages s
      WHERE s.tenant_id=requested_tenant AND s.plan_version_id=order_row.payment_plan_version_id
        AND s.due_event='SHIPMENT'
      ORDER BY s.stage_number
      OFFSET shipped_count LIMIT 1;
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

CREATE FUNCTION shipment_payment_gate_ok(
  requested_tenant uuid,
  requested_order uuid,
  requested_due_event text
) RETURNS boolean LANGUAGE sql AS $$
  SELECT coalesce((shipment_payment_gate(requested_tenant,requested_order,requested_due_event)->>'eligible')::boolean,false)
$$;
