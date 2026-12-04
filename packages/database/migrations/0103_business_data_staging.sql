-- Historical/source staging only: never posts inventory, orders, bank payments or AR.
CREATE TABLE business_data_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES organizations(id),
  owner_id uuid NOT NULL,
  owner_organization_id uuid NOT NULL REFERENCES organizations(id),
  kind text NOT NULL CHECK(kind IN ('supplier','offering','customer','sale','sales-amount','dispatch','receipt','opening')),
  currency char(3) NOT NULL DEFAULT 'CNY' CHECK(currency='CNY'),
  file_hash char(64) NOT NULL CHECK(file_hash ~ '^[a-f0-9]{64}$'),
  source_sheet text NOT NULL,
  source_row_key text NOT NULL,
  initial_hash char(64) NOT NULL,
  payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id),
  UNIQUE(tenant_id,file_hash,source_sheet,source_row_key,kind),
  FOREIGN KEY(owner_id,tenant_id) REFERENCES employees(id,company_id),
  CHECK(kind NOT IN ('receipt','opening') OR payload->>'status'='PENDING'),
  CHECK(kind<>'sales-amount' OR (payload->>'amount' ~ '^(0|[1-9][0-9]{0,15})(\.[0-9]{1,6})?$'))
);
CREATE INDEX business_data_records_page ON business_data_records(tenant_id,kind,id);
CREATE TABLE business_data_revisions (
  record_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  version integer NOT NULL,
  payload jsonb NOT NULL,
  actor_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(record_id,version),
  FOREIGN KEY(record_id,tenant_id) REFERENCES business_data_records(id,tenant_id),
  FOREIGN KEY(actor_id,tenant_id) REFERENCES employees(id,company_id)
);
INSERT INTO permissions(capability,description) VALUES
  ('business-data:read','查看授权范围内的基础资料与历史台账'),
  ('business-data:maintain','维护基础资料与历史台账草稿，不产生正式过账'),
  ('business-data:finance-draft','登记待核对回款及期初余额，不确认到账或核销')
ON CONFLICT(capability) DO NOTHING;
INSERT INTO atomic_role_templates(code,name) VALUES
  ('KT_BUSINESS_DATA_STEWARD','基础业务资料维护员'),
  ('KT_BUSINESS_DATA_FINANCE','历史财务资料核对员'),
  ('KT_BUSINESS_DATA_VIEWER','基础业务资料查看员');
INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT v.role_code,p.id FROM (VALUES
  ('KT_BUSINESS_DATA_STEWARD','business-data:read'),
  ('KT_BUSINESS_DATA_STEWARD','business-data:maintain'),
  ('KT_BUSINESS_DATA_FINANCE','business-data:read'),
  ('KT_BUSINESS_DATA_FINANCE','business-data:finance-draft'),
  ('KT_BUSINESS_DATA_VIEWER','business-data:read')
) AS v(role_code,capability) JOIN permissions p ON p.capability=v.capability;
-- Template registration grants no existing employee or SYSTEM_ADMIN business access.

INSERT INTO roles(organization_id,code,name)
SELECT o.id,t.code,t.name FROM organizations o CROSS JOIN atomic_role_templates t
WHERE o.organization_type='COMPANY' AND o.deleted_at IS NULL
  AND t.code IN ('KT_BUSINESS_DATA_STEWARD','KT_BUSINESS_DATA_FINANCE','KT_BUSINESS_DATA_VIEWER')
ON CONFLICT(organization_id,code) DO NOTHING;
INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,tp.permission_id,NULL,ARRAY['COMPANY']::data_scope[]
FROM roles r JOIN atomic_role_template_permissions tp ON tp.role_code=r.code
WHERE r.code IN ('KT_BUSINESS_DATA_STEWARD','KT_BUSINESS_DATA_FINANCE','KT_BUSINESS_DATA_VIEWER') AND r.deleted_at IS NULL
ON CONFLICT(role_id,permission_id) DO NOTHING;
