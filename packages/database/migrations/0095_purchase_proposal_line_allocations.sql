-- Trace purchase recommendations back to their sales-order demand and reserve each
-- recommendation once across concurrent purchase orders. Short-closes and cancellation
-- append capacity releases so the original MRP suggestion can be replenished safely.

CREATE TABLE purchase_order_line_mrp_allocations(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  purchase_order_line_id uuid NOT NULL,
  mrp_proposal_id uuid NOT NULL,
  mrp_proposal_line_allocation_id uuid,
  sales_order_line_id uuid,
  allocated_quantity numeric(24,6) NOT NULL CHECK(allocated_quantity>0),
  proposal_unit_code text NOT NULL,
  canonical_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  FOREIGN KEY(purchase_order_line_id,tenant_id) REFERENCES purchase_order_lines(id,tenant_id),
  FOREIGN KEY(mrp_proposal_id,tenant_id) REFERENCES mrp_proposals(id,tenant_id),
  FOREIGN KEY(mrp_proposal_line_allocation_id,tenant_id) REFERENCES mrp_proposal_line_allocations(id,tenant_id),
  FOREIGN KEY(sales_order_line_id,tenant_id) REFERENCES sales_order_lines(id,tenant_id),
  FOREIGN KEY(proposal_unit_code) REFERENCES commercial_units(code),
  CHECK((mrp_proposal_line_allocation_id IS NULL)=(sales_order_line_id IS NULL))
);
CREATE UNIQUE INDEX purchase_order_line_mrp_allocations_source_uq
  ON purchase_order_line_mrp_allocations(tenant_id,purchase_order_line_id,mrp_proposal_line_allocation_id)
  WHERE mrp_proposal_line_allocation_id IS NOT NULL;
CREATE UNIQUE INDEX purchase_order_line_mrp_allocations_unattributed_uq
  ON purchase_order_line_mrp_allocations(tenant_id,purchase_order_line_id)
  WHERE mrp_proposal_line_allocation_id IS NULL;
CREATE INDEX purchase_order_line_mrp_allocations_proposal_idx
  ON purchase_order_line_mrp_allocations(tenant_id,mrp_proposal_id);
CREATE INDEX purchase_order_line_mrp_allocations_source_idx
  ON purchase_order_line_mrp_allocations(tenant_id,sales_order_line_id)
  WHERE sales_order_line_id IS NOT NULL;

CREATE TABLE purchase_order_line_mrp_releases(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  purchase_order_line_mrp_allocation_id uuid NOT NULL,
  purchase_order_line_id uuid NOT NULL,
  short_close_id uuid,
  release_reason text NOT NULL CHECK(release_reason IN('SHORT_CLOSE','CANCEL')),
  released_quantity numeric(24,6) NOT NULL CHECK(released_quantity>0),
  canonical_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  FOREIGN KEY(purchase_order_line_mrp_allocation_id,tenant_id) REFERENCES purchase_order_line_mrp_allocations(id,tenant_id),
  FOREIGN KEY(purchase_order_line_id,tenant_id) REFERENCES purchase_order_lines(id,tenant_id),
  FOREIGN KEY(short_close_id,tenant_id) REFERENCES purchase_order_line_short_closures(id,tenant_id),
  CHECK((release_reason='SHORT_CLOSE')=(short_close_id IS NOT NULL))
);
CREATE UNIQUE INDEX purchase_order_line_mrp_releases_close_uq
  ON purchase_order_line_mrp_releases(tenant_id,short_close_id,purchase_order_line_mrp_allocation_id)
  WHERE short_close_id IS NOT NULL;
CREATE UNIQUE INDEX purchase_order_line_mrp_releases_cancel_uq
  ON purchase_order_line_mrp_releases(tenant_id,purchase_order_line_mrp_allocation_id)
  WHERE release_reason='CANCEL';
CREATE INDEX purchase_order_line_mrp_releases_allocation_idx
  ON purchase_order_line_mrp_releases(tenant_id,purchase_order_line_mrp_allocation_id);

CREATE FUNCTION validate_purchase_order_line_mrp_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal mrp_proposals%ROWTYPE; order_item uuid; order_quantity numeric(24,6); order_proposal uuid;
  source mrp_proposal_line_allocations%ROWTYPE; source_item uuid; source_unit text;
  proposal_reserved numeric(24,6); source_reserved numeric(24,6); line_reserved numeric(24,6);
BEGIN
  SELECT * INTO proposal FROM mrp_proposals WHERE id=NEW.mrp_proposal_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  SELECT pol.item_version_id,pol.quantity,po.mrp_proposal_id INTO order_item,order_quantity,order_proposal
    FROM purchase_order_lines pol JOIN purchase_orders po ON po.id=pol.purchase_order_id AND po.tenant_id=pol.tenant_id
    WHERE pol.id=NEW.purchase_order_line_id AND pol.tenant_id=NEW.tenant_id FOR UPDATE OF pol,po;
  IF proposal.id IS NULL OR proposal.proposal_type<>'PURCHASE' OR order_item IS NULL OR
     proposal.item_version_id<>order_item OR order_proposal IS DISTINCT FROM NEW.mrp_proposal_id THEN
    RAISE EXCEPTION 'purchase order allocation requires a matching purchase proposal item';
  END IF;
  SELECT i.base_unit_code INTO source_unit
    FROM manufacturing_item_versions v JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
    WHERE v.id=proposal.item_version_id AND v.tenant_id=NEW.tenant_id;
  IF source_unit IS NULL OR NEW.proposal_unit_code<>source_unit THEN
    RAISE EXCEPTION 'purchase order allocation unit must match the proposal item base unit';
  END IF;
  IF NEW.mrp_proposal_line_allocation_id IS NOT NULL THEN
    SELECT * INTO source FROM mrp_proposal_line_allocations
      WHERE id=NEW.mrp_proposal_line_allocation_id AND tenant_id=NEW.tenant_id FOR UPDATE;
    IF source.id IS NULL OR source.proposal_id<>proposal.id OR
       source.sales_order_line_id<>NEW.sales_order_line_id OR source.proposal_unit_code<>NEW.proposal_unit_code THEN
      RAISE EXCEPTION 'purchase order allocation must preserve its MRP demand source line';
    END IF;
    SELECT coalesce(sum(a.allocated_quantity-r.released_quantity),0) INTO source_reserved
      FROM purchase_order_line_mrp_allocations a
      LEFT JOIN LATERAL(SELECT coalesce(sum(x.released_quantity),0) released_quantity
        FROM purchase_order_line_mrp_releases x
        WHERE x.tenant_id=a.tenant_id AND x.purchase_order_line_mrp_allocation_id=a.id) r ON true
      WHERE a.tenant_id=NEW.tenant_id AND a.mrp_proposal_line_allocation_id=source.id;
    IF source_reserved+NEW.allocated_quantity>source.allocated_quantity THEN
      RAISE EXCEPTION 'purchase orders exceed the source MRP demand allocation';
    END IF;
  ELSE
    IF EXISTS(SELECT 1 FROM mrp_proposal_line_allocations a
      WHERE a.tenant_id=NEW.tenant_id AND a.proposal_id=proposal.id) THEN
      RAISE EXCEPTION 'sales-order sourced purchase proposals require line-level source allocations';
    END IF;
  END IF;
  SELECT coalesce(sum(a.allocated_quantity-r.released_quantity),0) INTO proposal_reserved
    FROM purchase_order_line_mrp_allocations a
    LEFT JOIN LATERAL(SELECT coalesce(sum(x.released_quantity),0) released_quantity
      FROM purchase_order_line_mrp_releases x
      WHERE x.tenant_id=a.tenant_id AND x.purchase_order_line_mrp_allocation_id=a.id) r ON true
    WHERE a.tenant_id=NEW.tenant_id AND a.mrp_proposal_id=proposal.id;
  SELECT coalesce(sum(a.allocated_quantity),0) INTO line_reserved
    FROM purchase_order_line_mrp_allocations a
    WHERE a.tenant_id=NEW.tenant_id AND a.purchase_order_line_id=NEW.purchase_order_line_id;
  IF proposal_reserved+NEW.allocated_quantity>proposal.quantity OR
     line_reserved+NEW.allocated_quantity>order_quantity THEN
    RAISE EXCEPTION 'purchase order quantity exceeds remaining MRP proposal capacity';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_line_mrp_allocation_guard
  BEFORE INSERT ON purchase_order_line_mrp_allocations
  FOR EACH ROW EXECUTE FUNCTION validate_purchase_order_line_mrp_allocation();
CREATE TRIGGER purchase_order_line_mrp_allocation_immutable
  BEFORE UPDATE OR DELETE ON purchase_order_line_mrp_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();

CREATE FUNCTION validate_purchase_order_line_mrp_release() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allocation purchase_order_line_mrp_allocations%ROWTYPE; proposal_id uuid;
  current_reserved numeric(24,6); prior_reserved numeric(24,6); received numeric(24,6); releasable numeric(24,6);
BEGIN
  SELECT * INTO allocation FROM purchase_order_line_mrp_allocations
    WHERE id=NEW.purchase_order_line_mrp_allocation_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF allocation.id IS NULL OR allocation.purchase_order_line_id<>NEW.purchase_order_line_id THEN
    RAISE EXCEPTION 'purchase order capacity release must belong to its source allocation line';
  END IF;
  PERFORM 1 FROM mrp_proposals WHERE id=allocation.mrp_proposal_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF NEW.release_reason='SHORT_CLOSE' AND NOT EXISTS(
    SELECT 1 FROM purchase_order_line_short_closures c
    WHERE c.id=NEW.short_close_id AND c.tenant_id=NEW.tenant_id
      AND c.purchase_order_line_id=NEW.purchase_order_line_id) THEN
    RAISE EXCEPTION 'short-close capacity release must reference its closure event';
  END IF;
  SELECT allocation.allocated_quantity-coalesce(sum(r.released_quantity),0) INTO current_reserved
    FROM purchase_order_line_mrp_releases r
    WHERE r.tenant_id=NEW.tenant_id
      AND r.purchase_order_line_mrp_allocation_id=allocation.id;
  SELECT coalesce(sum(a.allocated_quantity-coalesce((SELECT sum(r.released_quantity)
    FROM purchase_order_line_mrp_releases r
    WHERE r.tenant_id=a.tenant_id AND r.purchase_order_line_mrp_allocation_id=a.id),0)),0)
    INTO prior_reserved
    FROM purchase_order_line_mrp_allocations a
    LEFT JOIN sales_order_lines sl ON sl.id=a.sales_order_line_id AND sl.tenant_id=a.tenant_id
    LEFT JOIN purchase_order_line_mrp_allocations current_line ON current_line.id=allocation.id AND current_line.tenant_id=a.tenant_id
    LEFT JOIN sales_order_lines current_source ON current_source.id=current_line.sales_order_line_id AND current_source.tenant_id=current_line.tenant_id
    WHERE a.tenant_id=NEW.tenant_id AND a.purchase_order_line_id=NEW.purchase_order_line_id
      AND (coalesce(sl.line_number,2147483647),coalesce(a.sales_order_line_id,'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid),a.id)
        < (coalesce(current_source.line_number,2147483647),coalesce(current_line.sales_order_line_id,'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid),current_line.id);
  SELECT coalesce(sum(quantity),0) INTO received FROM goods_receipt_lines
    WHERE tenant_id=NEW.tenant_id AND purchase_order_line_id=NEW.purchase_order_line_id;
  releasable:=greatest(0,current_reserved-greatest(0,received-prior_reserved));
  IF NEW.released_quantity>releasable THEN
    RAISE EXCEPTION 'purchase order capacity release exceeds the unreceived source allocation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_line_mrp_release_guard
  BEFORE INSERT ON purchase_order_line_mrp_releases
  FOR EACH ROW EXECUTE FUNCTION validate_purchase_order_line_mrp_release();
CREATE TRIGGER purchase_order_line_mrp_release_immutable
  BEFORE UPDATE OR DELETE ON purchase_order_line_mrp_releases
  FOR EACH ROW EXECUTE FUNCTION protect_procurement_evidence();

CREATE FUNCTION release_purchase_order_line_mrp_capacity(
  target_tenant uuid, target_line uuid, target_quantity numeric(24,6),
  close_id uuid, release_reason text
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE allocation record; received_remaining numeric(24,6); releasable numeric(24,6); release_now numeric(24,6);
BEGIN
  SELECT coalesce(sum(quantity),0) INTO received_remaining FROM goods_receipt_lines
    WHERE tenant_id=target_tenant AND purchase_order_line_id=target_line;
  FOR allocation IN
    SELECT a.id,a.allocated_quantity-coalesce(sum(r.released_quantity),0) active_quantity,
      coalesce(sl.line_number,2147483647) source_line_number,a.sales_order_line_id
    FROM purchase_order_line_mrp_allocations a
    LEFT JOIN purchase_order_line_mrp_releases r ON r.purchase_order_line_mrp_allocation_id=a.id AND r.tenant_id=a.tenant_id
    LEFT JOIN sales_order_lines sl ON sl.id=a.sales_order_line_id AND sl.tenant_id=a.tenant_id
    WHERE a.tenant_id=target_tenant AND a.purchase_order_line_id=target_line
    GROUP BY a.id,a.allocated_quantity,sl.line_number,a.sales_order_line_id
    ORDER BY coalesce(sl.line_number,2147483647),a.sales_order_line_id,a.id
  LOOP
    releasable:=greatest(0,allocation.active_quantity-least(allocation.active_quantity,received_remaining));
    received_remaining:=greatest(0,received_remaining-allocation.active_quantity);
    release_now:=least(releasable,target_quantity);
    IF release_now>0 THEN
      INSERT INTO purchase_order_line_mrp_releases(
        tenant_id,purchase_order_line_mrp_allocation_id,purchase_order_line_id,short_close_id,
        release_reason,released_quantity,canonical_hash
      ) VALUES(
        target_tenant,allocation.id,target_line,close_id,release_reason,release_now,
        encode(sha256(convert_to(concat_ws('|',target_line::text,allocation.id::text,
          coalesce(close_id::text,'CANCEL'),release_reason,release_now::text),'UTF8')),'hex')
      );
      target_quantity:=target_quantity-release_now;
    END IF;
  END LOOP;
  IF target_quantity>0 AND EXISTS(SELECT 1 FROM purchase_order_line_mrp_allocations
      WHERE tenant_id=target_tenant AND purchase_order_line_id=target_line) THEN
    RAISE EXCEPTION 'purchase order closure exceeds its unreceived MRP source allocation';
  END IF;
END $$;

CREATE FUNCTION release_short_closed_mrp_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM release_purchase_order_line_mrp_capacity(
    NEW.tenant_id,NEW.purchase_order_line_id,NEW.closed_quantity,NEW.id,'SHORT_CLOSE');
  RETURN NULL;
END $$;
CREATE TRIGGER purchase_order_short_close_mrp_release
  AFTER INSERT ON purchase_order_line_short_closures
  FOR EACH ROW EXECUTE FUNCTION release_short_closed_mrp_capacity();

CREATE FUNCTION release_cancelled_mrp_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_line record;
BEGIN
  IF OLD.status IN('DRAFT','ISSUED') AND NEW.status='CANCELLED' THEN
    FOR order_line IN
      SELECT l.id,l.quantity-coalesce(r.quantity,0)-coalesce(c.quantity,0) open_quantity
      FROM purchase_order_lines l
      LEFT JOIN LATERAL(SELECT sum(x.quantity) quantity FROM goods_receipt_lines x WHERE x.tenant_id=l.tenant_id AND x.purchase_order_line_id=l.id) r ON true
      LEFT JOIN LATERAL(SELECT sum(x.closed_quantity) quantity FROM purchase_order_line_short_closures x WHERE x.tenant_id=l.tenant_id AND x.purchase_order_line_id=l.id) c ON true
      WHERE l.tenant_id=NEW.tenant_id AND l.purchase_order_id=NEW.id
        AND EXISTS(SELECT 1 FROM purchase_order_line_mrp_allocations a WHERE a.tenant_id=l.tenant_id AND a.purchase_order_line_id=l.id)
    LOOP
      IF order_line.open_quantity>0 THEN
        PERFORM release_purchase_order_line_mrp_capacity(
          NEW.tenant_id,order_line.id,order_line.open_quantity,NULL,'CANCEL');
      END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER purchase_order_cancel_mrp_release
  AFTER UPDATE OF status ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION release_cancelled_mrp_capacity();

-- Keep the database contract aligned with the existing purchase-order command: only DRAFT
-- and ISSUED orders can be cancelled. Partial receipts are settled with receipts/short-close.
CREATE FUNCTION guard_partial_receipt_purchase_order_cancel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status='PARTIALLY_RECEIVED' AND NEW.status='CANCELLED' THEN
    RAISE EXCEPTION 'partially received purchase orders cannot be cancelled';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_partial_receipt_cancel_guard
  BEFORE UPDATE OF status ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION guard_partial_receipt_purchase_order_cancel();

CREATE FUNCTION validate_purchase_order_mrp_source_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_tenant uuid; target_line uuid; target_close uuid; expected numeric(24,6); reserved numeric(24,6);
  order_line purchase_order_lines%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='purchase_order_line_short_closures' THEN
    target_tenant:=NEW.tenant_id; target_line:=NEW.purchase_order_line_id; target_close:=NEW.id;
  ELSIF TG_TABLE_NAME='purchase_order_line_mrp_releases' THEN
    target_tenant:=NEW.tenant_id; target_line:=NEW.purchase_order_line_id; target_close:=NEW.short_close_id;
  ELSE
    target_tenant:=NEW.tenant_id; target_line:=NEW.id; target_close:=NULL;
  END IF;
  SELECT * INTO order_line FROM purchase_order_lines WHERE id=target_line AND tenant_id=target_tenant;
  IF order_line.id IS NULL OR NOT EXISTS(
    SELECT 1 FROM purchase_orders p WHERE p.id=order_line.purchase_order_id AND p.tenant_id=target_tenant AND p.mrp_proposal_id IS NOT NULL
  ) THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM purchase_order_line_mrp_allocations a WHERE a.tenant_id=target_tenant AND a.purchase_order_line_id=target_line) THEN
    RAISE EXCEPTION 'purchase order lines referencing an MRP proposal require source allocations';
  END IF;
  IF target_close IS NOT NULL THEN
    SELECT closed_quantity INTO expected FROM purchase_order_line_short_closures
      WHERE id=target_close AND tenant_id=target_tenant;
    SELECT coalesce(sum(released_quantity),0) INTO reserved FROM purchase_order_line_mrp_releases
      WHERE tenant_id=target_tenant AND short_close_id=target_close;
    IF expected<>reserved THEN RAISE EXCEPTION 'short close must release its exact MRP source capacity'; END IF;
  ELSIF EXISTS(SELECT 1 FROM purchase_order_line_mrp_releases r WHERE r.tenant_id=target_tenant AND r.purchase_order_line_id=target_line AND r.release_reason='CANCEL') THEN
    IF NOT EXISTS(SELECT 1 FROM purchase_orders p WHERE p.id=order_line.purchase_order_id AND p.tenant_id=target_tenant AND p.status='CANCELLED') THEN
      RAISE EXCEPTION 'purchase proposal capacity can only be released after purchase order cancellation';
    END IF;
    SELECT order_line.quantity-coalesce((SELECT sum(c.closed_quantity) FROM purchase_order_line_short_closures c WHERE c.tenant_id=target_tenant AND c.purchase_order_line_id=target_line),0) INTO expected;
    SELECT coalesce(sum(a.allocated_quantity),0)-coalesce((SELECT sum(r.released_quantity) FROM purchase_order_line_mrp_releases r WHERE r.tenant_id=target_tenant AND r.purchase_order_line_id=target_line),0) INTO reserved
      FROM purchase_order_line_mrp_allocations a WHERE a.tenant_id=target_tenant AND a.purchase_order_line_id=target_line;
    IF reserved<>0 THEN RAISE EXCEPTION 'cancelled purchase order must release all remaining MRP capacity'; END IF;
  ELSE
    SELECT order_line.quantity-coalesce((SELECT sum(c.closed_quantity) FROM purchase_order_line_short_closures c WHERE c.tenant_id=target_tenant AND c.purchase_order_line_id=target_line),0) INTO expected;
    SELECT coalesce(sum(a.allocated_quantity),0)-coalesce((SELECT sum(r.released_quantity) FROM purchase_order_line_mrp_releases r WHERE r.tenant_id=target_tenant AND r.purchase_order_line_id=target_line),0) INTO reserved
      FROM purchase_order_line_mrp_allocations a WHERE a.tenant_id=target_tenant AND a.purchase_order_line_id=target_line;
    IF expected<>reserved THEN RAISE EXCEPTION 'purchase order line MRP sources must cover its open quantity'; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER purchase_order_line_mrp_source_coverage
  AFTER INSERT ON purchase_order_lines DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_purchase_order_mrp_source_coverage();
CREATE CONSTRAINT TRIGGER purchase_order_short_close_mrp_source_coverage
  AFTER INSERT ON purchase_order_line_short_closures DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_purchase_order_mrp_source_coverage();
CREATE CONSTRAINT TRIGGER purchase_order_mrp_release_source_coverage
  AFTER INSERT ON purchase_order_line_mrp_releases DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_purchase_order_mrp_source_coverage();

CREATE VIEW purchase_order_mrp_source_allocations AS
SELECT a.id,a.tenant_id,a.purchase_order_line_id,a.mrp_proposal_id,a.mrp_proposal_line_allocation_id,
  a.sales_order_line_id,a.allocated_quantity,a.proposal_unit_code,a.canonical_hash,a.created_at,
  coalesce(sum(r.released_quantity),0)::numeric(24,6) released_quantity,
  (a.allocated_quantity-coalesce(sum(r.released_quantity),0))::numeric(24,6) active_quantity
FROM purchase_order_line_mrp_allocations a
LEFT JOIN purchase_order_line_mrp_releases r ON r.tenant_id=a.tenant_id AND r.purchase_order_line_mrp_allocation_id=a.id
GROUP BY a.tenant_id,a.purchase_order_line_id,a.mrp_proposal_id,a.mrp_proposal_line_allocation_id,
  a.id,a.sales_order_line_id,a.allocated_quantity,a.proposal_unit_code,a.canonical_hash,a.created_at;
