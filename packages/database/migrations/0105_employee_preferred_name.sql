-- Existing employees have no preferred name until they set one themselves.
ALTER TABLE employees
  ADD COLUMN preferred_name text,
  ADD CONSTRAINT employees_preferred_name_length
    CHECK (preferred_name IS NULL OR char_length(preferred_name) BETWEEN 1 AND 40);
