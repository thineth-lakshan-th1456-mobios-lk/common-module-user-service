-- Add PENDING_DEACTIVATION status to users.status constraint and lifecycle index.
ALTER TABLE users
  DROP CONSTRAINT IF EXISTS chk_users_status;

ALTER TABLE users
  ADD CONSTRAINT chk_users_status
  CHECK (status IN (
    'ACTIVE',
    'PENDING',
    'SUSPENDED',
    'PENDING_DEACTIVATION',
    'DEACTIVATED',
    'PENDING_DELETION',
    'PENDING_REACTIVATION',
    'DELETED'
  ));

DROP INDEX IF EXISTS idx_users_status_lifecycle;
CREATE INDEX IF NOT EXISTS idx_users_status_lifecycle
  ON users (status, updated_at)
  WHERE status IN (
    'PENDING_DEACTIVATION',
    'DEACTIVATED',
    'PENDING_DELETION',
    'PENDING_REACTIVATION',
    'DELETED'
  );
