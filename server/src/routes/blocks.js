import { Router } from 'express';
import { z } from 'zod';
import { S3Client } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { notifyMember } from '../live.js';
import { photoLinks } from '../photos.js';

const router = Router();
router.use(requireAuth);

const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

router.param('userId', (req, res, next, value) => {
  if (!z.string().uuid().safeParse(value).success || value === req.user.id) return res.status(400).json({ error: 'Choose a member to block.' });
  return next();
});

router.get('/', async (req, res) => {
  const result = await pool.query(
    `SELECT b.blocked_id,b.created_at,p.display_name,p.username,p.avatar_url,photo.object_key
       FROM member_blocks b
       JOIN profiles p ON p.user_id=b.blocked_id
       LEFT JOIN LATERAL (
         SELECT object_key FROM profile_photos WHERE user_id=b.blocked_id ORDER BY position LIMIT 1
       ) photo ON TRUE
      WHERE b.blocker_id=$1 ORDER BY b.created_at DESC`,
    [req.user.id]
  );
  const links = await photoLinks(s3, result.rows.map(row => row.object_key));
  return res.json({ blocked: result.rows.map(row => ({
    id: row.blocked_id,
    name: row.display_name || row.username || 'SEEN member',
    avatarUrl: links.get(row.object_key)?.small || row.avatar_url || '',
    blockedAt: row.created_at
  })) });
});

router.post('/:userId', async (req, res) => {
  const otherId = req.params.userId;
  const found = await withTransaction(async client => {
    const inserted = await client.query(
      `INSERT INTO member_blocks (blocker_id,blocked_id) SELECT $1,id FROM users WHERE id=$2
       ON CONFLICT (blocker_id,blocked_id) DO UPDATE SET created_at=member_blocks.created_at RETURNING blocked_id`,
      [req.user.id, otherId]
    );
    if (!inserted.rowCount) return false;
    await client.query(
      `UPDATE blind_chats SET status='ended',updated_at=NOW()
        WHERE status='active' AND ((user_one_id=$1 AND user_two_id=$2) OR (user_one_id=$2 AND user_two_id=$1))`,
      [req.user.id, otherId]
    );
    return true;
  });
  if (!found) return res.status(404).json({ error: 'Member not found.' });
  notifyMember(otherId, 'blind');
  return res.json({ blocked: true });
});

router.delete('/:userId', async (req, res) => {
  await pool.query('DELETE FROM member_blocks WHERE blocker_id=$1 AND blocked_id=$2', [req.user.id, req.params.userId]);
  return res.json({ blocked: false });
});

export default router;
