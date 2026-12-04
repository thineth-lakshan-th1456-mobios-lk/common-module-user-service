-- REQ-16: Profile completion fields and uniqueness constraints for OAuth onboarding.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS gender TEXT NULL,
  ADD COLUMN IF NOT EXISTS dob DATE NULL,
  ADD COLUMN IF NOT EXISTS mobile_number TEXT NULL,
  ADD COLUMN IF NOT EXISTS profile_completed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS profile_completed_at TIMESTAMPTZ NULL;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS chk_users_gender;

ALTER TABLE users
  ADD CONSTRAINT chk_users_gender
  CHECK (
    gender IS NULL
    OR gender IN ('MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY')
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_mobile_number
  ON users (mobile_number)
  WHERE mobile_number IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower
  ON users (LOWER(email));
