BEGIN;
DO $$ BEGIN
  IF current_database() <> 'kingturf_test_gov_mvp' AND current_database() !~ '^kingturf_test_gov_mvp_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_gov_mvp_t[1-7]_[a-f0-9]{12}_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_m0_[a-f0-9]{8}$' THEN RAISE EXCEPTION 'dedicated governance fixture required'; END IF;
END $$;
WITH company AS (SELECT e.company_id id FROM employees e JOIN identities i ON i.employee_id=e.id WHERE i.login_name='admin')
INSERT INTO organizations(owner_organization_id,parent_id,code,name,organization_type)
 SELECT company.id,company.id,'GOV-DEPT-'||n,'验收部门'||n,'DEPARTMENT'
 FROM company,generate_series(1,51) n;
WITH orgs AS (SELECT id,owner_organization_id AS company_id, substring(code from 10)::int n FROM organizations WHERE code LIKE 'GOV-DEPT-%')
INSERT INTO employees(company_id,organization_id,employee_number,display_name,normalized_email,active)
 SELECT orgs.company_id,orgs.id,'GOV-'||lpad(i::text,3,'0'),CASE WHEN i<3 THEN '同名员工' ELSE '合成员工'||i END,'g'||i||'@example.invalid',i<>205
 FROM generate_series(1,205) i JOIN orgs ON orgs.n=1+((i-1)%51);
INSERT INTO identities(employee_id,login_name)
 SELECT id,lower(employee_number) FROM employees WHERE employee_number LIKE 'GOV-%' AND substring(employee_number from 5)::int<=105;
INSERT INTO employee_role_assignments(employee_id,role_id)
 SELECT e.id,r.id FROM employees e JOIN LATERAL (SELECT id FROM roles WHERE organization_id=e.company_id AND deleted_at IS NULL ORDER BY code LIMIT 1) r ON true WHERE e.employee_number='GOV-106';
WITH company AS (
 SELECT id FROM organizations WHERE code='GOV-OTHER-COMPANY' AND organization_type='COMPANY'
), department AS (
 INSERT INTO organizations(owner_organization_id,parent_id,code,name,organization_type)
 SELECT id,id,'OTHER-DEPT','异租户部门','DEPARTMENT' FROM company RETURNING owner_organization_id,id
), employee AS (
 INSERT INTO employees(company_id,organization_id,employee_number,display_name,normalized_email)
 SELECT owner_organization_id,id,'OTHER-TENANT-051','异租户验收员工','other-051@example.invalid' FROM department RETURNING id
)
INSERT INTO identities(employee_id,login_name) SELECT id,'other-tenant-051' FROM employee;
COMMIT;
DO $$
BEGIN
  IF current_database() <> 'kingturf_test_gov_mvp' AND current_database() !~ '^kingturf_test_gov_mvp_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_gov_mvp_t[1-7]_[a-f0-9]{12}_(desktop|mobile)$' AND current_database() !~ '^kingturf_test_m0_[a-f0-9]{8}$' THEN RAISE EXCEPTION 'dedicated governance fixture required'; END IF;
  DELETE FROM role_permission_grants g USING employee_role_assignments a,identities i,permissions p
    WHERE i.login_name='credit.approver' AND a.employee_id=i.employee_id AND g.role_id=a.role_id
      AND p.id=g.permission_id AND p.capability<>'employee:read';
END $$;
