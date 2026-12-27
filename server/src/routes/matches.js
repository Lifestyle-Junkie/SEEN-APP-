import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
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
  const result = await pool.query(
    `SELECT m.id,m.status,m.created_at,m.updated_at,
            CASE WHEN m.recipient_id=$1 THEN 'incoming' ELSE 'outgoing' END AS direction,
            p.user_id AS member_id,p.display_name,p.username,p.avatar_url,p.age,p.location,p.bio,
            photo.object_key AS profile_photo_key
       FROM matches m
       JOIN profiles p ON p.user_id = CASE WHEN m.initiator_id=$1 THEN m.recipient_id ELSE m.initiator_id END
       LEFT JOIN LATERAL (
         SELECT object_key FROM profile_photos
          WHERE user_id=p.user_id ORDER BY position ASC LIMIT 1
       ) photo ON TRUE
      WHERE m.initiator_id=$1 OR m.recipient_id=$1
      ORDER BY m.updated_at DESC
      LIMIT 200`,
    [req.user.id]
  );
  const rows=await Promise.all(result.rows.map(async row=>({
    ...row,
    avatar_url:row.profile_photo_key && s3
      ? await getSignedUrl(s3,new GetObjectCommand({Bucket:config.S3_BUCKET,Key:row.profile_photo_key}),{expiresIn:900})
      : row.avatar_url || null
  })));
  return res.json({ matches: rows });
});

router.post('/', async (req, res) => {
  const parsed = z.object({ targetUserId: z.string().uuid() }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a valid member.' });
  const targetId = parsed.data.targetUserId;
  if (targetId === req.user.id) return res.status(400).json({ error: 'You cannot match with yourself.' });

  const target = await pool.query('SELECT user_id FROM profiles WHERE user_id=$1', [targetId]);
  if (!target.rowCount) return res.status(404).json({ error: 'Member not found.' });

  const existing = await pool.query(
    `SELECT * FROM matches
      WHERE (initiator_id=$1 AND recipient_id=$2)
         OR (initiator_id=$2 AND recipient_id=$1)
      ORDER BY created_at DESC LIMIT 1`,
    [req.user.id, targetId]
  );
  if (existing.rowCount) return res.status(200).json({ match: existing.rows[0], existing: true });

  const result = await pool.query(
    `INSERT INTO matches (id,initiator_id,recipient_id)
     VALUES ($1,$2,$3) RETURNING *`,
    [newId(), req.user.id, targetId]
  );
  return res.status(201).json({ match: result.rows[0] });
});

router.post('/:matchId/accept', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.matchId);
  if (!parsed.success) return res.status(400).json({ error: 'Match ID is invalid.' });
  const result=await withTransaction(async client=>{
    const selected=await client.query(
      'SELECT id,initiator_id,recipient_id,status FROM matches WHERE id=$1 AND recipient_id=$2 AND status=\'pending\' FOR UPDATE',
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
      WHERE id=$1 AND status='accepted' AND (initiator_id=$2 OR recipient_id=$2)`,
    [parsed.data, req.user.id]
  );
  if (!match.rowCount) return res.status(404).json({ error: 'Accepted match not found.' });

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
