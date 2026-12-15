CREATE TABLE IF NOT EXISTS contact_change_requests (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  new_value TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  resend_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status TEXT NOT NULL DEFAULT 'PENDING',
  verified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_contact_change_channel CHECK (channel IN ('email', 'mobile')),
  CONSTRAINT chk_contact_change_status CHECK (status IN ('PENDING', 'VERIFIED', 'INVALIDATED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_change_pending_user_channel
  ON contact_change_requests (user_id, channel)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_contact_change_user_channel_created
  ON contact_change_requests (user_id, channel, created_at DESC);
