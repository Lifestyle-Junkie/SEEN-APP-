-- Smaller copies of each profile photo, plus a tiny preview to show instantly.
CREATE TABLE IF NOT EXISTS photo_variants (
  object_key TEXT PRIMARY KEY,
  preview TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
