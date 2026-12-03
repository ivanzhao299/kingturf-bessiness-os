-- 1D additive contract. Historical revisions, signatures, orders and lines retain
-- NULL links; the new write path must supply links before the 1F gate is enabled.
ALTER TABLE quote_lines ADD CONSTRAINT quote_lines_id_tenant_unique UNIQUE(id,tenant_id);

-- The existing unit catalog is global. Each approved direction has one factor;
-- orders keep an immutable copy so later catalog corrections do not rewrite history.
CREATE TABLE commercial_unit_conversions (
  sales_unit_code text NOT NULL REFERENCES commercial_units(code),
  base_unit_code text NOT NULL REFERENCES commercial_units(code),
  conversion_factor numeric(24,12) NOT NULL CHECK(conversion_factor>0),
  PRIMARY KEY(sales_unit_code,base_unit_code)
);
CREATE FUNCTION validate_commercial_unit_conversion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sales_dimension text; base_dimension text;
BEGIN
  SELECT dimension INTO sales_dimension FROM commercial_units WHERE code=NEW.sales_unit_code;
  SELECT dimension INTO base_dimension FROM commercial_units WHERE code=NEW.base_unit_code;
  IF sales_dimension IS NULL OR base_dimension IS NULL OR sales_dimension<>base_dimension
     OR (NEW.sales_unit_code=NEW.base_unit_code AND NEW.conversion_factor<>1) THEN
    RAISE EXCEPTION 'approved unit conversion requires same dimension and identity factor one';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_unit_conversion_guard BEFORE INSERT OR UPDATE ON commercial_unit_conversions
  FOR EACH ROW EXECUTE FUNCTION validate_commercial_unit_conversion();
INSERT INTO commercial_unit_conversions(sales_unit_code,base_unit_code,conversion_factor)
  SELECT code,code,1 FROM commercial_units;

CREATE TABLE contract_payment_plan_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  contract_revision_id uuid NOT NULL,
  version integer NOT NULL CHECK(version > 0),
  quote_snapshot_id uuid NOT NULL,
  currency char(3) NOT NULL,
  signed_total numeric(24,6) NOT NULL CHECK(signed_total > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(tenant_id,id,contract_revision_id),
  UNIQUE(tenant_id,contract_revision_id,version),
  FOREIGN KEY(contract_revision_id,tenant_id) REFERENCES contract_revisions(id,tenant_id),
  FOREIGN KEY(quote_snapshot_id,tenant_id) REFERENCES quote_issued_snapshots(id,tenant_id),
  FOREIGN KEY(currency) REFERENCES commercial_currencies(code),
  FOREIGN KEY(created_by,tenant_id) REFERENCES employees(id,company_id)
);

CREATE TABLE contract_payment_plan_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  plan_version_id uuid NOT NULL,
  stage_number integer NOT NULL CHECK(stage_number > 0),
  stage_code text NOT NULL CHECK(stage_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  currency char(3) NOT NULL,
  due_event text NOT NULL CHECK(due_event IN ('ORDER_RELEASE','SHIPMENT','CALENDAR_DATE')),
  due_at date,
  cumulative_kind text NOT NULL CHECK(cumulative_kind IN ('RATIO','FIXED')),
  -- Cumulative ratio is 0..1; e.g. 0.30 means 30 percent of the signed total.
  cumulative_ratio numeric(18,12),
  cumulative_fixed_amount numeric(24,6),
  cumulative_due_amount numeric(24,6) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(tenant_id,plan_version_id,stage_number),
  UNIQUE(tenant_id,plan_version_id,stage_code),
  FOREIGN KEY(plan_version_id,tenant_id) REFERENCES contract_payment_plan_versions(id,tenant_id),
  FOREIGN KEY(currency) REFERENCES commercial_currencies(code),
  CHECK((due_event = 'CALENDAR_DATE') = (due_at IS NOT NULL)),
  CHECK((cumulative_kind = 'RATIO' AND cumulative_ratio IS NOT NULL
         AND cumulative_ratio BETWEEN 0 AND 1 AND cumulative_fixed_amount IS NULL)
     OR (cumulative_kind = 'FIXED' AND cumulative_ratio IS NULL
         AND cumulative_fixed_amount IS NOT NULL AND cumulative_fixed_amount >= 0))
);

ALTER TABLE contract_signature_evidence ADD COLUMN payment_plan_version_id uuid;
ALTER TABLE contract_signature_evidence ADD CONSTRAINT signature_plan_same_revision
  FOREIGN KEY(tenant_id,payment_plan_version_id,contract_revision_id)
  REFERENCES contract_payment_plan_versions(tenant_id,id,contract_revision_id);
ALTER TABLE contract_signature_evidence ADD CONSTRAINT signature_plan_lookup
  UNIQUE(tenant_id,id,contract_revision_id,payment_plan_version_id);

ALTER TABLE sales_orders ADD COLUMN payment_plan_version_id uuid;
ALTER TABLE sales_orders ADD CONSTRAINT order_signature_same_plan
  FOREIGN KEY(tenant_id,signature_evidence_id,contract_revision_id,payment_plan_version_id)
  REFERENCES contract_signature_evidence(tenant_id,id,contract_revision_id,payment_plan_version_id);
ALTER TABLE sales_orders ADD CONSTRAINT order_plan_same_revision
  FOREIGN KEY(tenant_id,payment_plan_version_id,contract_revision_id)
  REFERENCES contract_payment_plan_versions(tenant_id,id,contract_revision_id);

ALTER TABLE sales_order_lines ADD COLUMN quote_line_id uuid;
ALTER TABLE sales_order_lines ADD COLUMN line_kind text;
ALTER TABLE sales_order_lines ADD COLUMN item_version_id uuid;
ALTER TABLE sales_order_lines ADD COLUMN sales_unit_code text;
ALTER TABLE sales_order_lines ADD COLUMN base_unit_code text;
ALTER TABLE sales_order_lines ADD COLUMN conversion_factor numeric(24,12);
ALTER TABLE sales_order_lines ADD COLUMN base_quantity numeric(24,6);
ALTER TABLE sales_order_lines ADD COLUMN required_at date;
ALTER TABLE sales_order_lines ADD COLUMN allocated_discount numeric(24,6);
-- The original gross-line invariant remains exact for historical NULL-discount rows.
-- New rows retain the issued gross unit price and record their own net line total.
ALTER TABLE sales_order_lines DROP CONSTRAINT sales_order_lines_check;
ALTER TABLE sales_order_lines ADD CONSTRAINT sales_order_line_discount_amount
  CHECK(allocated_discount IS NULL OR allocated_discount>=0);
ALTER TABLE sales_order_lines ADD CONSTRAINT sales_order_line_net_total
  CHECK(total=trunc(quantity*unit_price,6)-coalesce(allocated_discount,0));
ALTER TABLE sales_order_lines ADD CONSTRAINT order_line_quote_same_tenant
  FOREIGN KEY(quote_line_id,tenant_id) REFERENCES quote_lines(id,tenant_id);
ALTER TABLE sales_order_lines ADD CONSTRAINT order_line_item_same_tenant
  FOREIGN KEY(item_version_id,tenant_id) REFERENCES manufacturing_item_versions(id,tenant_id);
ALTER TABLE sales_order_lines ADD CONSTRAINT order_line_sales_unit
  FOREIGN KEY(sales_unit_code) REFERENCES commercial_units(code);
ALTER TABLE sales_order_lines ADD CONSTRAINT order_line_base_unit
  FOREIGN KEY(base_unit_code) REFERENCES commercial_units(code);
CREATE UNIQUE INDEX sales_order_line_quote_once
  ON sales_order_lines(tenant_id,sales_order_id,quote_line_id) WHERE quote_line_id IS NOT NULL;

CREATE FUNCTION validate_contract_payment_plan_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pinned record; expected_version integer;
BEGIN
  SELECT cr.quote_snapshot_id,qr.currency,qr.total INTO pinned
    FROM contract_revisions cr
    JOIN quote_revisions qr ON qr.id=cr.quote_revision_id AND qr.tenant_id=cr.tenant_id
    WHERE cr.id=NEW.contract_revision_id AND cr.tenant_id=NEW.tenant_id
      AND NOT EXISTS(SELECT 1 FROM contract_signature_evidence se
                     WHERE se.tenant_id=cr.tenant_id AND se.contract_revision_id=cr.id)
    FOR UPDATE OF cr;
  IF NOT FOUND OR pinned.quote_snapshot_id<>NEW.quote_snapshot_id
     OR pinned.currency<>NEW.currency OR pinned.total<>NEW.signed_total THEN
    RAISE EXCEPTION 'payment plan must match unsigned contract and exact quote total/currency';
  END IF;
  SELECT coalesce(max(version),0)+1 INTO expected_version FROM contract_payment_plan_versions
    WHERE tenant_id=NEW.tenant_id AND contract_revision_id=NEW.contract_revision_id;
  IF NEW.version<>expected_version THEN RAISE EXCEPTION 'payment plan version is not sequential'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contract_payment_plan_version_guard BEFORE INSERT ON contract_payment_plan_versions
  FOR EACH ROW EXECUTE FUNCTION validate_contract_payment_plan_version();

CREATE FUNCTION validate_contract_payment_plan_stage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE plan record; previous_amount numeric(24,6); expected_amount numeric(24,6); previous_number integer;
BEGIN
  SELECT p.signed_total,p.contract_revision_id,p.currency INTO plan
    FROM contract_payment_plan_versions p
    WHERE p.id=NEW.plan_version_id AND p.tenant_id=NEW.tenant_id FOR UPDATE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM contract_signature_evidence se
                         WHERE se.tenant_id=NEW.tenant_id AND se.contract_revision_id=plan.contract_revision_id) THEN
    RAISE EXCEPTION 'signed or missing payment plan cannot accept stages';
  END IF;
  SELECT coalesce(max(stage_number),0),coalesce(max(cumulative_due_amount),0)
    INTO previous_number,previous_amount FROM contract_payment_plan_stages
    WHERE tenant_id=NEW.tenant_id AND plan_version_id=NEW.plan_version_id;
  expected_amount:=CASE NEW.cumulative_kind
    WHEN 'RATIO' THEN ceil(plan.signed_total*NEW.cumulative_ratio*1000000)/1000000
    ELSE NEW.cumulative_fixed_amount END;
  IF NEW.currency<>plan.currency OR NEW.stage_number<>previous_number+1
     OR NEW.cumulative_due_amount<>expected_amount
     OR NEW.cumulative_due_amount<previous_amount OR NEW.cumulative_due_amount>plan.signed_total THEN
    RAISE EXCEPTION 'payment stage order, currency threshold or monotonicity invalid';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contract_payment_plan_stage_guard BEFORE INSERT ON contract_payment_plan_stages
  FOR EACH ROW EXECUTE FUNCTION validate_contract_payment_plan_stage();

CREATE FUNCTION validate_signature_payment_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE plan_total numeric(24,6); final_due numeric(24,6); final_number integer;
BEGIN
  PERFORM 1 FROM contract_revisions cr WHERE cr.id=NEW.contract_revision_id
    AND cr.tenant_id=NEW.tenant_id FOR UPDATE;
  IF NEW.payment_plan_version_id IS NULL THEN
    RAISE EXCEPTION 'new signature requires a complete payment plan';
  END IF;
  -- Serialize signature against concurrent stage inserts, which lock the plan row.
  SELECT p.signed_total INTO plan_total FROM contract_payment_plan_versions p
    WHERE p.id=NEW.payment_plan_version_id AND p.tenant_id=NEW.tenant_id
      AND p.contract_revision_id=NEW.contract_revision_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'signature payment plan does not belong to contract'; END IF;
  SELECT s.stage_number,s.cumulative_due_amount INTO final_number,final_due
    FROM contract_payment_plan_stages s WHERE s.tenant_id=NEW.tenant_id
      AND s.plan_version_id=NEW.payment_plan_version_id ORDER BY s.stage_number DESC LIMIT 1;
  IF final_number IS NULL OR final_due<>plan_total OR NOT EXISTS(
    SELECT 1 FROM contract_payment_plan_stages s WHERE s.tenant_id=NEW.tenant_id
      AND s.plan_version_id=NEW.payment_plan_version_id AND s.stage_number=1
  ) THEN RAISE EXCEPTION 'signature requires a payment plan covering the signed total'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contract_signature_payment_plan_guard BEFORE INSERT ON contract_signature_evidence
  FOR EACH ROW EXECUTE FUNCTION validate_signature_payment_plan();

CREATE FUNCTION validate_order_payment_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pinned uuid;
BEGIN
  SELECT payment_plan_version_id INTO pinned FROM contract_signature_evidence
    WHERE id=NEW.signature_evidence_id AND tenant_id=NEW.tenant_id;
  IF pinned IS DISTINCT FROM NEW.payment_plan_version_id THEN
    RAISE EXCEPTION 'order must pin the exact signed payment plan version';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_order_payment_plan_guard BEFORE INSERT ON sales_orders
  FOR EACH ROW EXECUTE FUNCTION validate_order_payment_plan();

CREATE FUNCTION validate_order_line_provenance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE quote_line record;
BEGIN
  IF NEW.quote_line_id IS NULL AND NEW.line_kind IS NULL AND NEW.item_version_id IS NULL
     AND NEW.sales_unit_code IS NULL AND NEW.base_unit_code IS NULL
     AND NEW.conversion_factor IS NULL AND NEW.base_quantity IS NULL
     AND NEW.required_at IS NULL AND NEW.allocated_discount IS NULL THEN RETURN NEW; END IF;
  IF NEW.quote_line_id IS NULL OR NEW.line_kind IS NULL
     OR NEW.line_kind NOT IN ('PRODUCT','SERVICE') THEN
    RAISE EXCEPTION 'new order line requires quote line and kind';
  END IF;
  SELECT ql.quote_revision_id,ql.quantity,ql.unit_code,ql.unit_price,ql.total INTO quote_line
    FROM quote_lines ql WHERE ql.id=NEW.quote_line_id AND ql.tenant_id=NEW.tenant_id;
  IF NOT FOUND OR NOT EXISTS(
    SELECT 1 FROM sales_orders so WHERE so.id=NEW.sales_order_id AND so.tenant_id=NEW.tenant_id
      AND so.quote_revision_id=quote_line.quote_revision_id
  ) OR NEW.quantity<>quote_line.quantity OR NEW.unit_price<>quote_line.unit_price
    OR NEW.allocated_discount IS NULL OR NEW.allocated_discount>quote_line.total
    OR NEW.total<>quote_line.total-NEW.allocated_discount OR NEW.sales_unit_code IS NULL
    OR NEW.sales_unit_code<>quote_line.unit_code THEN
    RAISE EXCEPTION 'order line must freeze the selected issued quote line';
  END IF;
  IF NEW.line_kind='PRODUCT' THEN
    IF NEW.item_version_id IS NULL OR NEW.base_unit_code IS NULL OR NEW.conversion_factor IS NULL
       OR NEW.conversion_factor<=0 OR NEW.base_quantity IS NULL OR NEW.required_at IS NULL
       OR NEW.base_quantity<>trunc(NEW.quantity*NEW.conversion_factor,6) THEN
      RAISE EXCEPTION 'product order line lacks frozen material, unit or due-date basis';
    END IF;
    IF NOT EXISTS(SELECT 1 FROM manufacturing_item_versions v
                  JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
                  WHERE v.id=NEW.item_version_id AND v.tenant_id=NEW.tenant_id
                    AND v.status='PUBLISHED' AND i.base_unit_code=NEW.base_unit_code
                    AND i.item_type='FINISHED_GOOD') OR NOT EXISTS(
      SELECT 1 FROM commercial_unit_conversions u
        WHERE u.sales_unit_code=NEW.sales_unit_code AND u.base_unit_code=NEW.base_unit_code
          AND u.conversion_factor=NEW.conversion_factor
    ) OR NEW.base_quantity<=0 THEN
      RAISE EXCEPTION 'product order line requires approved item and same-dimension unit conversion';
    END IF;
  ELSIF NEW.item_version_id IS NOT NULL OR NEW.base_unit_code IS NOT NULL
      OR NEW.conversion_factor IS NOT NULL OR NEW.base_quantity IS NOT NULL OR NEW.required_at IS NOT NULL THEN
    RAISE EXCEPTION 'service order line cannot create material demand';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_order_line_provenance_guard BEFORE INSERT ON sales_order_lines
  FOR EACH ROW EXECUTE FUNCTION validate_order_line_provenance();

CREATE FUNCTION validate_new_order_line_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_key uuid; tenant_key uuid; order_row record; line_count bigint;
        mapped_count bigint; gross_sum numeric; discount_sum numeric; quote_count bigint;
        quote_subtotal numeric; quote_discount numeric;
BEGIN
  IF TG_TABLE_NAME='sales_orders' THEN
    order_key:=NEW.id;
  ELSE
    order_key:=NEW.sales_order_id;
  END IF;
  tenant_key:=NEW.tenant_id;
  SELECT payment_plan_version_id,quote_revision_id INTO order_row FROM sales_orders
    WHERE id=order_key AND tenant_id=tenant_key;
  IF order_row.payment_plan_version_id IS NULL THEN RETURN NULL; END IF;
  SELECT count(*),count(quote_line_id),coalesce(sum(total+allocated_discount),0),
         coalesce(sum(allocated_discount),0)
    INTO line_count,mapped_count,gross_sum,discount_sum FROM sales_order_lines
    WHERE tenant_id=tenant_key AND sales_order_id=order_key;
  SELECT count(*) INTO quote_count FROM quote_lines
    WHERE tenant_id=tenant_key AND quote_revision_id=order_row.quote_revision_id;
  SELECT subtotal,discount INTO quote_subtotal,quote_discount FROM quote_revisions
    WHERE id=order_row.quote_revision_id AND tenant_id=tenant_key;
  IF line_count<>quote_count OR mapped_count<>line_count OR gross_sum<>quote_subtotal
     OR discount_sum<>quote_discount THEN
    RAISE EXCEPTION 'order lines must cover every signed quote line and exact discount';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER sales_order_quote_coverage_from_order AFTER INSERT ON sales_orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_new_order_line_coverage();
CREATE CONSTRAINT TRIGGER sales_order_quote_coverage_from_line AFTER INSERT ON sales_order_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_new_order_line_coverage();

CREATE TRIGGER contract_payment_plan_versions_immutable BEFORE UPDATE OR DELETE ON contract_payment_plan_versions
  FOR EACH ROW EXECUTE FUNCTION protect_commercial_frozen_row();
CREATE TRIGGER contract_payment_plan_stages_immutable BEFORE UPDATE OR DELETE ON contract_payment_plan_stages
  FOR EACH ROW EXECUTE FUNCTION protect_commercial_frozen_row();
