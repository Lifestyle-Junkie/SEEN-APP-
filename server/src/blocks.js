import { pool } from './db.js';

// The blocked member is never told, so they get the same wording as for anyone
// who is unavailable.
export const UNAVAILABLE = 'This member is not available right now.';

// SQL that is true when neither member has blocked the other.
export const notBlockedSql = (me, other) => `NOT EXISTS (
  SELECT 1 FROM member_blocks mb
   WHERE (mb.blocker_id=${me} AND mb.blocked_id=${other})
      OR (mb.blocker_id=${other} AND mb.blocked_id=${me}))`;

export async function blocksWith(userId, otherIds, db = pool) {
  const result = await db.query(
    `SELECT blocker_id,blocked_id FROM member_blocks
      WHERE (blocker_id=$1 AND blocked_id=ANY($2::uuid[])) OR (blocked_id=$1 AND blocker_id=ANY($2::uuid[]))`,
    [userId, otherIds]
  );
  const byMe = new Set(), byThem = new Set();
  for (const row of result.rows) {
    if (row.blocker_id === userId) byMe.add(row.blocked_id);
    else byThem.add(row.blocker_id);
  }
  return { byMe, byThem };
}

// Answers the request and returns true when the pair may not interact.
export async function refuseIfBlocked(res, userId, otherId) {
  const { byMe, byThem } = await blocksWith(userId, [otherId]);
  if (!byMe.size && !byThem.size) return false;
  res.status(403).json({ error: byMe.size ? 'You blocked this member. Unblock them to do that.' : UNAVAILABLE });
  return true;
}
