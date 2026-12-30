-- Blind Chat replaces the Nearby screen. It reuses member_locations (migration
-- 020) for members who choose to turn on their location.
CREATE TABLE IF NOT EXISTS blind_queue (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_miles SMALLINT CHECK (max_miles BETWEEN 1 AND 100),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS blind_chats (
  id UUID PRIMARY KEY,
  user_one_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_two_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended','matched')),
  one_keeps BOOLEAN NOT NULL DEFAULT FALSE,
  two_keeps BOOLEAN NOT NULL DEFAULT FALSE,
  one_read_seq BIGINT NOT NULL DEFAULT 0,
  two_read_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (user_one_id <> user_two_id)
);
CREATE INDEX IF NOT EXISTS blind_chats_user_one_idx ON blind_chats(user_one_id,status);
CREATE INDEX IF NOT EXISTS blind_chats_user_two_idx ON blind_chats(user_two_id,status);

CREATE TABLE IF NOT EXISTS blind_messages (
  seq BIGSERIAL PRIMARY KEY,
  id UUID NOT NULL UNIQUE,
  chat_id UUID NOT NULL REFERENCES blind_chats(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS blind_messages_chat_idx ON blind_messages(chat_id,seq);

CREATE TABLE IF NOT EXISTS blind_reports (
  id UUID PRIMARY KEY,
  chat_id UUID NOT NULL REFERENCES blind_chats(id) ON DELETE CASCADE,
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('harassment','sexual','spam','underage','other')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chat_id,reporter_id)
);
CREATE INDEX IF NOT EXISTS blind_reports_reported_idx ON blind_reports(reported_id);
