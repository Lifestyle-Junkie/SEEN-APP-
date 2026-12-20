CREATE TABLE IF NOT EXISTS user_memberships (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('plus','ultra')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','past_due','canceled')),
  billing_provider TEXT,
  billing_customer_id TEXT,
  billing_subscription_id TEXT UNIQUE,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS user_memberships_active_idx
  ON user_memberships(status,current_period_end);

CREATE TABLE IF NOT EXISTS profile_views (
  id UUID PRIMARY KEY,
  profile_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revealed_at TIMESTAMPTZ,
  points_spent INTEGER NOT NULL DEFAULT 0 CHECK (points_spent >= 0),
  UNIQUE(profile_id,viewer_id),
  CHECK(profile_id <> viewer_id),
  CHECK((revealed_at IS NULL AND points_spent=0) OR (revealed_at IS NOT NULL AND points_spent=25))
);
CREATE INDEX IF NOT EXISTS profile_views_profile_viewed_idx
  ON profile_views(profile_id,viewed_at DESC);
CREATE INDEX IF NOT EXISTS profile_views_viewer_idx
  ON profile_views(viewer_id,viewed_at DESC);
