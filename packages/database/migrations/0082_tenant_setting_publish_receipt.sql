-- A publish request identifies one immutable version, including after subsequent drafts.
CREATE UNIQUE INDEX tenant_setting_publish_receipt_idx
  ON tenant_setting_versions(tenant_id, key, publish_idempotency_key)
  WHERE publish_idempotency_key IS NOT NULL;
