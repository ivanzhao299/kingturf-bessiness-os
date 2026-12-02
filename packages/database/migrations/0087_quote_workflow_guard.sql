-- Final technical solutions are quote-admissible only when pinned to approved technical demand.
CREATE OR REPLACE FUNCTION validate_technical_solution_ctr_pin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE solution_opportunity uuid; ctr_opportunity uuid; ctr_status text;
BEGIN
 SELECT opportunity_id INTO solution_opportunity FROM technical_solutions
  WHERE id=NEW.technical_solution_id AND tenant_id=NEW.tenant_id AND deleted_at IS NULL;
 SELECT c.opportunity_id,v.status INTO ctr_opportunity,ctr_status
  FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id
  WHERE v.id=NEW.ctr_version_id AND v.tenant_id=NEW.tenant_id AND v.status IN('SUBMITTED','APPROVED');
 IF solution_opportunity IS NULL OR ctr_opportunity IS DISTINCT FROM solution_opportunity
 THEN RAISE EXCEPTION 'technical solution CTR must belong to the same opportunity'; END IF;
 IF NEW.status='FINAL' AND ctr_status IS DISTINCT FROM 'APPROVED'
 THEN RAISE EXCEPTION 'final technical solution requires approved technical demand'; END IF;
 RETURN NEW;
END $$;
