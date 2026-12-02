-- J04: append-only replan receipts. The original MRP run, snapshots, and signed
-- order quantities/dates remain immutable; this row links the cancelled run to
-- a newly computed successor.
CREATE TABLE mrp_run_replans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  predecessor_run_id uuid NOT NULL,
  successor_run_id uuid NOT NULL,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 1000),
  actor_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 128),
  request_hash char(64) NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  canonical_hash char(64) NOT NULL CHECK(canonical_hash ~ '^[0-9a-f]{64}$'),
  receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(tenant_id,predecessor_run_id),
  UNIQUE(tenant_id,successor_run_id),
  UNIQUE(tenant_id,actor_id,idempotency_key),
  FOREIGN KEY(predecessor_run_id,tenant_id) REFERENCES mrp_runs(id,tenant_id),
  FOREIGN KEY(successor_run_id,tenant_id) REFERENCES mrp_runs(id,tenant_id),
  FOREIGN KEY(actor_id,tenant_id) REFERENCES employees(id,company_id),
  CHECK(predecessor_run_id<>successor_run_id)
);
CREATE INDEX mrp_run_replans_successor_idx ON mrp_run_replans(tenant_id,successor_run_id);

CREATE TRIGGER mrp_run_replan_immutable
  BEFORE UPDATE OR DELETE ON mrp_run_replans
  FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();

CREATE FUNCTION validate_mrp_run_replan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE predecessor mrp_runs%ROWTYPE; successor mrp_runs%ROWTYPE;
BEGIN
  SELECT * INTO predecessor FROM mrp_runs
   WHERE tenant_id=NEW.tenant_id AND id=NEW.predecessor_run_id;
  SELECT * INTO successor FROM mrp_runs
   WHERE tenant_id=NEW.tenant_id AND id=NEW.successor_run_id;
  IF predecessor.id IS NULL OR predecessor.status<>'CANCELLED' OR
     successor.id IS NULL OR successor.status<>'COMPUTED' OR successor.created_by<>NEW.actor_id THEN
    RAISE EXCEPTION 'MRP replan receipt requires a cancelled predecessor and actor-owned computed successor';
  END IF;
  IF successor.as_of IS DISTINCT FROM predecessor.as_of OR
     successor.horizon_end IS DISTINCT FROM predecessor.horizon_end OR
     successor.created_at<predecessor.created_at OR
     NEW.receipt->>'id' IS DISTINCT FROM NEW.id::text OR
     NEW.receipt->>'predecessorRunId' IS DISTINCT FROM NEW.predecessor_run_id::text OR
     NEW.receipt->>'successorRunId' IS DISTINCT FROM NEW.successor_run_id::text OR
     NEW.receipt->'run'->>'id' IS DISTINCT FROM successor.id::text OR
     NEW.receipt->'run'->>'status' IS DISTINCT FROM successor.status::text OR
     NEW.receipt->>'reason' IS DISTINCT FROM NEW.reason OR
     NEW.receipt->>'canonicalHash' IS DISTINCT FROM NEW.canonical_hash THEN
    RAISE EXCEPTION 'MRP replan receipt does not match its immutable run relationship';
  END IF;
  IF EXISTS (
    SELECT 1 FROM mrp_proposals p
    JOIN mrp_proposal_effective_states s
      ON s.tenant_id=p.tenant_id AND s.proposal_id=p.id
    WHERE p.tenant_id=NEW.tenant_id AND p.mrp_run_id=NEW.predecessor_run_id
      AND s.state<>'CANCELLED'
  ) THEN
    RAISE EXCEPTION 'MRP replan predecessor proposals must all be cancelled';
  END IF;
  IF jsonb_typeof(NEW.receipt->'cancelledProposalIds') IS DISTINCT FROM 'array' OR
     (SELECT COALESCE(jsonb_agg(ids.id ORDER BY ids.id), '[]'::jsonb)
        FROM jsonb_array_elements_text(NEW.receipt->'cancelledProposalIds') ids(id)) IS DISTINCT FROM (
    SELECT COALESCE(jsonb_agg(p.id::text ORDER BY p.id), '[]'::jsonb)
      FROM mrp_proposals p
      JOIN mrp_proposal_effective_states s
        ON s.tenant_id=p.tenant_id AND s.proposal_id=p.id
     WHERE p.tenant_id=NEW.tenant_id AND p.mrp_run_id=NEW.predecessor_run_id
       AND s.state='CANCELLED'
  ) THEN
    RAISE EXCEPTION 'MRP replan receipt proposal list does not match cancelled predecessor proposals';
  END IF;
  IF EXISTS (
    SELECT 1 FROM mrp_proposals p
    WHERE p.tenant_id=NEW.tenant_id AND p.mrp_run_id=NEW.predecessor_run_id AND (
      EXISTS(SELECT 1 FROM purchase_orders po WHERE po.tenant_id=p.tenant_id AND po.mrp_proposal_id=p.id)
      OR EXISTS(SELECT 1 FROM purchase_order_line_mrp_allocations a WHERE a.tenant_id=p.tenant_id AND a.mrp_proposal_id=p.id)
      OR EXISTS(SELECT 1 FROM production_orders wo WHERE wo.tenant_id=p.tenant_id AND wo.mrp_proposal_id=p.id)
    )
  ) THEN
    RAISE EXCEPTION 'MRP replan predecessor has downstream execution records';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mrp_run_replan_state_guard
  BEFORE INSERT ON mrp_run_replans
  FOR EACH ROW EXECUTE FUNCTION validate_mrp_run_replan();

INSERT INTO permissions(capability,description)
VALUES ('mrp:replan','Recompute an unapproved, uncommitted MRP run')
ON CONFLICT(capability) DO NOTHING;

-- Replanning is a planner operation plus the existing run capability. It does
-- not grant approval or release. The app additionally requires both grants.
INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,p.id,NULL,ARRAY['COMPANY']::data_scope[]
FROM roles r CROSS JOIN permissions p
WHERE r.code IN ('SUPER_ADMIN','KT_DEMAND_PLANNER')
  AND p.capability='mrp:replan'
ON CONFLICT(role_id,permission_id) DO NOTHING;

-- Keep future company role clones aligned with direct grants. Cloning from the
-- atomic template, rather than an existing company role, is the standard path.
INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT 'KT_DEMAND_PLANNER',p.id
FROM permissions p WHERE p.capability='mrp:replan'
ON CONFLICT(role_code,permission_id) DO NOTHING;
