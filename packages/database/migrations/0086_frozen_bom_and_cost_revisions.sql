-- Freeze the manufacturing basis when an order is created. Historical rows stay NULL.
ALTER TABLE production_orders ADD COLUMN bom_version_id uuid;
ALTER TABLE production_orders
  ADD CONSTRAINT production_order_bom_version_fk
  FOREIGN KEY(bom_version_id,tenant_id) REFERENCES manufacturing_bom_versions(id,tenant_id);

CREATE FUNCTION validate_production_order_bom_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.bom_version_id IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS(
    SELECT 1 FROM manufacturing_bom_versions b
    WHERE b.tenant_id=NEW.tenant_id AND b.id=NEW.bom_version_id
      AND b.status='PUBLISHED' AND b.product_item_version_id=NEW.item_version_id
      AND b.effective_at<=now()
  ) THEN
    RAISE EXCEPTION 'production order BOM version must be a published BOM for the order item version';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_order_bom_version_guard
  BEFORE INSERT ON production_orders FOR EACH ROW
  EXECUTE FUNCTION validate_production_order_bom_version();

-- The submitted calculation and its rejection history remain immutable.
ALTER TABLE production_cost_runs
  ADD COLUMN revision_number integer NOT NULL DEFAULT 1 CHECK(revision_number>0),
  ADD COLUMN supersedes_cost_run_id uuid,
  ADD COLUMN bom_version_id uuid;
ALTER TABLE production_cost_runs
  DROP CONSTRAINT production_cost_runs_tenant_id_production_order_id_key,
  ADD CONSTRAINT production_cost_runs_order_revision_unique UNIQUE(tenant_id,production_order_id,revision_number),
  ADD CONSTRAINT production_cost_runs_supersedes_fk
    FOREIGN KEY(supersedes_cost_run_id,tenant_id) REFERENCES production_cost_runs(id,tenant_id),
  ADD CONSTRAINT production_cost_runs_bom_version_fk
    FOREIGN KEY(bom_version_id,tenant_id) REFERENCES manufacturing_bom_versions(id,tenant_id),
  ADD CONSTRAINT production_cost_runs_revision_parent_check
    CHECK((revision_number=1 AND supersedes_cost_run_id IS NULL) OR
          (revision_number>1 AND supersedes_cost_run_id IS NOT NULL));
CREATE UNIQUE INDEX production_cost_runs_one_successor
  ON production_cost_runs(tenant_id,supersedes_cost_run_id)
  WHERE supersedes_cost_run_id IS NOT NULL;

CREATE VIEW production_cost_current_runs AS
SELECT r.*,s.state,o.bom_version_id order_bom_version_id
FROM production_cost_runs r
JOIN production_cost_run_effective_states s ON s.tenant_id=r.tenant_id AND s.cost_run_id=r.id
JOIN production_orders o ON o.tenant_id=r.tenant_id AND o.id=r.production_order_id
JOIN LATERAL (
  SELECT max(x.revision_number) revision_number
  FROM production_cost_runs x
  WHERE x.tenant_id=r.tenant_id AND x.production_order_id=r.production_order_id
) latest ON latest.revision_number=r.revision_number;

-- Frozen work orders only require rates for their frozen BOM. NULL references
-- preserve the historical all-published-BOM union exactly.
CREATE OR REPLACE FUNCTION validate_production_cost_run() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE order_state production_order_state; frozen_bom uuid; missing integer; BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.production_order_id::text,0));
  SELECT state INTO order_state FROM production_order_effective_states WHERE tenant_id=NEW.tenant_id AND production_order_id=NEW.production_order_id;
  IF order_state<>'COMPLETED' THEN RAISE EXCEPTION 'manufacturing cost calculation requires a completed production order'; END IF;
  SELECT bom_version_id INTO frozen_bom FROM production_orders WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_id;
  IF frozen_bom IS NOT NULL THEN
    SELECT count(*) INTO missing FROM manufacturing_bom_lines l JOIN manufacturing_bom_versions b ON b.id=l.bom_version_id AND b.tenant_id=l.tenant_id
    WHERE b.tenant_id=NEW.tenant_id AND b.id=frozen_bom
    AND NOT EXISTS(SELECT 1 FROM production_cost_policy_material_rates x WHERE x.tenant_id=NEW.tenant_id AND x.policy_id=NEW.policy_id AND x.item_version_id=l.component_item_version_id);
  ELSE
    SELECT count(*) INTO missing FROM manufacturing_bom_lines l JOIN manufacturing_bom_versions b ON b.id=l.bom_version_id AND b.tenant_id=l.tenant_id
    WHERE b.tenant_id=NEW.tenant_id AND b.product_item_version_id=(SELECT item_version_id FROM production_orders WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_id)
    AND b.status='PUBLISHED' AND NOT EXISTS(SELECT 1 FROM production_cost_policy_material_rates x WHERE x.tenant_id=NEW.tenant_id AND x.policy_id=NEW.policy_id AND x.item_version_id=l.component_item_version_id);
  END IF;
  IF missing>0 THEN RAISE EXCEPTION 'manufacturing cost policy is missing BOM material rates'; END IF; RETURN NEW;
END $$;

CREATE FUNCTION validate_production_cost_run_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  order_state production_order_state;
  order_bom uuid;
  prior_id uuid;
  prior_state production_cost_run_state;
  prior_revision integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.production_order_id::text,0));
  SELECT s.state,o.bom_version_id INTO order_state,order_bom
  FROM production_order_effective_states s
  JOIN production_orders o ON o.tenant_id=s.tenant_id AND o.id=s.production_order_id
  WHERE s.tenant_id=NEW.tenant_id AND s.production_order_id=NEW.production_order_id;
  IF order_state<>'COMPLETED' THEN
    RAISE EXCEPTION 'manufacturing cost calculation requires a completed production order';
  END IF;
  IF NEW.bom_version_id IS DISTINCT FROM order_bom THEN
    RAISE EXCEPTION 'manufacturing cost run must use the production order BOM version';
  END IF;

  SELECT r.id,s.state,r.revision_number INTO prior_id,prior_state,prior_revision
  FROM production_cost_runs r
  JOIN production_cost_run_effective_states s ON s.tenant_id=r.tenant_id AND s.cost_run_id=r.id
  WHERE r.tenant_id=NEW.tenant_id AND r.production_order_id=NEW.production_order_id
  ORDER BY r.revision_number DESC LIMIT 1;
  IF prior_id IS NULL THEN
    IF NEW.revision_number<>1 OR NEW.supersedes_cost_run_id IS NOT NULL THEN
      RAISE EXCEPTION 'first manufacturing cost run must start at revision one';
    END IF;
  ELSE
    IF prior_state<>'REJECTED'
      OR NEW.revision_number<>prior_revision+1
      OR NEW.supersedes_cost_run_id<>prior_id THEN
      RAISE EXCEPTION 'only the rejected current manufacturing cost run may be revised';
    END IF;
  END IF;

  RETURN NEW;
END $$;
CREATE TRIGGER production_cost_run_revision_guard
  BEFORE INSERT ON production_cost_runs FOR EACH ROW
  EXECUTE FUNCTION validate_production_cost_run_revision();

CREATE OR REPLACE FUNCTION require_approved_cost_before_close() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state='CLOSED' AND NOT EXISTS(
    SELECT 1 FROM production_cost_current_runs c
    WHERE c.tenant_id=NEW.tenant_id AND c.production_order_id=NEW.production_order_id
      AND c.state='APPROVED' AND c.bom_version_id IS NOT DISTINCT FROM c.order_bom_version_id
  ) THEN
    RAISE EXCEPTION 'production order close requires approved current actual manufacturing cost';
  END IF;
  RETURN NEW;
END $$;

-- The BOM component decision is frozen when present; legacy NULL orders keep
-- the published-version union used before this migration.
CREATE OR REPLACE FUNCTION validate_production_execution_entry()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  state production_order_state;
  linked_order uuid;
  planned numeric(24,6);
  reported numeric(24,6);
  movement inventory_movements%ROWTYPE;
  quality text;
  bom_component boolean;
  frozen_bom uuid;
  issued numeric(24,6);
  returned numeric(24,6);
BEGIN
  -- The inventory guard is acquired by the movement INSERT first.  Keep the
  -- existing resource -> production-order lock order and perform the return
  -- aggregate check after the order advisory lock has serialized this order.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.production_order_id::text,0));
  SELECT s.state,o.planned_quantity INTO state,planned
  FROM production_orders o
  JOIN production_order_effective_states s
    ON s.tenant_id=o.tenant_id AND s.production_order_id=o.id
  WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.production_order_id;
  IF TG_TABLE_NAME='production_material_transactions' THEN
    IF state NOT IN('RELEASED','IN_PROGRESS') THEN
      RAISE EXCEPTION 'material posting requires a released or active order';
    END IF;
    SELECT * INTO movement FROM inventory_movements m
    WHERE m.tenant_id=NEW.tenant_id AND m.id=NEW.inventory_movement_id;
    SELECT quality_status INTO quality FROM inventory_lot_effective_quality
    WHERE tenant_id=NEW.tenant_id AND lot_id=NEW.lot_id;
    SELECT o.bom_version_id INTO frozen_bom FROM production_orders o
    WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.production_order_id;
    IF frozen_bom IS NOT NULL THEN
      SELECT EXISTS(
        SELECT 1 FROM manufacturing_bom_lines l
        WHERE l.tenant_id=NEW.tenant_id AND l.bom_version_id=frozen_bom
          AND l.component_item_version_id=NEW.item_version_id
      ) INTO bom_component;
    ELSE
      SELECT EXISTS(
        SELECT 1
        FROM production_orders o
        JOIN manufacturing_bom_versions b
          ON b.tenant_id=o.tenant_id AND b.product_item_version_id=o.item_version_id AND b.status='PUBLISHED'
        JOIN manufacturing_bom_lines l
          ON l.tenant_id=b.tenant_id AND l.bom_version_id=b.id
        WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.production_order_id
          AND l.component_item_version_id=NEW.item_version_id
      ) INTO bom_component;
    END IF;
    IF NEW.transaction_type='ISSUE' AND (quality<>'RELEASED' OR NOT bom_component) THEN
      RAISE EXCEPTION 'production issue requires released BOM material';
    END IF;
    IF movement.id IS NULL
      OR movement.item_version_id<>NEW.item_version_id
      OR movement.lot_id<>NEW.lot_id
      OR movement.location_id<>NEW.location_id
      OR movement.source_type<>'PRODUCTION_ORDER'
      OR movement.source_id<>NEW.production_order_id
      OR (NEW.transaction_type='ISSUE' AND (movement.movement_type<>'ISSUE' OR movement.quantity_delta<>-NEW.quantity))
      OR (NEW.transaction_type='RETURN' AND (movement.movement_type<>'RETURN' OR movement.quantity_delta<>NEW.quantity))
    THEN
      RAISE EXCEPTION 'production material transaction must match its inventory movement';
    END IF;
    -- This mutable row complements the advisory lock. Under REPEATABLE READ
    -- a waiter that started from an older snapshot gets a serialization error
    -- instead of reusing a stale aggregate after the predecessor commits.
    INSERT INTO production_material_guards AS guard(
      tenant_id,production_order_id,item_version_id,lot_id,location_id,revision
    ) VALUES(
      NEW.tenant_id,NEW.production_order_id,NEW.item_version_id,NEW.lot_id,NEW.location_id,1
    )
    ON CONFLICT(tenant_id,production_order_id,item_version_id,lot_id,location_id)
      DO UPDATE SET revision=guard.revision+1;
    IF NEW.transaction_type='RETURN' THEN
      SELECT
        coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0),
        coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0)
      INTO issued,returned
      FROM production_material_transactions
      WHERE tenant_id=NEW.tenant_id
        AND production_order_id=NEW.production_order_id
        AND item_version_id=NEW.item_version_id
        AND lot_id=NEW.lot_id
        AND location_id=NEW.location_id;
      IF returned + NEW.quantity > issued THEN
        RAISE EXCEPTION 'production return exceeds cumulative issue for material resource';
      END IF;
    END IF;
  ELSE
    IF state<>'IN_PROGRESS' THEN
      RAISE EXCEPTION 'operation reporting requires an active order';
    END IF;
    SELECT production_order_id INTO linked_order
    FROM production_order_operations
    WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_operation_id;
    IF linked_order IS NULL OR linked_order<>NEW.production_order_id THEN
      RAISE EXCEPTION 'operation report must belong to the production order';
    END IF;
    SELECT coalesce(sum(good_quantity),0)+NEW.good_quantity INTO reported
    FROM production_operation_reports
    WHERE tenant_id=NEW.tenant_id AND production_order_operation_id=NEW.production_order_operation_id;
    IF reported>planned THEN
      RAISE EXCEPTION 'reported good quantity exceeds planned production quantity';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- Q6 decimal half-away-from-zero rounding is implemented at the API calculation
-- boundary. Quantities/minutes continue to use the existing truncation rules.
