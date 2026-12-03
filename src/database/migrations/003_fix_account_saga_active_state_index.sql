-- Remediation H-4 & H-2 (REQ-15):
-- 1) Add HARD_DELETE_FINALIZE_FAILED_RECOVERABLE state to account_sagas.
-- 2) Safely verify no existing conflicting active/recoverable Sagas exist, then rebuild
--    uq_account_sagas_active_user to include TIMED_OUT_REQUIRES_OPS and
--    HARD_DELETE_FINALIZE_FAILED_RECOVERABLE (excluding terminal FAILED/COMPLETED/COMPENSATED).
-- 3) Add outbox lease/claim columns for crash-safe out-of-transaction RabbitMQ publishing.

ALTER TABLE account_sagas
  DROP CONSTRAINT IF EXISTS chk_account_sagas_state;

ALTER TABLE account_sagas
  ADD CONSTRAINT chk_account_sagas_state
  CHECK (state IN (
    'STARTED',
    'AUTH_COMMAND_SENT',
    'AUTH_PREPARE_SENT',
    'USER_DELETED_FINALIZE_SENT',
    'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE',
    'COMPENSATING',
    'COMPENSATED',
    'COMPLETED',
    'FAILED',
    'TIMED_OUT_REQUIRES_OPS'
  ));

DO $$
DECLARE
  v_conflict_user UUID;
BEGIN
  SELECT user_id
  INTO v_conflict_user
  FROM account_sagas
  WHERE state IN (
    'STARTED',
    'AUTH_COMMAND_SENT',
    'AUTH_PREPARE_SENT',
    'USER_DELETED_FINALIZE_SENT',
    'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE',
    'COMPENSATING',
    'TIMED_OUT_REQUIRES_OPS'
  )
  GROUP BY user_id
  HAVING COUNT(*) > 1
  LIMIT 1;

  IF v_conflict_user IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot create uq_account_sagas_active_user: conflicting active/recoverable Sagas exist for user_id=%', v_conflict_user;
  END IF;
END $$;

DROP INDEX IF EXISTS uq_account_sagas_active_user;

CREATE UNIQUE INDEX uq_account_sagas_active_user
  ON account_sagas (user_id)
  WHERE state IN (
    'STARTED',
    'AUTH_COMMAND_SENT',
    'AUTH_PREPARE_SENT',
    'USER_DELETED_FINALIZE_SENT',
    'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE',
    'COMPENSATING',
    'TIMED_OUT_REQUIRES_OPS'
  );

ALTER TABLE outbox
  ADD COLUMN IF NOT EXISTS leased_until TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lease_owner TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_claimable
  ON outbox (next_retry_at, leased_until, created_at)
  WHERE status = 'PENDING';
