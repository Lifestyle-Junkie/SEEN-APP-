-- Backfill unique handles for existing SEEN profiles that do not have one.
-- The display name remains unchanged; the short user ID suffix guarantees uniqueness.
UPDATE profiles
SET username = (
  COALESCE(NULLIF(LEFT(
    REGEXP_REPLACE(
      LOWER(display_name),
      '[^a-z0-9]+',
      '_',
      'g'
    ),
    15
  ), ''), 'user')
  || '_' || LEFT(REPLACE(user_id::text, '-', ''), 8)
)
WHERE username IS NULL OR BTRIM(username) = '';
