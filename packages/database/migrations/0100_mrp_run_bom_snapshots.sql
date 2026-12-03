-- Retain the BOM catalog used by each MRP run so later backdated publications
-- cannot rewrite the explanation shown for a historical calculation.
CREATE TABLE mrp_run_bom_snapshots(
  tenant_id uuid NOT NULL,
  mrp_run_id uuid NOT NULL,
  bom_versions jsonb NOT NULL CHECK(jsonb_typeof(bom_versions)='array'),
  snapshot_hash char(64) NOT NULL CHECK(snapshot_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,mrp_run_id),
  FOREIGN KEY(mrp_run_id,tenant_id) REFERENCES mrp_runs(id,tenant_id)
);

CREATE FUNCTION guard_mrp_run_bom_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_state mrp_run_status;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT status INTO run_state FROM mrp_runs WHERE id=NEW.mrp_run_id AND tenant_id=NEW.tenant_id;
    IF run_state IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'MRP BOM snapshot requires draft run';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'MRP BOM snapshot is immutable';
END $$;

CREATE TRIGGER mrp_run_bom_snapshot_guard
  BEFORE INSERT OR UPDATE OR DELETE ON mrp_run_bom_snapshots
  FOR EACH ROW EXECUTE FUNCTION guard_mrp_run_bom_snapshot();
