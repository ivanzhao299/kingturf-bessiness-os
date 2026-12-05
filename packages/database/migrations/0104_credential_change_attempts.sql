-- M1: short-lived, cross-instance reservations for self-service password changes.
-- Keys are domain-separated HMAC digests; no login, address, session or password
-- material is stored in this table.
CREATE TABLE credential_change_attempts (
  id uuid PRIMARY KEY,
  session_key char(64) NOT NULL,
  account_source_key char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX credential_change_attempts_session_created_idx
  ON credential_change_attempts(session_key, created_at);

CREATE INDEX credential_change_attempts_account_source_created_idx
  ON credential_change_attempts(account_source_key, created_at);

CREATE INDEX credential_change_attempts_created_idx
  ON credential_change_attempts(created_at);
