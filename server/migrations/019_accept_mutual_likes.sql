-- Before this release a like back created a second pending request instead of a
-- match. Turn every pair that already liked each other into a match.
UPDATE matches m
   SET status='accepted',updated_at=NOW()
 WHERE m.status='pending'
   AND EXISTS (
     SELECT 1 FROM matches other
      WHERE other.initiator_id=m.recipient_id
        AND other.recipient_id=m.initiator_id
        AND other.status IN ('pending','accepted')
   );
