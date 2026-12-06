BEGIN;
DO $$ BEGIN
  IF current_database() <> 'kingturf_test_gov_mvp' AND current_database() !~ '^kingturf_test_gov_mvp_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_gov_mvp_t[1-7]_[a-f0-9]{12}_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_m0_[a-f0-9]{8}$' THEN RAISE EXCEPTION 'dedicated governance fixture required'; END IF;
END $$;

WITH actors AS (
  SELECT
    (SELECT e.company_id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS tenant_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS requester_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='credit.approver' ORDER BY e.id LIMIT 1) AS reviewer_id
)
INSERT INTO role_permission_grants(role_id,permission_id,data_scopes)
SELECT assignment.role_id,permission.id,ARRAY['COMPANY']::data_scope[]
FROM actors
JOIN identities reviewer ON reviewer.login_name='credit.approver'
JOIN employee_role_assignments assignment ON assignment.employee_id=reviewer.employee_id
JOIN permissions permission ON permission.capability='workflow:decide'
ON CONFLICT(role_id,permission_id) DO UPDATE SET data_scopes=EXCLUDED.data_scopes;

WITH actors AS (
  SELECT
    (SELECT e.company_id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS tenant_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS requester_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='credit.approver' ORDER BY e.id LIMIT 1) AS reviewer_id
), definition AS (
  INSERT INTO business_object_definitions(tenant_id,code,name,created_by)
  SELECT tenant_id,'EMPLOYEE','员工对象',requester_id FROM actors
  ON CONFLICT(tenant_id,code) DO UPDATE SET deleted_at=NULL
  RETURNING id,tenant_id,created_by
)
INSERT INTO business_object_versions(tenant_id,definition_id,version,status,schema,created_by,published_at)
SELECT tenant_id,id,1,'PUBLISHED','{"fields":[]}'::jsonb,created_by,now()
FROM definition
WHERE NOT EXISTS (
  SELECT 1 FROM business_object_versions existing
  WHERE existing.tenant_id=definition.tenant_id AND existing.definition_id=definition.id
    AND existing.status='PUBLISHED'
);

WITH actors AS (
  SELECT
    (SELECT e.company_id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS tenant_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS requester_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='credit.approver' ORDER BY e.id LIMIT 1) AS reviewer_id
), definition AS (
  INSERT INTO workflow_definitions(tenant_id,code,created_by)
  SELECT tenant_id,'D1-EMPLOYEE-REVIEW',requester_id FROM actors
  ON CONFLICT(tenant_id,code) DO UPDATE SET deleted_at=NULL
  RETURNING id,tenant_id,created_by
)
INSERT INTO workflow_definition_versions(tenant_id,definition_id,version,status,spec,created_by,published_at)
SELECT tenant_id,id,1,'PUBLISHED',jsonb_build_object(
  'states',jsonb_build_array('PENDING','APPROVED'),
  'initialState','PENDING',
  'terminalStates',jsonb_build_array('APPROVED'),
  'transitions',jsonb_build_array(jsonb_build_object('from','PENDING','to','APPROVED','decision','approve')),
  'steps',jsonb_build_array(jsonb_build_object(
    'key','D1-REVIEW','order',1,'eligibleRoles','[]'::jsonb,
    'eligibleActors',jsonb_build_array((SELECT reviewer_id::text FROM actors)),
    'quorum',1,'separateFromRequester',true
  ))
),created_by,now()
FROM definition
WHERE NOT EXISTS (
  SELECT 1 FROM workflow_definition_versions existing
  WHERE existing.tenant_id=definition.tenant_id AND existing.definition_id=definition.id
    AND existing.version=1
);

WITH actors AS (
  SELECT
    (SELECT e.company_id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS tenant_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='admin' ORDER BY e.id LIMIT 1) AS requester_id,
    (SELECT e.id FROM employees e JOIN identities i ON i.employee_id=e.id
      WHERE i.login_name='credit.approver' ORDER BY e.id LIMIT 1) AS reviewer_id
), workflow AS (
  SELECT definition.id AS definition_id,version.id AS version_id,definition.tenant_id
  FROM workflow_definitions definition
  JOIN workflow_definition_versions version
    ON version.definition_id=definition.id AND version.tenant_id=definition.tenant_id
  JOIN actors ON actors.tenant_id=definition.tenant_id
  WHERE definition.code='D1-EMPLOYEE-REVIEW' AND version.version=1
), legacy AS (
  INSERT INTO workflow_instances(tenant_id,definition_version_id,state,requester_id,subject_type,subject_id,idempotency_key,correlation_id)
  SELECT workflow.tenant_id,workflow.version_id,'PENDING',actors.requester_id,'employee',employee.id,
    'd1-legacy-'||employee.employee_number,gen_random_uuid()
  FROM actors JOIN workflow ON workflow.tenant_id=actors.tenant_id
  JOIN employees employee ON employee.company_id=actors.tenant_id
  WHERE employee.employee_number IN ('GOV-101','GOV-102') AND employee.active AND employee.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM workflow_instances existing
      WHERE existing.tenant_id=workflow.tenant_id
        AND existing.definition_version_id=workflow.version_id
        AND existing.idempotency_key='d1-legacy-'||employee.employee_number
    )
  RETURNING id,tenant_id,subject_id
)
INSERT INTO workflow_tasks(tenant_id,instance_id,step_key,status,assigned_actor_id)
SELECT legacy.tenant_id,legacy.id,'D1-LEGACY','OPEN',actors.reviewer_id
FROM legacy CROSS JOIN actors
WHERE NOT EXISTS (
  SELECT 1 FROM workflow_tasks existing
  WHERE existing.tenant_id=legacy.tenant_id AND existing.instance_id=legacy.id
);

COMMIT;
