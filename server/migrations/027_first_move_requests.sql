CREATE TABLE IF NOT EXISTS first_move_requests (
  id UUID PRIMARY KEY,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted','declined','expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  conversation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accepted_at TIMESTAMPTZ,
  responded_at TIMESTAMPTZ,
  reward_processed_at TIMESTAMPTZ,
  reward_awarded BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (sender_id <> recipient_id)
);

CREATE INDEX IF NOT EXISTS first_move_requests_recipient_pending_idx
  ON first_move_requests(recipient_id,expires_at)
  WHERE status='pending';
CREATE INDEX IF NOT EXISTS first_move_requests_sender_created_idx
  ON first_move_requests(sender_id,created_at DESC);
CREATE INDEX IF NOT EXISTS first_move_requests_conversation_idx
  ON first_move_requests(conversation_id)
  WHERE conversation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS first_move_requests_one_pending_pair_idx
  ON first_move_requests(sender_id,recipient_id)
  WHERE status='pending';
