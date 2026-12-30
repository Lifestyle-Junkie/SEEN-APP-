import { Router } from 'express';
import { z } from 'zod';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { S3Client } from '@aws-sdk/client-s3';
import { photoLinks } from '../photos.js';
import { notBlockedSql } from '../blocks.js';
import { config } from '../config.js';

const router = Router();
router.use(requireAuth);
const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint:config.S3_ENDPOINT,
  region:config.S3_REGION,
  forcePathStyle:config.S3_FORCE_PATH_STYLE,
  credentials:{accessKeyId:config.S3_ACCESS_KEY_ID,secretAccessKey:config.S3_SECRET_ACCESS_KEY}
}) : null;

router.get('/', async (req, res) => {
  // Show one connection per member, even if older data holds two rows for the pair.
  // Both members must land on the same row, because meetup checks belong to it.
  const result = await pool.query(
    `SELECT pair.*,p.display_name,p.username,p.avatar_url,${AGE_SQL} AS age,p.location,p.bio,
            photo.object_key AS profile_photo_key
       FROM (
         SELECT DISTINCT ON (member_id) *
           FROM (
             SELECT m.id,m.status,m.created_at,m.updated_at,
                    CASE WHEN m.recipient_id=$1 THEN 'incoming' ELSE 'outgoing' END AS direction,
                    CASE WHEN m.initiator_id=$1 THEN m.recipient_id ELSE m.initiator_id END AS member_id,
                    EXISTS (SELECT 1 FROM meeting_checks c WHERE c.match_id=m.id) AS has_check
               FROM matches m
              WHERE (m.initiator_id=$1 OR m.recipient_id=$1)
                -- A like from someone who is blocked must not show up as a request.
                AND (m.status<>'pending' OR ${notBlockedSql('m.initiator_id', 'm.recipient_id')})
           ) mine
          ORDER BY member_id,(status='accepted') DESC,has_check DESC,
                   (status='pending' AND direction='incoming') DESC,(status='pending') DESC,created_at ASC,id
       ) pair
       JOIN profiles p ON p.user_id=pair.member_id
       JOIN users u ON u.id=p.user_id
       LEFT JOIN LATERAL (
         SELECT object_key FROM profile_photos
          WHERE user_id=p.user_id ORDER BY position ASC LIMIT 1
       ) photo ON TRUE
      ORDER BY pair.updated_at DESC
      LIMIT 200`,
    [req.user.id]
  );
  const links=await photoLinks(s3,result.rows.map(row=>row.profile_photo_key));
  const rows=result.rows.map(row=>({
    ...row,
    avatar_url:links.get(row.profile_photo_key)?.small || row.avatar_url || null
  }));
  return res.json({ matches: rows });
});

// Likes are only created by POST /api/points/actions, which enforces the daily
// swipe limit and passes. The old direct route skipped both.

router.post('/:matchId/accept', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.matchId);
  if (!parsed.success) return res.status(400).json({ error: 'Match ID is invalid.' });
  const result=await withTransaction(async client=>{
    const selected=await client.query(
      `SELECT id,initiator_id,recipient_id,status FROM matches
        WHERE id=$1 AND recipient_id=$2 AND status='pending' AND ${notBlockedSql('initiator_id', 'recipient_id')} FOR UPDATE`,
      [parsed.data,req.user.id]
    );
    if(!selected.rowCount)return null;
    const row=selected.rows[0];
    const accepted=await client.query(
      `UPDATE matches SET status='accepted',updated_at=NOW()
        WHERE status='pending'
          AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))
        RETURNING id,status,initiator_id,recipient_id`,
      [row.initiator_id,row.recipient_id]
    );
    return accepted.rows.find(item=>item.id===row.id)||accepted.rows[0]||null;
  });
  if (!result) return res.status(404).json({ error: 'Pending match request not found.' });
  return res.json({ match: result });
});

router.post('/:matchId/reject', async (req,res) => {
  const parsed=z.string().uuid().safeParse(req.params.matchId);
  if(!parsed.success)return res.status(400).json({error:'Match request ID is invalid.'});
  const result=await withTransaction(async client=>{
    const selected=await client.query(
      'SELECT id,initiator_id,recipient_id FROM matches WHERE id=$1 AND recipient_id=$2 AND status=\'pending\' FOR UPDATE',
      [parsed.data,req.user.id]
    );
    if(!selected.rowCount)return null;
    const row=selected.rows[0];
    await client.query(
      `UPDATE matches SET status='rejected',updated_at=NOW()
        WHERE status='pending'
          AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))`,
      [row.initiator_id,row.recipient_id]
    );
    return {id:row.id,status:'rejected'};
  });
  if(!result)return res.status(404).json({error:'Pending like request not found.'});
  return res.json({match:result});
});

router.get('/:matchId/reviews/status', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.matchId);
  if (!parsed.success) return res.status(400).json({ error: 'Match ID is invalid.' });
  const result = await pool.query(
    `SELECT
       EXISTS (
         SELECT 1 FROM reviews r
          WHERE r.match_id=m.id AND r.reviewer_id=$2
       ) AS own_review_submitted,
       EXISTS (
         SELECT 1 FROM reviews r
          WHERE r.match_id=m.id
            AND r.reviewer_id=CASE
              WHEN m.initiator_id=$2 THEN m.recipient_id
              ELSE m.initiator_id
            END
       ) AS other_review_submitted
       FROM matches m
       JOIN meeting_checks mc ON mc.match_id=m.id AND mc.status='verified'
      WHERE m.id=$1 AND m.status='accepted'
        AND (m.initiator_id=$2 OR m.recipient_id=$2)`,
    [parsed.data, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Verified meetup not found.' });
  const ownReviewSubmitted = Boolean(result.rows[0].own_review_submitted);
  const otherReviewSubmitted = Boolean(result.rows[0].other_review_submitted);
  return res.json({
    ownReviewSubmitted,
    otherReviewSubmitted,
    complete: ownReviewSubmitted && otherReviewSubmitted
  });
});

router.post('/:matchId/meeting-checks', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.matchId);
  if (!parsed.success) return res.status(400).json({ error: 'Match ID is invalid.' });
  const match = await pool.query(
    `SELECT id FROM matches
      WHERE id=$1 AND status='accepted' AND (initiator_id=$2 OR recipient_id=$2)
        AND ${notBlockedSql('initiator_id', 'recipient_id')}`,
    [parsed.data, req.user.id]
  );
  if (!match.rowCount) return res.status(404).json({ error: 'This member is not available for a meetup check right now.' });

  const result = await pool.query(
    `INSERT INTO meeting_checks (id,match_id,requested_by)
     VALUES ($1,$2,$3)
     ON CONFLICT (match_id) DO UPDATE SET updated_at=NOW()
     RETURNING *`,
    [newId(), parsed.data, req.user.id]
  );
  return res.status(201).json({ meeting: result.rows[0] });
});

router.get('/:matchId/meeting-checks', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.matchId);
  if (!parsed.success) return res.status(400).json({ error: 'Match ID is invalid.' });
  const result = await pool.query(
    `SELECT mc.* FROM meeting_checks mc
      JOIN matches m ON m.id=mc.match_id
     WHERE mc.match_id=$1 AND (m.initiator_id=$2 OR m.recipient_id=$2)`,
    [parsed.data, req.user.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Meeting check not found.' });
  return res.json({ meeting: result.rows[0] });
});

router.post('/:matchId/meeting-confirmation', async (req, res) => {
  const params = z.string().uuid().safeParse(req.params.matchId);
  const body = z.object({ confirmed: z.boolean() }).strict().safeParse(req.body);
  if (!params.success || !body.success) return res.status(400).json({ error: 'A valid match ID and yes/no confirmation are required.' });

  const meeting = await withTransaction(async client => {
    const matchResult = await client.query(
      `SELECT * FROM matches WHERE id=$1 AND status='accepted'
       AND (initiator_id=$2 OR recipient_id=$2) FOR UPDATE`,
      [params.data, req.user.id]
    );
    if (!matchResult.rowCount) return null;
    const match = matchResult.rows[0];
    const exists = await client.query('SELECT * FROM meeting_checks WHERE match_id=$1 FOR UPDATE', [match.id]);
    if (!exists.rowCount) return { missing: true };

    const currentMeeting = exists.rows[0];
    if (currentMeeting.status === 'verified') return currentMeeting;
    if (currentMeeting.status === 'not_met') return { notMet: true };

    if (!body.data.confirmed) {
      const rejected = await client.query(
        `UPDATE meeting_checks SET status='not_met',updated_at=NOW()
          WHERE match_id=$1 AND status='pending' RETURNING *`,
        [match.id]
      );
      return rejected.rows[0];
    }

    const field = match.initiator_id === req.user.id ? 'initiator_confirmed_at' : 'recipient_confirmed_at';
    const update = await client.query(
      `UPDATE meeting_checks
          SET ${field}=COALESCE(${field},NOW()),
              status=CASE
                WHEN (CASE WHEN $2='initiator' THEN recipient_confirmed_at ELSE initiator_confirmed_at END) IS NOT NULL
                THEN 'verified' ELSE 'pending' END,
              updated_at=NOW()
        WHERE match_id=$1
        RETURNING *`,
      [match.id, match.initiator_id === req.user.id ? 'initiator' : 'recipient']
    );
    return update.rows[0];
  });

  if (!meeting) return res.status(404).json({ error: 'Accepted match not found.' });
  if (meeting.missing) return res.status(409).json({ error: 'Send a meeting check before confirming it.' });
  if (meeting.notMet) return res.status(409).json({ error: 'This meeting check was marked as not met and cannot be changed.' });
  return res.json({ meeting, verified: meeting.status === 'verified' });
});

export default router;
