import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { chatCollection } from '../firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';

const router = Router();
const REPORTS_PER_DAY = 20;

// Works while blocked too, whichever of the two did the blocking.
router.post('/reports', requireAuth, async (req, res) => {
  const parsed = z.object({
    conversationId: z.string().uuid(),
    reason: z.enum(['harassment', 'threat', 'sexual', 'spam', 'fake', 'underage', 'other']),
    details: z.string().trim().max(1000).default('')
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a reason for the report.' });
  const { conversationId, reason, details } = parsed.data;

  const conversation = await chatCollection.doc(conversationId).get();
  const participants = conversation.exists ? conversation.data().participants || [] : [];
  const reportedId = participants.find(id => id !== req.user.id);
  if (!participants.includes(req.user.id) || !reportedId) return res.status(404).json({ error: 'Conversation not found.' });
  const member = await pool.query('SELECT 1 FROM users WHERE id=$1', [reportedId]);
  if (!member.rowCount) return res.status(404).json({ error: 'This member no longer has an account.' });

  const recent = await pool.query(
    "SELECT COUNT(*)::int AS total FROM member_reports WHERE reporter_id=$1 AND created_at>NOW()-INTERVAL '1 day'", [req.user.id]
  );
  if (recent.rows[0].total >= REPORTS_PER_DAY) return res.status(429).json({ error: 'You have sent a lot of reports today. Please try again tomorrow.' });

  await pool.query(
    `INSERT INTO member_reports (id,source,conversation_id,reporter_id,reported_id,reason,details)
     VALUES ($1,'chat',$2,$3,$4,$5,$6)
     ON CONFLICT (reporter_id,conversation_id) WHERE status='open' DO UPDATE
       SET reason=EXCLUDED.reason,created_at=NOW(),
           details=CASE WHEN EXCLUDED.details='' OR EXCLUDED.details=member_reports.details THEN member_reports.details
                        ELSE RIGHT(CONCAT_WS(E'\\n',NULLIF(member_reports.details,''),EXCLUDED.details),1000) END`,
    [newId(), conversationId, req.user.id, reportedId, reason, details]
  );
  return res.status(201).json({ reported: true });
});

router.get('/notices', requireAuth, async (req, res) => {
  const result = await pool.query(
    'SELECT id,body,created_at FROM member_notices WHERE user_id=$1 AND read_at IS NULL ORDER BY created_at LIMIT 20', [req.user.id]
  );
  return res.json({ notices: result.rows });
});

router.post('/notices/:id/read', requireAuth, async (req, res) => {
  await pool.query('UPDATE member_notices SET read_at=NOW() WHERE id=$1 AND user_id=$2 AND read_at IS NULL', [req.params.id, req.user.id]);
  return res.json({ read: true });
});

export default router;
