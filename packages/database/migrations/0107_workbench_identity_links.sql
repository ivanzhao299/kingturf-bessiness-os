-- Workbench sign-in: one explicit link between an ERP login identity and an
-- external issuer/subject pair. No name, phone or token material is stored.
CREATE TABLE workbench_identity_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_id uuid NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 255),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid REFERENCES employees(id),
  CONSTRAINT workbench_identity_links_subject_key UNIQUE (issuer, subject),
  CONSTRAINT workbench_identity_links_identity_key UNIQUE (identity_id, issuer)
);
