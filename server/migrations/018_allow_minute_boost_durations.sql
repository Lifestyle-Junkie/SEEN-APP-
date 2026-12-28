-- Allow Front & Center boosts at any whole-minute duration from 1 to 1,440.
-- This includes the 15-minute option while preserving the one-day maximum.
ALTER TABLE point_boosts
  DROP CONSTRAINT IF EXISTS point_boosts_duration_minutes_check;

ALTER TABLE point_boosts
  ADD CONSTRAINT point_boosts_duration_minutes_check
  CHECK (duration_minutes BETWEEN 1 AND 1440);

-- A free 30-minute Spotlight voucher is recorded as a zero-point boost.
ALTER TABLE point_boosts
  DROP CONSTRAINT IF EXISTS point_boosts_points_spent_check;

ALTER TABLE point_boosts
  ADD CONSTRAINT point_boosts_points_spent_check
  CHECK (points_spent >= 0);
