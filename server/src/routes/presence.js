import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { blocksWith } from '../blocks.js';

const router = Router();
router.use(requireAuth);

// A foreground app heartbeat is sent every 25 seconds. Allow a short network
// interruption without immediately showing a member as offline.
const ONLINE_WINDOW_SECONDS = 75;

router.post('/offline', async (req, res) => {
  // A best-effort foreground/background signal. Set this session's presence
  // timestamp outside the online window; the user's auth session remains valid.
  const result = await pool.query(
    `UPDATE sessions
        SET last_presence_at=NOW()-($2::int * INTERVAL '1 second')
      WHERE token_hash=$1 AND expires_at>NOW()
      RETURNING last_used_at`,
    [req.sessionTokenHash, ONLINE_WINDOW_SECONDS + 1]
  );
  if (!result.rowCount) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });
  return res.json({ online: false });
});

router.post('/heartbeat', async (req, res) => {
  const result = await pool.query(
    `UPDATE sessions
        SET last_used_at=NOW(),
            last_presence_at=NOW()
      WHERE token_hash=$1 AND expires_at>NOW()
      RETURNING last_used_at`,
    [req.sessionTokenHash]
  );
  if (!result.rowCount) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });
  return res.json({ online: true, lastSeenAt: result.rows[0].last_used_at });
});

router.get('/', async (req, res) => {
  const raw = String(req.query.userIds || '');
  if (!raw || raw.length > 8000) return res.status(400).json({ error: 'Provide one or more member IDs.' });
  const parsed = z.array(z.string().uuid()).min(1).max(100).safeParse(
    [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))]
  );
  if (!parsed.success) return res.status(400).json({ error: 'Member IDs are invalid.' });

  const result = await pool.query(
    `SELECT requested.user_id,
            COALESCE(BOOL_OR(
              s.expires_at>NOW()
              AND s.last_presence_at>=NOW()-($2::int * INTERVAL '1 second')
            ),FALSE) AS online,
            MAX(s.last_presence_at) AS last_seen_at
       FROM unnest($1::uuid[]) AS requested(user_id)
       JOIN users u ON u.id=requested.user_id AND u.is_active=TRUE
       LEFT JOIN sessions s ON s.user_id=u.id
      GROUP BY requested.user_id`,
    [parsed.data, ONLINE_WINDOW_SECONDS]
  );

  const { byMe, byThem } = await blocksWith(req.user.id, parsed.data);
  const visible = row => !byMe.has(row.user_id) && !byThem.has(row.user_id);
  return res.json({
    presence: result.rows.map(row => ({
      userId: row.user_id,
      online: Boolean(row.online) && visible(row),
      lastSeenAt: row.last_seen_at && visible(row) ? new Date(row.last_seen_at).toISOString() : null
    })),
    onlineWindowSeconds: ONLINE_WINDOW_SECONDS
  });
});

export default router;
