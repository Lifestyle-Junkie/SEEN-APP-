-- Asked once after signup. Gender is private: it is never part of a public profile.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IN ('male','female','other'));

-- How far away Blind Chat may look. NULL means any distance.
ALTER TABLE member_locations
  ADD COLUMN IF NOT EXISTS max_miles SMALLINT CHECK (max_miles BETWEEN 1 AND 100);
