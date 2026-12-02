-- D1: the first conversion of a claimed lead creates exactly one primary opportunity.
INSERT INTO permissions(capability,description)
VALUES
  ('lead:convert','Convert an owned lead into a customer-linked opportunity'),
  ('lead-website-inquiry:read','Read source inquiry details for owned website leads')
ON CONFLICT(capability) DO NOTHING;

INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT 'KT_LEAD_OPERATOR',id FROM permissions WHERE capability='lead:convert'
ON CONFLICT(role_code,permission_id) DO NOTHING;

INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT 'KT_LEAD_OPERATOR',id FROM permissions WHERE capability='lead-website-inquiry:read'
ON CONFLICT(role_code,permission_id) DO NOTHING;

INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,p.id,NULL,ARRAY['COMPANY']::data_scope[]
FROM roles r CROSS JOIN permissions p
WHERE r.code='KT_LEAD_OPERATOR' AND p.capability='lead:convert' AND r.deleted_at IS NULL
ON CONFLICT(role_id,permission_id) DO NOTHING;

INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,p.id,NULL,ARRAY['COMPANY']::data_scope[]
FROM roles r CROSS JOIN permissions p
WHERE r.code='KT_LEAD_OPERATOR' AND p.capability='lead-website-inquiry:read' AND r.deleted_at IS NULL
ON CONFLICT(role_id,permission_id) DO NOTHING;

CREATE TABLE lead_conversions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES organizations(id),
  lead_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  opportunity_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  source_version integer NOT NULL CHECK(source_version > 0),
  idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 128),
  request_fingerprint text NOT NULL CHECK(length(request_fingerprint) BETWEEN 1 AND 512),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  receipt_id uuid NOT NULL REFERENCES audit_events(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,lead_id),
  UNIQUE(tenant_id,opportunity_id),
  UNIQUE(tenant_id,idempotency_key),
  FOREIGN KEY(lead_id,tenant_id) REFERENCES leads(id,tenant_id),
  FOREIGN KEY(customer_id,tenant_id) REFERENCES customers(id,tenant_id),
  FOREIGN KEY(opportunity_id,tenant_id) REFERENCES opportunities(id,tenant_id),
  FOREIGN KEY(actor_id,tenant_id) REFERENCES employees(id,company_id)
);

CREATE FUNCTION validate_lead_conversion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(
    SELECT 1
    FROM leads l
    JOIN opportunities o ON o.id=NEW.opportunity_id AND o.tenant_id=NEW.tenant_id
    WHERE l.id=NEW.lead_id AND l.tenant_id=NEW.tenant_id
      AND l.status='CONVERTED' AND l.customer_id=NEW.customer_id
      AND o.lead_id=l.id AND o.customer_id=NEW.customer_id
  ) THEN
    RAISE EXCEPTION 'lead conversion requires matching converted lead and opportunity';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER lead_conversions_validate
  BEFORE INSERT ON lead_conversions FOR EACH ROW EXECUTE FUNCTION validate_lead_conversion();
CREATE TRIGGER lead_conversions_immutable
  BEFORE UPDATE OR DELETE ON lead_conversions FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_mutation();

CREATE INDEX lead_conversions_tenant_created_idx
  ON lead_conversions(tenant_id,created_at DESC,id);
