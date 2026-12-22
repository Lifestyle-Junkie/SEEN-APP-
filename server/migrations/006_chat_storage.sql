-- Railway PostgreSQL chat storage for SEEN direct messages.
-- Message rows are persisted centrally; admin viewing is separately authenticated and audited.
CREATE TABLE IF NOT EXISTS chat_conversations (
  id UUID PRIMARY KEY,
  user_one_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_two_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (user_one_id <> user_two_id),
  CHECK (user_one_id < user_two_id),
  UNIQUE (user_one_id,user_two_id)
);
CREATE INDEX IF NOT EXISTS chat_conversations_user_one_idx ON chat_conversations(user_one_id,updated_at DESC);
CREATE INDEX IF NOT EXISTS chat_conversations_user_two_idx ON chat_conversations(user_two_id,updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at TIMESTAMPTZ,
  CHECK (body = BTRIM(body))
);
CREATE INDEX IF NOT EXISTS chat_messages_conversation_created_idx ON chat_messages(conversation_id,created_at ASC);
CREATE INDEX IF NOT EXISTS chat_messages_sender_created_idx ON chat_messages(sender_id,created_at DESC);
