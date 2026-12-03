-- Per-line sales demand, immutable run snapshots, proposal lineage, and controlled
-- production-order reservations. Apply after 0088_contract_payment_plan_line_links.sql.
CREATE TABLE mrp_demand_line_allocations(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
  demand_signal_id uuid NOT NULL, sales_order_line_id uuid NOT NULL,
  base_quantity numeric(24,6) NOT NULL CHECK(base_quantity>0), base_unit_code text NOT NULL,
  canonical_hash char(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,demand_signal_id,sales_order_line_id),
  FOREIGN KEY(demand_signal_id,tenant_id) REFERENCES mrp_demand_signals(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(base_unit_code) REFERENCES commercial_units(code)
);
CREATE INDEX mrp_demand_line_allocations_line_idx ON mrp_demand_line_allocations(tenant_id,sales_order_line_id);

CREATE TABLE mrp_demand_snapshot_line_allocations(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
  mrp_run_id uuid NOT NULL, demand_snapshot_id uuid NOT NULL, sales_order_line_id uuid NOT NULL,
  base_quantity numeric(24,6) NOT NULL CHECK(base_quantity>0), base_unit_code text NOT NULL,
  canonical_hash char(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,demand_snapshot_id,sales_order_line_id),
  FOREIGN KEY(mrp_run_id,tenant_id) REFERENCES mrp_runs(id,tenant_id),
  FOREIGN KEY(demand_snapshot_id,tenant_id) REFERENCES mrp_demand_snapshots(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(base_unit_code) REFERENCES commercial_units(code)
);
CREATE INDEX mrp_demand_snapshot_line_allocations_run_idx ON mrp_demand_snapshot_line_allocations(tenant_id,mrp_run_id);

CREATE TABLE mrp_proposal_line_allocations(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
  proposal_id uuid NOT NULL, sales_order_line_id uuid NOT NULL,
  allocated_quantity numeric(24,6) NOT NULL CHECK(allocated_quantity>0), proposal_unit_code text NOT NULL,
  trace jsonb NOT NULL CHECK(jsonb_typeof(trace)='object'), canonical_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,proposal_id,sales_order_line_id),
  FOREIGN KEY(proposal_id,tenant_id) REFERENCES mrp_proposals(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(proposal_unit_code) REFERENCES commercial_units(code)
);
CREATE INDEX mrp_proposal_line_allocations_line_idx ON mrp_proposal_line_allocations(tenant_id,sales_order_line_id);

-- This exact table/key is the fulfillment contract consumed by 0091.
CREATE TABLE production_order_line_allocations(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,
  production_order_id uuid NOT NULL, sales_order_line_id uuid NOT NULL,
  base_quantity numeric(24,6) NOT NULL CHECK(base_quantity>0), base_unit_code text NOT NULL,
  canonical_hash char(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,production_order_id,sales_order_line_id),
  FOREIGN KEY(production_order_id,tenant_id) REFERENCES production_orders(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(base_unit_code) REFERENCES commercial_units(code)
);
CREATE INDEX production_order_line_allocations_sales_idx ON production_order_line_allocations(tenant_id,sales_order_line_id);

CREATE FUNCTION validate_mrp_demand_line_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE signal mrp_demand_signals%ROWTYPE; sales_line sales_order_lines%ROWTYPE;
BEGIN
  SELECT * INTO signal FROM mrp_demand_signals WHERE id=NEW.demand_signal_id AND tenant_id=NEW.tenant_id FOR KEY SHARE;
  SELECT * INTO sales_line FROM sales_order_lines WHERE id=NEW.sales_order_line_id AND tenant_id=NEW.tenant_id FOR KEY SHARE;
  IF signal.id IS NULL OR sales_line.id IS NULL OR signal.source_type NOT IN('SALES_ORDER','SALES-ORDER') OR
     signal.source_id<>sales_line.sales_order_id OR sales_line.line_kind<>'PRODUCT' OR
     signal.item_version_id<>sales_line.item_version_id OR signal.required_at<>sales_line.required_at OR
     NEW.base_quantity<>sales_line.base_quantity OR NEW.base_unit_code<>sales_line.base_unit_code THEN
    RAISE EXCEPTION 'MRP demand allocation must match its released sales order line';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mrp_demand_line_allocation_guard BEFORE INSERT ON mrp_demand_line_allocations
  FOR EACH ROW EXECUTE FUNCTION validate_mrp_demand_line_allocation();

CREATE FUNCTION validate_sales_order_demand_line_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE signal_id uuid; signal mrp_demand_signals%ROWTYPE; allocated numeric(24,6); expected numeric(24,6);
BEGIN
  IF TG_TABLE_NAME='mrp_demand_signals' THEN signal_id:=NEW.id;
  ELSE signal_id:=NEW.demand_signal_id; END IF;
  SELECT * INTO signal FROM mrp_demand_signals WHERE id=signal_id AND tenant_id=NEW.tenant_id;
  IF signal.source_type IN('SALES_ORDER','SALES-ORDER') AND EXISTS(
    SELECT 1 FROM sales_order_lines l WHERE l.tenant_id=signal.tenant_id AND l.sales_order_id=signal.source_id AND l.line_kind IS NOT NULL
  ) THEN
    IF NOT EXISTS(SELECT 1 FROM sales_orders o WHERE o.id=signal.source_id AND o.tenant_id=signal.tenant_id AND o.status='RELEASED') THEN
      RAISE EXCEPTION 'sales-order demand requires a released order';
    END IF;
    SELECT coalesce(sum(a.base_quantity),0) INTO allocated FROM mrp_demand_line_allocations a WHERE a.tenant_id=signal.tenant_id AND a.demand_signal_id=signal.id;
    SELECT coalesce(sum(l.base_quantity),0) INTO expected FROM sales_order_lines l WHERE l.tenant_id=signal.tenant_id AND l.sales_order_id=signal.source_id AND l.line_kind='PRODUCT' AND l.item_version_id=signal.item_version_id AND l.required_at=signal.required_at;
    IF allocated<>signal.quantity OR expected<>signal.quantity THEN
      RAISE EXCEPTION 'released sales-order demand requires exact line allocations';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER mrp_demand_signal_line_coverage AFTER INSERT ON mrp_demand_signals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_sales_order_demand_line_coverage();
CREATE CONSTRAINT TRIGGER mrp_demand_line_allocation_coverage AFTER INSERT ON mrp_demand_line_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_sales_order_demand_line_coverage();

CREATE FUNCTION protect_mrp_demand_line_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_state mrp_run_status; proposal_run uuid;
BEGIN
  IF TG_TABLE_NAME='mrp_demand_line_allocations' THEN
    RAISE EXCEPTION 'MRP demand line allocation is immutable';
  ELSIF TG_TABLE_NAME='mrp_proposal_line_allocations' THEN
    SELECT mrp_run_id INTO proposal_run FROM mrp_proposals WHERE id=OLD.proposal_id AND tenant_id=OLD.tenant_id;
    SELECT status INTO run_state FROM mrp_runs WHERE id=proposal_run AND tenant_id=OLD.tenant_id;
  ELSE
    SELECT status INTO run_state FROM mrp_runs WHERE id=OLD.mrp_run_id AND tenant_id=OLD.tenant_id;
  END IF;
  IF run_state<>'DRAFT' THEN RAISE EXCEPTION 'computed MRP evidence is immutable'; END IF;
  RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER mrp_demand_line_allocation_immutable BEFORE UPDATE OR DELETE ON mrp_demand_line_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_mrp_demand_line_allocation();
CREATE TRIGGER mrp_demand_snapshot_line_allocation_frozen BEFORE UPDATE OR DELETE ON mrp_demand_snapshot_line_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_mrp_demand_line_allocation();
CREATE TRIGGER mrp_proposal_line_allocation_frozen BEFORE UPDATE OR DELETE ON mrp_proposal_line_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_mrp_demand_line_allocation();

CREATE FUNCTION validate_mrp_demand_snapshot_line_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE signal mrp_demand_signals%ROWTYPE; copied numeric(24,6); expected numeric(24,6);
BEGIN
  SELECT * INTO signal FROM mrp_demand_signals WHERE id=NEW.demand_signal_id AND tenant_id=NEW.tenant_id;
  IF EXISTS(SELECT 1 FROM mrp_demand_line_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.demand_signal_id=signal.id) THEN
    SELECT coalesce(sum(a.base_quantity),0) INTO copied FROM mrp_demand_snapshot_line_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.demand_snapshot_id=NEW.id;
    SELECT coalesce(sum(a.base_quantity),0) INTO expected FROM mrp_demand_line_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.demand_signal_id=signal.id;
    IF copied<>expected THEN RAISE EXCEPTION 'MRP demand snapshot requires complete source-line allocations'; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER mrp_demand_snapshot_line_coverage AFTER INSERT ON mrp_demand_snapshots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_mrp_demand_snapshot_line_coverage();
CREATE FUNCTION validate_mrp_demand_snapshot_allocation_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_state mrp_run_status;
BEGIN
  SELECT status INTO run_state FROM mrp_runs WHERE id=NEW.mrp_run_id AND tenant_id=NEW.tenant_id FOR KEY SHARE;
  IF run_state<>'DRAFT' THEN RAISE EXCEPTION 'MRP snapshot allocation may only be written during calculation'; END IF;
  IF NOT EXISTS(SELECT 1 FROM mrp_demand_snapshots d JOIN mrp_demand_line_allocations a ON a.demand_signal_id=d.demand_signal_id AND a.tenant_id=d.tenant_id
    WHERE d.id=NEW.demand_snapshot_id AND d.tenant_id=NEW.tenant_id AND d.mrp_run_id=NEW.mrp_run_id
      AND a.sales_order_line_id=NEW.sales_order_line_id AND a.base_quantity=NEW.base_quantity AND a.base_unit_code=NEW.base_unit_code) THEN
    RAISE EXCEPTION 'MRP snapshot line allocation must preserve demand source quantity';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mrp_demand_snapshot_allocation_source_guard BEFORE INSERT ON mrp_demand_snapshot_line_allocations
  FOR EACH ROW EXECUTE FUNCTION validate_mrp_demand_snapshot_allocation_source();

CREATE FUNCTION validate_mrp_proposal_line_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal mrp_proposals%ROWTYPE; run_state mrp_run_status;
BEGIN
  SELECT * INTO proposal FROM mrp_proposals WHERE id=NEW.proposal_id AND tenant_id=NEW.tenant_id FOR KEY SHARE;
  SELECT status INTO run_state FROM mrp_runs WHERE id=proposal.mrp_run_id AND tenant_id=NEW.tenant_id FOR KEY SHARE;
  IF proposal.id IS NULL OR run_state<>'DRAFT' OR NOT EXISTS(
       SELECT 1 FROM mrp_demand_snapshot_line_allocations a JOIN mrp_demand_snapshots d ON d.id=a.demand_snapshot_id AND d.tenant_id=a.tenant_id
       WHERE a.tenant_id=NEW.tenant_id AND a.sales_order_line_id=NEW.sales_order_line_id AND d.mrp_run_id=proposal.mrp_run_id
     ) THEN RAISE EXCEPTION 'MRP production proposal allocation requires matching sales demand provenance';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mrp_proposal_line_allocation_guard BEFORE INSERT ON mrp_proposal_line_allocations
  FOR EACH ROW EXECUTE FUNCTION validate_mrp_proposal_line_allocation();
CREATE FUNCTION validate_mrp_proposal_allocation_quantity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_proposal uuid; target_tenant uuid; proposal_quantity numeric(24,6); allocated numeric(24,6);
BEGIN
  target_proposal:=NEW.proposal_id;
  target_tenant:=NEW.tenant_id;
  SELECT quantity INTO proposal_quantity FROM mrp_proposals WHERE id=target_proposal AND tenant_id=target_tenant;
  SELECT coalesce(sum(a.allocated_quantity),0) INTO allocated FROM mrp_proposal_line_allocations a WHERE a.proposal_id=target_proposal AND a.tenant_id=target_tenant;
  IF allocated>proposal_quantity THEN RAISE EXCEPTION 'MRP proposal line allocations exceed proposal quantity'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER mrp_proposal_line_allocation_quantity AFTER INSERT ON mrp_proposal_line_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_mrp_proposal_allocation_quantity();

CREATE FUNCTION validate_production_order_line_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE work_order production_orders%ROWTYPE; proposal mrp_proposals%ROWTYPE; proposal_state mrp_proposal_state; line sales_order_lines%ROWTYPE;
  line_reserved numeric(24,6); proposal_reserved numeric(24,6); order_allocated numeric(24,6); proposal_capacity numeric(24,6);
BEGIN
  SELECT * INTO work_order FROM production_orders WHERE id=NEW.production_order_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  SELECT * INTO line FROM sales_order_lines WHERE id=NEW.sales_order_line_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF work_order.id IS NULL OR line.id IS NULL OR work_order.mrp_proposal_id IS NULL OR work_order.item_version_id<>line.item_version_id OR
     NEW.base_unit_code<>line.base_unit_code OR line.line_kind<>'PRODUCT' THEN
    RAISE EXCEPTION 'production allocation must match a sales-order product line and MRP proposal';
  END IF;
  SELECT * INTO proposal FROM mrp_proposals WHERE id=work_order.mrp_proposal_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  SELECT state INTO proposal_state FROM mrp_proposal_effective_states WHERE proposal_id=proposal.id AND tenant_id=NEW.tenant_id;
  IF proposal.id IS NULL OR proposal.proposal_type<>'PRODUCTION' OR proposal.item_version_id<>line.item_version_id OR proposal_state<>'RELEASED' THEN
    RAISE EXCEPTION 'production allocation requires a released matching production proposal';
  END IF;
  SELECT coalesce(sum(a.base_quantity),0) INTO line_reserved FROM production_order_line_allocations a
    JOIN production_orders o ON o.id=a.production_order_id AND o.tenant_id=a.tenant_id
    JOIN production_order_effective_states s ON s.production_order_id=o.id AND s.tenant_id=o.tenant_id
    WHERE a.tenant_id=NEW.tenant_id AND a.sales_order_line_id=NEW.sales_order_line_id AND s.state<>'CANCELLED';
  SELECT coalesce(sum(a.base_quantity),0) INTO proposal_reserved FROM production_order_line_allocations a
    JOIN production_orders o ON o.id=a.production_order_id AND o.tenant_id=a.tenant_id
    JOIN production_order_effective_states s ON s.production_order_id=o.id AND s.tenant_id=o.tenant_id
    WHERE a.tenant_id=NEW.tenant_id AND o.mrp_proposal_id=work_order.mrp_proposal_id AND a.sales_order_line_id=NEW.sales_order_line_id AND s.state<>'CANCELLED';
  SELECT coalesce(sum(a.base_quantity),0) INTO order_allocated FROM production_order_line_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.production_order_id=NEW.production_order_id;
  SELECT coalesce(sum(a.allocated_quantity),0) INTO proposal_capacity FROM mrp_proposal_line_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.proposal_id=work_order.mrp_proposal_id AND a.sales_order_line_id=NEW.sales_order_line_id;
  IF line_reserved+NEW.base_quantity>line.base_quantity OR proposal_reserved+NEW.base_quantity>proposal_capacity OR order_allocated+NEW.base_quantity>work_order.planned_quantity THEN
    RAISE EXCEPTION 'production allocation exceeds sales demand, proposal, or work-order quantity';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_order_line_allocation_guard BEFORE INSERT ON production_order_line_allocations
  FOR EACH ROW EXECUTE FUNCTION validate_production_order_line_allocation();
CREATE TRIGGER production_order_line_allocation_immutable BEFORE UPDATE OR DELETE ON production_order_line_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();
