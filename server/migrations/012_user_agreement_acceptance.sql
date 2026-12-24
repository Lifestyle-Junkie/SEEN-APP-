CREATE TABLE IF NOT EXISTS user_agreement_acceptances (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agreement_version VARCHAR(32) NOT NULL,
  terms_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  privacy_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  meetup_risk_acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  safety_guidelines_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, agreement_version)
);
CREATE INDEX IF NOT EXISTS user_agreement_acceptances_user_idx
  ON user_agreement_acceptances (user_id, accepted_at DESC);
