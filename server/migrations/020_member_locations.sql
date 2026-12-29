-- Approximate area for members who chose to appear in Nearby. Coordinates are
-- rounded before they are saved, so an exact position is never stored.
CREATE TABLE IF NOT EXISTS member_locations (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS member_locations_latitude_idx ON member_locations(latitude);
