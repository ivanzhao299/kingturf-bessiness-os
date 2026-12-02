-- Persist the customer sales-line provenance for every manufactured physical roll.
-- A roll is assigned once, at receipt; downstream shipment must consume this key.
CREATE TABLE production_roll_line_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  production_roll_id uuid NOT NULL,
  production_order_id uuid NOT NULL,
  sales_order_line_id uuid NOT NULL,
  allocated_quantity numeric(24,6) NOT NULL CHECK (allocated_quantity > 0),
  base_unit_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  canonical_hash char(64) NOT NULL,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, production_roll_id),
  FOREIGN KEY (production_roll_id, tenant_id) REFERENCES production_rolls(id, tenant_id),
  FOREIGN KEY (production_order_id, tenant_id) REFERENCES production_orders(id, tenant_id),
  FOREIGN KEY (sales_order_line_id, tenant_id) REFERENCES sales_order_lines(id, tenant_id),
  FOREIGN KEY (tenant_id, production_order_id, sales_order_line_id)
    REFERENCES production_order_line_allocations(tenant_id, production_order_id, sales_order_line_id),
  FOREIGN KEY (base_unit_code) REFERENCES commercial_units(code)
);
CREATE INDEX production_roll_line_allocations_line_idx
  ON production_roll_line_allocations(tenant_id, sales_order_line_id);

CREATE FUNCTION validate_production_roll_line_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE roll production_rolls%ROWTYPE; line sales_order_lines%ROWTYPE;
        allocation production_order_line_allocations%ROWTYPE; used numeric(24,6);
BEGIN
  SELECT * INTO roll FROM production_rolls
   WHERE tenant_id=NEW.tenant_id AND id=NEW.production_roll_id FOR UPDATE;
  SELECT * INTO line FROM sales_order_lines
   WHERE tenant_id=NEW.tenant_id AND id=NEW.sales_order_line_id FOR UPDATE;
  SELECT * INTO allocation FROM production_order_line_allocations
   WHERE tenant_id=NEW.tenant_id AND production_order_id=NEW.production_order_id
     AND sales_order_line_id=NEW.sales_order_line_id FOR UPDATE;
  IF roll.id IS NULL OR line.id IS NULL OR allocation.production_order_id IS NULL OR
     roll.production_order_id<>NEW.production_order_id OR roll.item_version_id<>line.item_version_id OR
     roll.quantity<>NEW.allocated_quantity OR allocation.base_unit_code<>NEW.base_unit_code OR
     line.base_unit_code<>NEW.base_unit_code OR line.line_kind<>'PRODUCT' THEN
    RAISE EXCEPTION 'production roll allocation must match its work order, item, exact roll quantity, and sales line';
  END IF;
  SELECT coalesce(sum(a.allocated_quantity),0) INTO used
    FROM production_roll_line_allocations a
   WHERE a.tenant_id=NEW.tenant_id AND a.sales_order_line_id=NEW.sales_order_line_id;
  IF used+NEW.allocated_quantity>line.base_quantity OR
     used+NEW.allocated_quantity>allocation.base_quantity THEN
    RAISE EXCEPTION 'production roll allocation exceeds remaining sales line quantity';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_roll_line_allocation_guard
  BEFORE INSERT ON production_roll_line_allocations
  FOR EACH ROW EXECUTE FUNCTION validate_production_roll_line_allocation();

CREATE FUNCTION protect_production_roll_line_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'production roll sales-line allocation is immutable';
END $$;
CREATE TRIGGER production_roll_line_allocation_immutable
  BEFORE UPDATE OR DELETE ON production_roll_line_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_production_roll_line_allocation();

CREATE OR REPLACE FUNCTION validate_shipment_request_roll_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allocation production_roll_line_allocations%ROWTYPE;
BEGIN
  IF NEW.production_roll_id IS NULL OR NEW.sales_order_line_id IS NULL THEN
    RAISE EXCEPTION 'shipment request requires a production roll source allocation';
  END IF;
  SELECT * INTO allocation FROM production_roll_line_allocations
   WHERE tenant_id=NEW.tenant_id AND production_roll_id=NEW.production_roll_id;
  IF allocation.id IS NULL OR allocation.production_order_id<>NEW.production_order_id OR
     allocation.sales_order_line_id<>NEW.sales_order_line_id OR
     NEW.requested_quantity<>allocation.allocated_quantity THEN
    RAISE EXCEPTION 'shipment request must preserve the production roll sales-line allocation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipment_request_roll_source_guard
  BEFORE INSERT OR UPDATE OF sales_order_line_id,production_roll_id,production_order_id,requested_quantity
  ON shipment_release_requests
  FOR EACH ROW EXECUTE FUNCTION validate_shipment_request_roll_source();
