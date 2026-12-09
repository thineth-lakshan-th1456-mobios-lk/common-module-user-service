-- REQ-11: Profile picture metadata columns for S3/Silo object storage integration.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS profile_picture_url TEXT NULL,
  ADD COLUMN IF NOT EXISTS profile_picture_key TEXT NULL,
  ADD COLUMN IF NOT EXISTS profile_picture_updated_at TIMESTAMPTZ NULL;
