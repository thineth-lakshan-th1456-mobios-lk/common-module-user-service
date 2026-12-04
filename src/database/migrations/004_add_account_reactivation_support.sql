-- REQ-16: Add account reactivation lifecycle status, audit fields, and REACTIVATE Saga type.

-- 1. Extend users table for reactivation timestamp and PENDING_REACTIVATION state.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS reactivated_at TIMESTAMPTZ NULL;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS chk_users_status;

ALTER TABLE users
  ADD CONSTRAINT chk_users_status
  CHECK (status IN (
    'ACTIVE',
    'PENDING',
    'SUSPENDED',
    'DEACTIVATED',
    'PENDING_DELETION',
    'PENDING_REACTIVATION',
    'DELETED'
  ));

DROP INDEX IF EXISTS idx_users_status_lifecycle;
CREATE INDEX IF NOT EXISTS idx_users_status_lifecycle
  ON users (status, updated_at)
  WHERE status IN ('DEACTIVATED', 'PENDING_DELETION', 'PENDING_REACTIVATION', 'DELETED');

-- 2. Extend account_sagas to persist REACTIVATE Sagas and reason_code audit metadata.
ALTER TABLE account_sagas
  ADD COLUMN IF NOT EXISTS reason_code TEXT NULL;

ALTER TABLE account_sagas
  DROP CONSTRAINT IF EXISTS chk_account_sagas_type;

ALTER TABLE account_sagas
  ADD CONSTRAINT chk_account_sagas_type
  CHECK (saga_type IN ('DEACTIVATE', 'SOFT_DELETE', 'HARD_DELETE', 'REACTIVATE'));
