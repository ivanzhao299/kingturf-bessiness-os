-- Bind new generic workflow instances to the exact employee source version and
-- make start idempotency an actor-scoped intent without rewriting legacy rows.
ALTER TABLE workflow_instances
  ADD COLUMN source_version integer CHECK (source_version IS NULL OR source_version > 0),
  ADD COLUMN source_rebound_by uuid,
  ADD COLUMN source_rebound_at timestamptz,
  ADD CONSTRAINT workflow_instances_source_rebind_pair_check
    CHECK ((source_rebound_by IS NULL) = (source_rebound_at IS NULL)),
  ADD CONSTRAINT workflow_instances_source_rebound_tenant_fk
    FOREIGN KEY (source_rebound_by,tenant_id) REFERENCES employees(id,company_id);

CREATE FUNCTION enforce_workflow_employee_source_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_version IS NOT NULL AND (
    NEW.subject_type<>'employee' OR NOT EXISTS(
      SELECT 1 FROM employees e WHERE e.id=NEW.subject_id AND e.company_id=NEW.tenant_id
    )
  ) THEN
    RAISE EXCEPTION 'workflow source tenant boundary violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workflow_instance_employee_source_tenant
  BEFORE INSERT OR UPDATE OF source_version,subject_type,subject_id,tenant_id
  ON workflow_instances FOR EACH ROW EXECUTE FUNCTION enforce_workflow_employee_source_tenant();

CREATE TABLE workflow_start_receipts (
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN('workflow.instance.start','workflow.instance.source.rebind')),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request_fingerprint char(64) NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  definition_version_id uuid NOT NULL,
  subject_type text NOT NULL CHECK (subject_type='employee'),
  subject_id uuid NOT NULL,
  subject_version integer NOT NULL CHECK (subject_version > 0),
  instance_id uuid NOT NULL,
  result_task_id uuid,
  result_task_version integer,
  result_instance_version integer,
  result_source_version integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,actor_id,action,idempotency_key),
  FOREIGN KEY (actor_id,tenant_id) REFERENCES employees(id,company_id),
  FOREIGN KEY (definition_version_id,tenant_id) REFERENCES workflow_definition_versions(id,tenant_id),
  FOREIGN KEY (subject_id,tenant_id) REFERENCES employees(id,company_id),
  FOREIGN KEY (instance_id,tenant_id) REFERENCES workflow_instances(id,tenant_id),
  FOREIGN KEY (result_task_id,tenant_id) REFERENCES workflow_tasks(id,tenant_id),
  CHECK (
    (action='workflow.instance.start' AND result_task_id IS NULL AND result_task_version IS NULL
      AND result_instance_version IS NULL AND result_source_version IS NULL)
    OR
    (action='workflow.instance.source.rebind' AND result_task_id IS NOT NULL
      AND result_task_version>0 AND result_instance_version>0 AND result_source_version>0)
  )
);
