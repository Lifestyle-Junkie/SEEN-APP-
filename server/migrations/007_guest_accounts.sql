ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'registered';
ALTER TABLE users ADD COLUMN IF NOT EXISTS guest_key UUID;
CREATE UNIQUE INDEX IF NOT EXISTS users_guest_key_unique_idx ON users(guest_key) WHERE guest_key IS NOT NULL;
