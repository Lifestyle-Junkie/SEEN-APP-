-- Members can save profiles for later. The first three slots are free;
-- extra slots are permanently unlocked with points.
CREATE TABLE IF NOT EXISTS saved_profiles (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id,profile_id),
  CHECK (user_id <> profile_id)
);
CREATE INDEX IF NOT EXISTS saved_profiles_profile_idx
  ON saved_profiles(profile_id,created_at DESC);

CREATE TABLE IF NOT EXISTS saved_profile_capacity (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  extra_slots INTEGER NOT NULL DEFAULT 0 CHECK (extra_slots >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
