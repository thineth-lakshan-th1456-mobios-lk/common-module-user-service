-- Phase 1 (REQ-15): Account lifecycle extensions, outbox scheduling/retry fields,
-- Saga state machine with monotonic per-user generation, scoped idempotency, and inbox deduplication.

-- 1. Extend users table for account lifecycle statuses & deactivation timestamp.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ NULL;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS chk_users_status;

ALTER TABLE users
  ADD CONSTRAINT chk_users_status
  CHECK (status IN ('ACTIVE', 'PENDING', 'SUSPENDED', 'DEACTIVATED', 'PENDING_DELETION', 'DELETED'));

CREATE INDEX IF NOT EXISTS idx_users_status_lifecycle
  ON users (status, updated_at)
  WHERE status IN ('DEACTIVATED', 'PENDING_DELETION', 'DELETED');

-- 2. Extend outbox table for correlation tracking, aggregate scoping, bounded retries, and scheduling.
ALTER TABLE outbox
  ADD COLUMN IF NOT EXISTS correlation_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS aggregate_id UUID NULL,
  ADD COLUMN IF NOT EXISTS max_attempts INT NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE outbox
  DROP CONSTRAINT IF EXISTS chk_users_outbox_status;

ALTER TABLE outbox
  ADD CONSTRAINT chk_users_outbox_status
  CHECK (status IN ('PENDING', 'PROCESSED', 'DEAD_LETTERED'));

ALTER TABLE outbox
  DROP CONSTRAINT IF EXISTS chk_users_outbox_max_attempts;

ALTER TABLE outbox
  ADD CONSTRAINT chk_users_outbox_max_attempts
  CHECK (max_attempts > 0);

CREATE INDEX IF NOT EXISTS idx_outbox_pending_next_retry
  ON outbox (next_retry_at, created_at)
  WHERE status = 'PENDING';

-- 3. Durable account lifecycle Sagas (intentionally NO FK to users so records survive hard_delete).
CREATE TABLE IF NOT EXISTS account_sagas (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  saga_generation BIGINT NOT NULL,
  saga_type TEXT NOT NULL,
  policy TEXT NOT NULL,
  state TEXT NOT NULL,
  previous_user_status TEXT NOT NULL,
  previous_credential_status TEXT NULL,
  initiated_by UUID NOT NULL,
  correlation_id TEXT NOT NULL,
  idempotency_key TEXT NULL,
  request_hash TEXT NULL,
  last_error TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  CONSTRAINT chk_account_sagas_type
    CHECK (saga_type IN ('DEACTIVATE', 'SOFT_DELETE', 'HARD_DELETE')),
  CONSTRAINT chk_account_sagas_policy
    CHECK (policy IN ('soft_delete', 'hard_delete')),
  CONSTRAINT chk_account_sagas_state
    CHECK (state IN (
      'STARTED',
      'AUTH_COMMAND_SENT',
      'AUTH_PREPARE_SENT',
      'USER_DELETED_FINALIZE_SENT',
      'COMPENSATING',
      'COMPENSATED',
      'COMPLETED',
      'FAILED',
      'TIMED_OUT_REQUIRES_OPS'
    )),
  CONSTRAINT chk_account_sagas_generation_positive
    CHECK (saga_generation > 0),
  CONSTRAINT uq_account_sagas_user_generation
    UNIQUE (user_id, saga_generation)
);

-- Defensive catalog lookup: drop any single-column global UNIQUE constraint on account_sagas.idempotency_key
-- before creating the scoped partial unique index.
DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  SELECT c.conname
  INTO v_constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
  WHERE t.relname = 'account_sagas'
    AND c.contype = 'u'
    AND array_length(c.conkey, 1) = 1
    AND a.attname = 'idempotency_key'
  LIMIT 1;

  IF v_constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE account_sagas DROP CONSTRAINT IF EXISTS %I', v_constraint_name);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_account_sagas_active_user
  ON account_sagas (user_id)
  WHERE state IN (
    'STARTED',
    'AUTH_COMMAND_SENT',
    'AUTH_PREPARE_SENT',
    'USER_DELETED_FINALIZE_SENT',
    'COMPENSATING'
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_account_sagas_scoped_idempotency
  ON account_sagas (initiated_by, user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_account_sagas_timeout_sweeper
  ON account_sagas (expires_at)
  WHERE state IN (
    'STARTED',
    'AUTH_COMMAND_SENT',
    'AUTH_PREPARE_SENT',
    'USER_DELETED_FINALIZE_SENT',
    'COMPENSATING'
  );

-- 4. Inbox deduplication table for Saga reply events consumed from user_queue.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
