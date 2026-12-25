CREATE TABLE IF NOT EXISTS profile_photos (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  position SMALLINT NOT NULL CHECK (position >= 0 AND position < 12),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id,position)
);
CREATE INDEX IF NOT EXISTS profile_photos_user_position_idx ON profile_photos(user_id,position);
