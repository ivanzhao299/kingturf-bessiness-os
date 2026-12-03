-- Internal planning-date revisions. Commercial order lines,
-- signed contract facts, the original MRP demand signal, and old run snapshots
-- remain immutable. Only a request with an independent approval affects later
-- MRP inputs.
CREATE TABLE sales_order_line_schedule_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  sales_order_id uuid NOT NULL,
  sales_order_line_id uuid NOT NULL,
  predecessor_run_id uuid NOT NULL,
  from_approval_id uuid,
  from_required_at date NOT NULL,
  requested_required_at date NOT NULL,
  base_quantity numeric(24,6) NOT NULL CHECK(base_quantity>0),
  base_unit_code text NOT NULL,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 1000),
  requester_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 128),
  request_hash char(64) NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  canonical_hash char(64) NOT NULL CHECK(canonical_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(id,tenant_id,sales_order_line_id),
  UNIQUE(tenant_id,requester_id,idempotency_key),
  FOREIGN KEY(sales_order_id,tenant_id) REFERENCES sales_orders(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(predecessor_run_id,tenant_id) REFERENCES mrp_runs(id,tenant_id),
  FOREIGN KEY(requester_id,tenant_id) REFERENCES employees(id,company_id),
  FOREIGN KEY(base_unit_code) REFERENCES commercial_units(code),
  CHECK(requested_required_at<>from_required_at)
);
CREATE INDEX sales_order_line_schedule_requests_line_idx
  ON sales_order_line_schedule_requests(tenant_id,sales_order_line_id,created_at,id);

CREATE TABLE sales_order_line_schedule_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_hash char(64) NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  sales_order_line_id uuid NOT NULL,
  revision bigint NOT NULL CHECK(revision>0),
  approver_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 128),
  canonical_hash char(64) NOT NULL CHECK(canonical_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(id,tenant_id,sales_order_line_id),
  UNIQUE(tenant_id,request_id),
  UNIQUE(tenant_id,sales_order_line_id,revision),
  UNIQUE(tenant_id,approver_id,idempotency_key),
  FOREIGN KEY(request_id,tenant_id) REFERENCES sales_order_line_schedule_requests(id,tenant_id),
  FOREIGN KEY(approver_id,tenant_id) REFERENCES employees(id,company_id)
);
CREATE INDEX sales_order_line_schedule_approvals_order_idx
  ON sales_order_line_schedule_approvals(tenant_id,created_at,id);
ALTER TABLE sales_order_line_schedule_requests
  ADD CONSTRAINT sales_order_line_schedule_requests_from_approval_fk
  FOREIGN KEY(from_approval_id,tenant_id) REFERENCES sales_order_line_schedule_approvals(id,tenant_id);
ALTER TABLE mrp_demand_snapshot_line_allocations
  ADD COLUMN schedule_approval_id uuid;
ALTER TABLE mrp_demand_snapshot_line_allocations
  ADD CONSTRAINT mrp_snapshot_schedule_approval_line_fk
  FOREIGN KEY(schedule_approval_id,tenant_id,sales_order_line_id)
  REFERENCES sales_order_line_schedule_approvals(id,tenant_id,sales_order_line_id);

CREATE FUNCTION validate_sales_order_line_schedule_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE line sales_order_lines%ROWTYPE; expected_date date; expected_approval_id uuid; allocated boolean;
BEGIN
  SELECT * INTO line FROM sales_order_lines
   WHERE tenant_id=NEW.tenant_id AND id=NEW.sales_order_line_id FOR KEY SHARE;
  IF line.id IS NULL OR line.sales_order_id<>NEW.sales_order_id OR line.line_kind<>'PRODUCT' OR
     line.required_at IS NULL OR line.item_version_id IS NULL OR
     line.base_quantity IS DISTINCT FROM NEW.base_quantity OR line.base_unit_code IS DISTINCT FROM NEW.base_unit_code OR
     NEW.requested_required_at>line.required_at THEN
    RAISE EXCEPTION 'Schedule request must preserve the released product line facts and may only plan on or before its signed date';
  END IF;
  IF NOT EXISTS(
    SELECT 1 FROM mrp_runs predecessor
    WHERE predecessor.tenant_id=NEW.tenant_id AND predecessor.id=NEW.predecessor_run_id
      AND NEW.requested_required_at BETWEEN predecessor.as_of::date AND predecessor.horizon_end
  ) THEN
    RAISE EXCEPTION 'Requested planning date must remain inside the predecessor run planning window';
  END IF;
  SELECT active.approval_id,coalesce(active.requested_required_at,line.required_at)
    INTO expected_approval_id,expected_date
  FROM (SELECT a.id approval_id,r.requested_required_at
    FROM sales_order_line_schedule_requests r
    JOIN sales_order_line_schedule_approvals a ON a.tenant_id=r.tenant_id AND a.request_id=r.id
    WHERE r.tenant_id=NEW.tenant_id AND r.sales_order_line_id=NEW.sales_order_line_id
    ORDER BY a.revision DESC LIMIT 1) active;
  IF NEW.from_required_at IS DISTINCT FROM coalesce(expected_date,line.required_at) OR
     NEW.from_approval_id IS DISTINCT FROM expected_approval_id THEN
    RAISE EXCEPTION 'Schedule request is stale relative to the latest approved plan date';
  END IF;
  SELECT EXISTS(
    SELECT 1 FROM mrp_demand_snapshots s
    JOIN mrp_demand_snapshot_line_allocations a
      ON a.tenant_id=s.tenant_id AND a.demand_snapshot_id=s.id
    JOIN mrp_demand_line_allocations source
      ON source.tenant_id=a.tenant_id AND source.demand_signal_id=s.demand_signal_id
     AND source.sales_order_line_id=a.sales_order_line_id
    JOIN mrp_demand_signals d ON d.tenant_id=s.tenant_id AND d.id=s.demand_signal_id
    WHERE s.tenant_id=NEW.tenant_id AND s.mrp_run_id=NEW.predecessor_run_id
      AND a.sales_order_line_id=NEW.sales_order_line_id AND d.source_id=NEW.sales_order_id
      AND a.base_quantity=NEW.base_quantity AND a.base_unit_code=NEW.base_unit_code
  ) INTO allocated;
  IF NOT allocated THEN
    RAISE EXCEPTION 'Schedule request must reference a run containing the exact sales-order line allocation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_order_line_schedule_request_guard
  BEFORE INSERT ON sales_order_line_schedule_requests
  FOR EACH ROW EXECUTE FUNCTION validate_sales_order_line_schedule_request();

CREATE FUNCTION validate_sales_order_line_schedule_approval() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request sales_order_line_schedule_requests%ROWTYPE; line sales_order_lines%ROWTYPE;
        expected_date date; expected_approval_id uuid; predecessor mrp_runs%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('mrp-replan:'||NEW.tenant_id::text,0));
  SELECT * INTO request FROM sales_order_line_schedule_requests
   WHERE tenant_id=NEW.tenant_id AND id=NEW.request_id;
  IF request.id IS NULL OR request.request_hash IS DISTINCT FROM NEW.request_hash OR
     request.requester_id=NEW.approver_id THEN
    RAISE EXCEPTION 'Schedule approval requires the exact request and an independent approver';
  END IF;
  SELECT * INTO line FROM sales_order_lines
   WHERE tenant_id=NEW.tenant_id AND id=request.sales_order_line_id FOR UPDATE;
  SELECT * INTO predecessor FROM mrp_runs
   WHERE tenant_id=NEW.tenant_id AND id=request.predecessor_run_id FOR UPDATE;
  IF predecessor.id IS NULL OR predecessor.status<>'COMPUTED' THEN
    RAISE EXCEPTION 'Schedule approval requires its computed predecessor run';
  END IF;
  PERFORM proposal.id
    FROM mrp_proposals proposal
    JOIN mrp_proposal_effective_states state
      ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
   WHERE proposal.tenant_id=NEW.tenant_id AND proposal.mrp_run_id=predecessor.id
   ORDER BY proposal.id FOR UPDATE OF proposal;
  PERFORM proposal.id
    FROM mrp_proposals proposal
    JOIN mrp_proposal_line_allocations allocation
      ON allocation.tenant_id=proposal.tenant_id AND allocation.proposal_id=proposal.id
   WHERE proposal.tenant_id=NEW.tenant_id AND allocation.sales_order_line_id=line.id
   ORDER BY proposal.id FOR UPDATE OF proposal;
  IF EXISTS(
    SELECT 1 FROM mrp_proposals proposal
    JOIN mrp_proposal_effective_states state
      ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
    WHERE proposal.tenant_id=NEW.tenant_id AND proposal.mrp_run_id=predecessor.id
      AND state.state<>'PROPOSED'
  ) THEN
    RAISE EXCEPTION 'Schedule approval requires every predecessor proposal to remain proposed';
  END IF;
  SELECT active.approval_id,coalesce(active.requested_required_at,line.required_at)
    INTO expected_approval_id,expected_date
  FROM (SELECT a.id approval_id,r.requested_required_at
    FROM sales_order_line_schedule_requests r
    JOIN sales_order_line_schedule_approvals a ON a.tenant_id=r.tenant_id AND a.request_id=r.id
    WHERE r.tenant_id=NEW.tenant_id AND r.sales_order_line_id=request.sales_order_line_id
    ORDER BY a.revision DESC LIMIT 1) active;
  IF request.from_required_at IS DISTINCT FROM coalesce(expected_date,line.required_at) OR
     request.from_approval_id IS DISTINCT FROM expected_approval_id THEN
    RAISE EXCEPTION 'Schedule approval is stale relative to the latest approved plan date';
  END IF;
  IF EXISTS(
    SELECT 1 FROM mrp_proposal_line_allocations allocation
    JOIN mrp_proposal_effective_states state
      ON state.tenant_id=allocation.tenant_id AND state.proposal_id=allocation.proposal_id
    WHERE allocation.tenant_id=NEW.tenant_id AND allocation.sales_order_line_id=line.id
      AND state.state IN('APPROVED','RELEASED')
  ) OR EXISTS(
    SELECT 1 FROM purchase_order_line_mrp_allocations allocation
    WHERE allocation.tenant_id=NEW.tenant_id AND allocation.sales_order_line_id=line.id
  ) OR EXISTS(
    SELECT 1 FROM production_order_line_allocations allocation
    WHERE allocation.tenant_id=NEW.tenant_id AND allocation.sales_order_line_id=line.id
  ) OR EXISTS(
    SELECT 1 FROM production_rolls roll
    JOIN production_order_line_allocations allocation
      ON allocation.tenant_id=roll.tenant_id AND allocation.production_order_id=roll.production_order_id
    WHERE roll.tenant_id=NEW.tenant_id AND allocation.sales_order_line_id=line.id
  ) OR EXISTS(
    SELECT 1 FROM shipment_release_requests release_req
    JOIN production_order_line_allocations allocation
      ON allocation.tenant_id=release_req.tenant_id AND allocation.production_order_id=release_req.production_order_id
    WHERE release_req.tenant_id=NEW.tenant_id AND allocation.sales_order_line_id=line.id
  ) THEN
    RAISE EXCEPTION 'Schedule approval is blocked after MRP, purchase, production, roll, or shipment commitment';
  END IF;
  NEW.sales_order_line_id := line.id;
  SELECT coalesce(max(revision),0)+1 INTO NEW.revision
    FROM sales_order_line_schedule_approvals
   WHERE tenant_id=NEW.tenant_id AND sales_order_line_id=line.id;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER sales_order_line_schedule_approval_guard
  BEFORE INSERT ON sales_order_line_schedule_approvals
  FOR EACH ROW EXECUTE FUNCTION validate_sales_order_line_schedule_approval();

CREATE FUNCTION lock_mrp_proposal_schedule_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE stale boolean;
BEGIN
  PERFORM proposal.id FROM mrp_proposals proposal
   WHERE proposal.tenant_id=NEW.tenant_id AND proposal.id=NEW.proposal_id
   FOR UPDATE OF proposal;
  IF NEW.state IN('APPROVED','RELEASED') THEN
    SELECT EXISTS(
      SELECT 1 FROM mrp_proposal_line_allocations proposal_line
      JOIN mrp_proposals proposal
        ON proposal.tenant_id=proposal_line.tenant_id AND proposal.id=proposal_line.proposal_id
      JOIN mrp_demand_snapshots demand
        ON demand.tenant_id=proposal.tenant_id AND demand.mrp_run_id=proposal.mrp_run_id
      JOIN mrp_demand_snapshot_line_allocations snapshot_line
        ON snapshot_line.tenant_id=demand.tenant_id
       AND snapshot_line.demand_snapshot_id=demand.id
       AND snapshot_line.sales_order_line_id=proposal_line.sales_order_line_id
      LEFT JOIN LATERAL(
        SELECT approval.id
        FROM sales_order_line_schedule_requests request
        JOIN sales_order_line_schedule_approvals approval
          ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
        WHERE request.tenant_id=proposal_line.tenant_id
          AND request.sales_order_line_id=proposal_line.sales_order_line_id
        ORDER BY approval.revision DESC LIMIT 1
      ) active ON true
      WHERE proposal_line.tenant_id=NEW.tenant_id AND proposal_line.proposal_id=NEW.proposal_id
        AND snapshot_line.schedule_approval_id IS DISTINCT FROM active.id
    ) INTO stale;
    IF stale THEN
      RAISE EXCEPTION 'Stale MRP proposal cannot be approved after a schedule revision';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mrp_proposal_schedule_revision_lock
  BEFORE INSERT ON mrp_proposal_events
  FOR EACH ROW EXECUTE FUNCTION lock_mrp_proposal_schedule_revision();

CREATE FUNCTION guard_schedule_revision_commitment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal_id uuid; line_id uuid; snapshot_approval_id uuid; active_approval_id uuid;
BEGIN
  IF TG_TABLE_NAME='purchase_order_line_mrp_allocations' THEN
    proposal_id := NEW.mrp_proposal_id;
    line_id := NEW.sales_order_line_id;
  ELSE
    SELECT mrp_proposal_id INTO proposal_id FROM production_orders
     WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_id;
    line_id := NEW.sales_order_line_id;
  END IF;
  IF line_id IS NULL THEN RETURN NEW; END IF;
  PERFORM proposal.id FROM mrp_proposals proposal
   WHERE proposal.tenant_id=NEW.tenant_id AND proposal.id=proposal_id
   FOR UPDATE OF proposal;
  SELECT snapshot_line.schedule_approval_id INTO snapshot_approval_id
    FROM mrp_proposals proposal
    JOIN mrp_demand_snapshots demand
      ON demand.tenant_id=proposal.tenant_id AND demand.mrp_run_id=proposal.mrp_run_id
    JOIN mrp_demand_snapshot_line_allocations snapshot_line
      ON snapshot_line.tenant_id=demand.tenant_id
     AND snapshot_line.demand_snapshot_id=demand.id
     AND snapshot_line.sales_order_line_id=line_id
   WHERE proposal.tenant_id=NEW.tenant_id AND proposal.id=proposal_id
   LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Commitment requires a proposal snapshot for the exact sales-order line';
  END IF;
  SELECT approval.id INTO active_approval_id
    FROM sales_order_line_schedule_requests request
    JOIN sales_order_line_schedule_approvals approval
      ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
   WHERE request.tenant_id=NEW.tenant_id AND request.sales_order_line_id=line_id
   ORDER BY approval.revision DESC LIMIT 1;
  IF snapshot_approval_id IS DISTINCT FROM active_approval_id THEN
    RAISE EXCEPTION 'Stale proposal cannot create a purchase or production commitment after a schedule revision';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_line_schedule_revision_guard
  BEFORE INSERT ON purchase_order_line_mrp_allocations
  FOR EACH ROW EXECUTE FUNCTION guard_schedule_revision_commitment();
CREATE TRIGGER production_order_line_schedule_revision_guard
  BEFORE INSERT ON production_order_line_allocations
  FOR EACH ROW EXECUTE FUNCTION guard_schedule_revision_commitment();

CREATE TRIGGER sales_order_line_schedule_requests_immutable
  BEFORE UPDATE OR DELETE ON sales_order_line_schedule_requests
  FOR EACH ROW EXECUTE FUNCTION protect_commercial_frozen_row();
CREATE TRIGGER sales_order_line_schedule_approvals_immutable
  BEFORE UPDATE OR DELETE ON sales_order_line_schedule_approvals
  FOR EACH ROW EXECUTE FUNCTION protect_commercial_frozen_row();

-- A source demand can now contribute multiple immutable dated buckets to one
-- new run when its order lines have approved plan-date revisions.
ALTER TABLE mrp_demand_snapshots
  DROP CONSTRAINT mrp_demand_snapshots_tenant_id_mrp_run_id_demand_signal_id_key;
ALTER TABLE mrp_demand_snapshots
  ADD CONSTRAINT mrp_demand_snapshots_run_signal_date_key
  UNIQUE(tenant_id,mrp_run_id,demand_signal_id,required_at);

-- Each snapshot bucket must contain exactly its own source lines, rather than
-- the full unmodified source signal, whose original date and quantity persist.
CREATE OR REPLACE FUNCTION validate_mrp_demand_snapshot_line_coverage()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE signal mrp_demand_signals%ROWTYPE; copied numeric(24,6); expected numeric(24,6);
BEGIN
  SELECT * INTO signal FROM mrp_demand_signals
   WHERE id=NEW.demand_signal_id AND tenant_id=NEW.tenant_id;
  IF EXISTS(
    SELECT 1 FROM mrp_demand_line_allocations a
    WHERE a.tenant_id=NEW.tenant_id AND a.demand_signal_id=signal.id
  ) THEN
    SELECT coalesce(sum(a.base_quantity),0) INTO copied
    FROM mrp_demand_snapshot_line_allocations a
    WHERE a.tenant_id=NEW.tenant_id AND a.demand_snapshot_id=NEW.id;
    IF EXISTS(
      SELECT 1 FROM mrp_demand_line_allocations source
      JOIN sales_order_lines line
        ON line.tenant_id=source.tenant_id AND line.id=source.sales_order_line_id
      LEFT JOIN LATERAL(
        SELECT approval.id,request.requested_required_at
        FROM sales_order_line_schedule_requests request
        JOIN sales_order_line_schedule_approvals approval
          ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
        WHERE request.tenant_id=source.tenant_id AND request.sales_order_line_id=source.sales_order_line_id
        ORDER BY approval.revision DESC LIMIT 1
      ) schedule ON true
      JOIN mrp_demand_snapshot_line_allocations copied_line
        ON copied_line.tenant_id=source.tenant_id AND copied_line.demand_snapshot_id=NEW.id
       AND copied_line.sales_order_line_id=source.sales_order_line_id
      WHERE source.tenant_id=NEW.tenant_id AND source.demand_signal_id=signal.id
        AND coalesce(schedule.requested_required_at,line.required_at)=NEW.required_at
        AND copied_line.schedule_approval_id IS DISTINCT FROM schedule.id
    ) THEN
      RAISE EXCEPTION 'MRP line snapshot must reference the exact active schedule approval';
    END IF;
    SELECT coalesce(sum(source.base_quantity),0) INTO expected
    FROM mrp_demand_line_allocations source
    JOIN sales_order_lines line
      ON line.tenant_id=source.tenant_id AND line.id=source.sales_order_line_id
    LEFT JOIN LATERAL(
      SELECT request.requested_required_at
      FROM sales_order_line_schedule_requests request
      JOIN sales_order_line_schedule_approvals approval
        ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
      WHERE request.tenant_id=source.tenant_id AND request.sales_order_line_id=source.sales_order_line_id
      ORDER BY approval.revision DESC LIMIT 1
    ) schedule ON true
    WHERE source.tenant_id=NEW.tenant_id AND source.demand_signal_id=signal.id
      AND coalesce(schedule.requested_required_at,line.required_at)=NEW.required_at;
    IF copied<>expected THEN
      RAISE EXCEPTION 'MRP demand snapshot requires the exact approved schedule bucket line allocations';
    END IF;
  END IF;
  RETURN NULL;
END $$;
