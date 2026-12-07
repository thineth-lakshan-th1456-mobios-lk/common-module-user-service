CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_users_status'
      AND conrelid = 'users'::regclass
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT chk_users_status
      CHECK (status IN ('ACTIVE', 'PENDING', 'SUSPENDED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_created_at_id
  ON users (created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_users_status_created_at_id
  ON users (status, created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_users_name_trgm
  ON users USING GIN (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_users_name_lower_pattern
  ON users (LOWER(name) text_pattern_ops);

CREATE INDEX IF NOT EXISTS idx_users_id_not_deleted
  ON users (id)
  WHERE deleted_at IS NULL;
