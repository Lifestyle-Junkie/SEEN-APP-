-- Every report a member sends, from a normal chat or Blind Chat, in one place
-- for the Admin Portal.
CREATE TABLE IF NOT EXISTS member_reports (
  id UUID PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('chat','blind')),
  conversation_id UUID NOT NULL,
  reporter_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reported_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('harassment','threat','sexual','spam','fake','underage','other')),
  details TEXT NOT NULL DEFAULT '' CHECK (char_length(details) <= 1000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  admin_note TEXT NOT NULL DEFAULT '' CHECK (char_length(admin_note) <= 1000),
  handled_by TEXT,
  handled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One open report per person per chat. A repeat updates it.
CREATE UNIQUE INDEX IF NOT EXISTS member_reports_one_open_idx ON member_reports(reporter_id,conversation_id) WHERE status='open';
CREATE INDEX IF NOT EXISTS member_reports_reported_idx ON member_reports(reported_id);
CREATE INDEX IF NOT EXISTS member_reports_status_idx ON member_reports(status,created_at DESC);

-- Reports already sent from Blind Chat.
INSERT INTO member_reports (id,source,conversation_id,reporter_id,reported_id,reason,created_at)
SELECT id,'blind',chat_id,reporter_id,reported_id,reason,created_at FROM blind_reports
ON CONFLICT DO NOTHING;

-- Messages from the SEEN team, shown to the member in the app until they close them.
CREATE TABLE IF NOT EXISTS member_notices (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  sent_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS member_notices_user_idx ON member_notices(user_id,created_at DESC);
