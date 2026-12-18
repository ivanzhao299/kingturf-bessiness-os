CREATE TABLE crm_follow_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid,
  customer_id uuid,
  owner_id uuid,
  summary text NOT NULL CHECK (length(trim(summary)) BETWEEN 1 AND 500),
  due_on date NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  completed_at timestamptz,
  activity_id uuid REFERENCES customer_activities(id),
  CHECK ((lead_id IS NULL) <> (customer_id IS NULL)),
  CHECK ((completed_at IS NULL) = (activity_id IS NULL)),
  FOREIGN KEY (lead_id,tenant_id) REFERENCES leads(id,tenant_id),
  FOREIGN KEY (customer_id,tenant_id) REFERENCES customers(id,tenant_id),
  FOREIGN KEY (owner_id,tenant_id) REFERENCES employees(id,company_id)
);

CREATE UNIQUE INDEX crm_follow_ups_open_lead_idx
  ON crm_follow_ups(tenant_id,lead_id) WHERE completed_at IS NULL AND lead_id IS NOT NULL;
CREATE UNIQUE INDEX crm_follow_ups_open_customer_idx
  ON crm_follow_ups(tenant_id,customer_id) WHERE completed_at IS NULL AND customer_id IS NOT NULL;
CREATE INDEX crm_follow_ups_open_due_idx
  ON crm_follow_ups(tenant_id,due_on,id) WHERE completed_at IS NULL AND owner_id IS NOT NULL;

CREATE FUNCTION guard_crm_follow_up_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.activity_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM customer_activities a
    WHERE a.id=NEW.activity_id AND a.tenant_id=NEW.tenant_id
      AND a.lead_id IS NOT DISTINCT FROM NEW.lead_id
      AND a.customer_id IS NOT DISTINCT FROM NEW.customer_id
  ) THEN
    RAISE EXCEPTION 'CRM follow-up completion activity must reference the same subject'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER crm_follow_up_activity_subject
  BEFORE INSERT OR UPDATE OF tenant_id,lead_id,customer_id,activity_id ON crm_follow_ups
  FOR EACH ROW EXECUTE FUNCTION guard_crm_follow_up_activity();
