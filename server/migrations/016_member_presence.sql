-- Track foreground app presence separately from ordinary API usage.
-- Background inbox polling must not keep a member marked Online.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS last_presence_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS sessions_user_presence_idx
  ON sessions(user_id,last_presence_at DESC)
  WHERE last_presence_at IS NOT NULL;
