-- Commission accruals belong to an explicit accounting month. Posting events
-- remain in the immutable ledger and may occur in a later open month only
-- through an independently approved supplemental adjustment.
CREATE TYPE commission_period_state AS ENUM ('OPEN', 'CLOSED');
CREATE TYPE commission_supplement_state AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'POSTED');

CREATE TABLE commission_accounting_periods (
  tenant_id uuid NOT NULL REFERENCES organizations(id),
  period text NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  state commission_period_state NOT NULL DEFAULT 'OPEN',
  opened_at timestamptz NOT NULL DEFAULT now(),
  opened_by uuid NOT NULL,
  closed_at timestamptz,
  closed_by uuid,
  PRIMARY KEY (tenant_id, period),
  FOREIGN KEY (opened_by, tenant_id) REFERENCES employees(id, company_id),
  FOREIGN KEY (closed_by, tenant_id) REFERENCES employees(id, company_id),
  CHECK ((state = 'OPEN' AND closed_at IS NULL AND closed_by IS NULL) OR
         (state = 'CLOSED' AND closed_at IS NOT NULL AND closed_by IS NOT NULL))
);

CREATE FUNCTION validate_commission_period_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.state = 'OPEN' AND NEW.closed_at IS NULL AND NEW.closed_by IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'OPEN' AND NEW.state = 'CLOSED'
     AND NEW.tenant_id = OLD.tenant_id AND NEW.period = OLD.period
     AND NEW.opened_at = OLD.opened_at AND NEW.opened_by = OLD.opened_by
     AND NEW.closed_at IS NOT NULL AND NEW.closed_by IS NOT NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'commission accounting periods only allow OPEN creation and OPEN to CLOSED';
END $$;
CREATE TRIGGER commission_period_transition_guard BEFORE INSERT OR UPDATE ON commission_accounting_periods
  FOR EACH ROW EXECUTE FUNCTION validate_commission_period_transition();
CREATE FUNCTION protect_commission_period() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'commission accounting period history is immutable'; END $$;
CREATE TRIGGER commission_period_no_delete BEFORE DELETE ON commission_accounting_periods
  FOR EACH ROW EXECUTE FUNCTION protect_commission_period();

CREATE TABLE commission_supplement_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  sales_order_id uuid NOT NULL,
  beneficiary_employee_id uuid NOT NULL,
  policy_version_id uuid NOT NULL,
  attribution_period text NOT NULL,
  posting_period text NOT NULL,
  state commission_supplement_state NOT NULL DEFAULT 'PENDING',
  reason text NOT NULL,
  request_actor_id uuid NOT NULL,
  request_correlation_id uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  approval_correlation_id uuid,
  posted_case_id uuid,
  posted_at timestamptz,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (sales_order_id, tenant_id) REFERENCES sales_orders(id, tenant_id),
  FOREIGN KEY (beneficiary_employee_id, tenant_id) REFERENCES employees(id, company_id),
  FOREIGN KEY (policy_version_id, tenant_id) REFERENCES commission_policy_versions(id, tenant_id),
  FOREIGN KEY (request_actor_id, tenant_id) REFERENCES employees(id, company_id),
  FOREIGN KEY (approved_by, tenant_id) REFERENCES employees(id, company_id),
  FOREIGN KEY (posted_case_id, tenant_id) REFERENCES commission_cases(id, tenant_id),
  FOREIGN KEY (tenant_id, posting_period) REFERENCES commission_accounting_periods(tenant_id, period),
  CHECK (attribution_period < posting_period),
  CHECK ((state = 'PENDING' AND approved_by IS NULL AND approved_at IS NULL AND posted_case_id IS NULL AND posted_at IS NULL) OR
         (state IN ('APPROVED','REJECTED') AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND posted_case_id IS NULL AND posted_at IS NULL) OR
         (state = 'POSTED' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND posted_case_id IS NOT NULL AND posted_at IS NOT NULL))
);

CREATE UNIQUE INDEX commission_supplement_one_active_source
  ON commission_supplement_adjustments(tenant_id,sales_order_id,beneficiary_employee_id,policy_version_id)
  WHERE state IN ('PENDING','APPROVED','POSTED');

CREATE FUNCTION validate_commission_supplement_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.state = 'PENDING' AND NEW.approved_by IS NULL AND NEW.posted_case_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'PENDING' AND NEW.state IN ('APPROVED','REJECTED')
     AND NEW.id = OLD.id AND NEW.tenant_id = OLD.tenant_id AND NEW.sales_order_id = OLD.sales_order_id
     AND NEW.beneficiary_employee_id = OLD.beneficiary_employee_id AND NEW.policy_version_id = OLD.policy_version_id
     AND NEW.attribution_period = OLD.attribution_period AND NEW.posting_period = OLD.posting_period
     AND NEW.reason = OLD.reason AND NEW.request_actor_id = OLD.request_actor_id
     AND NEW.request_correlation_id = OLD.request_correlation_id AND NEW.idempotency_key = OLD.idempotency_key
     AND NEW.approved_by IS NOT NULL AND NEW.approved_at IS NOT NULL AND NEW.posted_case_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'APPROVED' AND NEW.state = 'POSTED'
     AND (to_jsonb(NEW) - ARRAY['state','posted_case_id','posted_at']) =
         (to_jsonb(OLD) - ARRAY['state','posted_case_id','posted_at'])
     AND NEW.posted_case_id IS NOT NULL AND NEW.posted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'commission supplement adjustment is immutable outside its approved transitions';
END $$;
CREATE TRIGGER commission_supplement_transition_guard BEFORE INSERT OR UPDATE ON commission_supplement_adjustments
  FOR EACH ROW EXECUTE FUNCTION validate_commission_supplement_transition();
CREATE TRIGGER commission_supplement_no_delete BEFORE DELETE ON commission_supplement_adjustments
  FOR EACH ROW EXECUTE FUNCTION protect_commission_period();

-- Materialize the new value while rewriting the table. Existing commission
-- rows stay protected by their UPDATE/DELETE trigger throughout the migration.
ALTER TABLE commission_cases
  ADD COLUMN posting_period text GENERATED ALWAYS AS (accounting_period) STORED NOT NULL,
  ADD COLUMN supplement_adjustment_id uuid;
ALTER TABLE commission_cases ALTER COLUMN posting_period DROP EXPRESSION;
ALTER TABLE commission_cases
  ADD CONSTRAINT commission_case_supplement_fk FOREIGN KEY (supplement_adjustment_id, tenant_id)
    REFERENCES commission_supplement_adjustments(id, tenant_id);

CREATE FUNCTION validate_commission_case_period() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attribution_state commission_period_state; posting_state commission_period_state;
        adjustment commission_supplement_adjustments%ROWTYPE;
BEGIN
  IF NEW.supplement_adjustment_id IS NULL THEN
    IF NEW.posting_period <> NEW.accounting_period THEN
      RAISE EXCEPTION 'ordinary commission accrual must post in its attribution period';
    END IF;
    SELECT state INTO attribution_state FROM commission_accounting_periods
      WHERE tenant_id=NEW.tenant_id AND period=NEW.accounting_period FOR UPDATE;
    IF attribution_state IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'commission attribution period is not open';
    END IF;
    RETURN NEW;
  END IF;
  SELECT state INTO attribution_state FROM commission_accounting_periods
    WHERE tenant_id=NEW.tenant_id AND period=NEW.accounting_period FOR UPDATE;
  SELECT state INTO posting_state FROM commission_accounting_periods
    WHERE tenant_id=NEW.tenant_id AND period=NEW.posting_period FOR UPDATE;
  SELECT * INTO adjustment FROM commission_supplement_adjustments
    WHERE id=NEW.supplement_adjustment_id AND tenant_id=NEW.tenant_id FOR UPDATE;
  IF attribution_state IS DISTINCT FROM 'CLOSED' OR posting_state IS DISTINCT FROM 'OPEN'
     OR adjustment.state IS DISTINCT FROM 'APPROVED' OR adjustment.approved_by=adjustment.request_actor_id
     OR adjustment.sales_order_id<>NEW.sales_order_id
     OR adjustment.beneficiary_employee_id<>NEW.beneficiary_employee_id
     OR adjustment.policy_version_id<>NEW.policy_version_id
     OR adjustment.attribution_period<>NEW.accounting_period
     OR adjustment.posting_period<>NEW.posting_period THEN
    RAISE EXCEPTION 'commission supplement requires an approved open-period posting';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commission_case_period_guard BEFORE INSERT ON commission_cases
  FOR EACH ROW EXECUTE FUNCTION validate_commission_case_period();

DROP VIEW effective_commission_cases;
CREATE VIEW effective_commission_cases AS
SELECT c.*,latest.state AS effective_state,latest.occurred_at AS state_changed_at,
       latest.reason AS state_reason,latest.external_reference,
       coalesce((SELECT sum(e.amount) FROM commission_ledger_entries e
                 WHERE e.tenant_id=c.tenant_id AND e.commission_case_id=c.id AND e.state='PAID'),0) AS paid_amount,
       coalesce((SELECT sum(e.amount) FROM commission_ledger_entries e
                 WHERE e.tenant_id=c.tenant_id AND e.commission_case_id=c.id AND e.state='CLAWED_BACK'),0) AS clawed_back_amount
FROM commission_cases c
JOIN LATERAL(
  SELECT e.state,e.occurred_at,e.reason,e.external_reference
  FROM commission_ledger_entries e
  WHERE e.tenant_id=c.tenant_id AND e.commission_case_id=c.id
  ORDER BY e.sequence DESC LIMIT 1
) latest ON true;

INSERT INTO permissions(capability,description)
VALUES ('commission:period-manage','Open and close commission periods and approve supplemental accruals')
ON CONFLICT(capability) DO NOTHING;
INSERT INTO atomic_role_template_permissions(role_code,permission_id)
SELECT 'KT_COMMISSION_PAYROLL_APPROVER',id
FROM permissions
WHERE capability='commission:period-manage'
ON CONFLICT(role_code,permission_id) DO NOTHING;
INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes)
SELECT r.id,p.id,NULL,ARRAY['COMPANY']::data_scope[]
FROM roles r CROSS JOIN permissions p
WHERE r.code IN ('SUPER_ADMIN','KT_COMMISSION_PAYROLL_APPROVER') AND p.capability='commission:period-manage'
ON CONFLICT(role_id,permission_id) DO NOTHING;
