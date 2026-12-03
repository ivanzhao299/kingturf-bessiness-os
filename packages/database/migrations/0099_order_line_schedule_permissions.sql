INSERT INTO permissions(capability,description) VALUES
  ('mrp:schedule-request','Request an internal plan date change for an uncommitted sales order line'),
  ('mrp:schedule-approve','Approve an independent internal plan date change')
ON CONFLICT(capability) DO NOTHING;

INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,p.id,NULL,ARRAY['COMPANY']::data_scope[]
FROM roles r CROSS JOIN permissions p
WHERE (r.code='KT_DEMAND_PLANNER' AND p.capability='mrp:schedule-request')
   OR (r.code='KT_MRP_APPROVER' AND p.capability='mrp:schedule-approve')
ON CONFLICT(role_id,permission_id) DO NOTHING;

INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT role_code,p.id
FROM (VALUES
  ('KT_DEMAND_PLANNER','mrp:schedule-request'),
  ('KT_MRP_APPROVER','mrp:schedule-approve')
) AS grant_template(role_code,capability)
JOIN permissions p ON p.capability=grant_template.capability
ON CONFLICT(role_code,permission_id) DO NOTHING;

CREATE FUNCTION mrp_schedule_change_line_has_commitment(
  p_tenant_id uuid,
  p_sales_order_line_id uuid
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT
    EXISTS(SELECT 1 FROM purchase_order_line_mrp_allocations a
      WHERE a.tenant_id=p_tenant_id AND a.sales_order_line_id=p_sales_order_line_id)
    OR EXISTS(SELECT 1 FROM production_order_line_allocations a
      WHERE a.tenant_id=p_tenant_id AND a.sales_order_line_id=p_sales_order_line_id)
    OR EXISTS(SELECT 1 FROM production_roll_line_allocations a
      WHERE a.tenant_id=p_tenant_id AND a.sales_order_line_id=p_sales_order_line_id)
    OR EXISTS(SELECT 1 FROM shipment_release_requests s
      WHERE s.tenant_id=p_tenant_id AND s.sales_order_line_id=p_sales_order_line_id)
    OR EXISTS(
      SELECT 1 FROM mrp_proposal_line_allocations allocation
      JOIN mrp_proposal_effective_states state
        ON state.tenant_id=allocation.tenant_id AND state.proposal_id=allocation.proposal_id
      WHERE allocation.tenant_id=p_tenant_id
        AND allocation.sales_order_line_id=p_sales_order_line_id
        AND state.state IN('APPROVED','RELEASED')
    )
$$;

CREATE FUNCTION mrp_schedule_change_request_is_actionable(
  p_request_id uuid
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(
    SELECT 1
    FROM sales_order_line_schedule_requests request
    JOIN sales_order_lines line
      ON line.tenant_id=request.tenant_id AND line.id=request.sales_order_line_id
    JOIN mrp_runs source_run
      ON source_run.tenant_id=request.tenant_id AND source_run.id=request.predecessor_run_id
    LEFT JOIN LATERAL(
      SELECT prior.requested_required_at,approval.id approval_id
      FROM sales_order_line_schedule_requests prior
      JOIN sales_order_line_schedule_approvals approval
        ON approval.tenant_id=prior.tenant_id AND approval.request_id=prior.id
      WHERE prior.tenant_id=line.tenant_id AND prior.sales_order_line_id=line.id
      ORDER BY approval.revision DESC LIMIT 1
    ) active_schedule ON true
    WHERE request.id=p_request_id
      AND source_run.status='COMPUTED'
      AND request.from_required_at=coalesce(active_schedule.requested_required_at,line.required_at)
      AND request.from_approval_id IS NOT DISTINCT FROM active_schedule.approval_id
      AND request.requested_required_at BETWEEN source_run.as_of::date AND source_run.horizon_end
      AND request.requested_required_at<=line.required_at
      AND NOT EXISTS(
        SELECT 1 FROM mrp_proposals proposal
        JOIN mrp_proposal_effective_states state
          ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
        WHERE proposal.tenant_id=source_run.tenant_id AND proposal.mrp_run_id=source_run.id
          AND state.state<>'PROPOSED'
      )
      AND NOT mrp_schedule_change_line_has_commitment(line.tenant_id,line.id)
  )
$$;

CREATE FUNCTION mrp_schedule_change_line_has_active_pending(
  p_tenant_id uuid,
  p_sales_order_line_id uuid
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(
    SELECT 1 FROM sales_order_line_schedule_requests pending
    LEFT JOIN sales_order_line_schedule_approvals approval
      ON approval.tenant_id=pending.tenant_id AND approval.request_id=pending.id
    WHERE pending.tenant_id=p_tenant_id
      AND pending.sales_order_line_id=p_sales_order_line_id
      AND approval.id IS NULL
      AND mrp_schedule_change_request_is_actionable(pending.id)
  )
$$;
