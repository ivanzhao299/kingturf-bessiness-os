ALTER TABLE customer_activities
  ALTER COLUMN customer_id DROP NOT NULL,
  ADD CONSTRAINT customer_activities_have_subject CHECK (customer_id IS NOT NULL OR lead_id IS NOT NULL);

CREATE INDEX customer_activities_lead_timeline_idx
  ON customer_activities(tenant_id,lead_id,occurred_at DESC,id)
  WHERE lead_id IS NOT NULL;

WITH grants(role_code, capability) AS (VALUES
  ('KT_LEAD_OPERATOR','customer-activity:read'),
  ('KT_LEAD_OPERATOR','customer-activity:create'),
  ('KT_CUSTOMER_STEWARD','lead:read')
)
INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT g.role_code,p.id FROM grants g JOIN permissions p ON p.capability=g.capability
ON CONFLICT(role_code,permission_id) DO NOTHING;

WITH grants(role_code, capability, source_capability) AS (VALUES
  ('KT_LEAD_OPERATOR','customer-activity:read','lead:read'),
  ('KT_LEAD_OPERATOR','customer-activity:create','lead:read'),
  ('KT_CUSTOMER_STEWARD','lead:read','customer:read')
)
INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,p.id,NULL,source_grant.data_scopes
FROM grants g JOIN roles r ON r.code=g.role_code AND r.deleted_at IS NULL
JOIN permissions p ON p.capability=g.capability
JOIN permissions source ON source.capability=g.source_capability
JOIN role_permission_grants source_grant ON source_grant.role_id=r.id AND source_grant.permission_id=source.id
ON CONFLICT(role_id,permission_id) DO NOTHING;
