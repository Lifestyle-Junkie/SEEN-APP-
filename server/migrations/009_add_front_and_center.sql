-- Add the profile ordering flag expected by GET /api/profiles.
-- IF NOT EXISTS keeps this safe if the column was added manually in production.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS front_and_center BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS profiles_front_and_center_created_idx
  ON profiles (front_and_center DESC, created_at DESC);
