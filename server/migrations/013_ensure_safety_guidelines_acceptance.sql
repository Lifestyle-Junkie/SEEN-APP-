ALTER TABLE user_agreement_acceptances
  ADD COLUMN IF NOT EXISTS safety_guidelines_accepted BOOLEAN NOT NULL DEFAULT FALSE;
