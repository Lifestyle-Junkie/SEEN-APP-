CREATE TABLE IF NOT EXISTS user_daily_login_rewards (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  streak_day SMALLINT NOT NULL DEFAULT 0 CHECK (streak_day BETWEEN 0 AND 7),
  last_claim_date DATE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_daily_login_reward_claims (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claim_date DATE NOT NULL,
  day_number SMALLINT NOT NULL CHECK (day_number BETWEEN 1 AND 7),
  reward JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, claim_date)
);
CREATE INDEX IF NOT EXISTS user_daily_login_claims_user_created_idx
  ON user_daily_login_reward_claims(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_reward_inventory (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reward_type TEXT NOT NULL CHECK (reward_type IN ('free_rewind','free_spotlight_30')),
  quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, reward_type)
);

-- Free Spotlight rewards are promotional credits, so they do not deduct points.
ALTER TABLE point_boosts DROP CONSTRAINT IF EXISTS point_boosts_points_spent_check;
ALTER TABLE point_boosts
  ADD CONSTRAINT point_boosts_points_spent_check CHECK (points_spent >= 0);
