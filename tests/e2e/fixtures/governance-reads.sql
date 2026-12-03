BEGIN;
DO $$ BEGIN
  IF current_database() <> 'kingturf_test_gov_mvp' AND current_database() !~ '^kingturf_test_gov_mvp_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_gov_mvp_t[1-7]_[a-f0-9]{12}_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_m0_[a-f0-9]{8}$' THEN RAISE EXCEPTION 'dedicated governance fixture required'; END IF;
END $$;
WITH actor AS (SELECT e.* FROM employees e JOIN identities i ON i.employee_id=e.id WHERE i.login_name='admin')
INSERT INTO audit_events(id,action,outcome,actor_id,organization_id,correlation_id,occurred_at,metadata)
 SELECT gen_random_uuid(),'gov.export.'||lpad(n::text,3,'0'),'SUCCESS',actor.id,actor.company_id,gen_random_uuid(),
 timestamptz '2026-11-01 09:00:00Z'+(n%17)*interval '1 microsecond','{"source":"治理验收"}' FROM actor,generate_series(1,113)n;
WITH actor AS (SELECT e.* FROM employees e JOIN identities i ON i.employee_id=e.id WHERE i.login_name='admin'),
defs AS (INSERT INTO rule_definitions(tenant_id,code,version,created_by)
 SELECT actor.company_id,'GOV-RULE-'||lpad(n::text,3,'0'),2,actor.id FROM actor,generate_series(1,51)n RETURNING *)
INSERT INTO rule_definition_versions(tenant_id,definition_id,version,status,ast,required_inputs,created_by,published_at)
 SELECT d.tenant_id,d.id,n,CASE WHEN n=1 THEN 'PUBLISHED' ELSE 'DRAFT' END::definition_status,
 '{"op":"eq","left":{"op":"input","path":"flag"},"right":{"op":"literal","value":true}}',ARRAY['flag'],d.created_by,CASE WHEN n=1 THEN now() END FROM defs d,generate_series(1,2)n;
WITH actor AS (SELECT e.* FROM employees e JOIN identities i ON i.employee_id=e.id WHERE i.login_name='admin'),
def AS (INSERT INTO number_definitions(tenant_id,code,created_by) SELECT company_id,'GOV-ISSUE',id FROM actor RETURNING *)
INSERT INTO number_definition_versions(tenant_id,definition_id,version,status,prefix,suffix,padding,starting_value,increment_by,reset,created_by,published_at)
 SELECT tenant_id,id,1,'PUBLISHED','GOV-','','4',1,1,'NEVER',created_by,now() FROM def;
WITH actor AS (SELECT e.* FROM employees e JOIN identities i ON i.employee_id=e.id WHERE i.login_name='admin'),
def AS (INSERT INTO workflow_definitions(tenant_id,code,created_by) SELECT company_id,'GOV-APPROVAL',id FROM actor RETURNING *),
ver AS (INSERT INTO workflow_definition_versions(tenant_id,definition_id,version,status,spec,created_by,published_at)
 SELECT tenant_id,id,1,'PUBLISHED','{"states":["PENDING","APPROVED"],"initialState":"PENDING","terminalStates":["APPROVED"],"transitions":[{"from":"PENDING","to":"APPROVED","decision":"approve"}],"steps":[]}',created_by,now() FROM def RETURNING *),
instances AS (INSERT INTO workflow_instances(tenant_id,definition_version_id,state,requester_id,subject_type,subject_id,idempotency_key,correlation_id)
 SELECT tenant_id,id,'PENDING',created_by,'验收审批'||n,gen_random_uuid(),'gov-'||n,gen_random_uuid() FROM ver,generate_series(1,2)n RETURNING *)
INSERT INTO workflow_tasks(tenant_id,instance_id,step_key,status,assigned_actor_id)
 SELECT tenant_id,id,'治理复核','OPEN',(SELECT employee_id FROM identities WHERE login_name='gov.tasks') FROM instances;
COMMIT;
