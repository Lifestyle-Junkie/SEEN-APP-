import { Router } from 'express';
import { z } from 'zod';
import { S3Client } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { chatCollection } from '../firebase.js';
import { notifyMember } from '../live.js';
import { photoLinks } from '../photos.js';
import { newId } from '../security.js';
import { logPrivateView, requirePortalAdmin } from './admin-portal-auth.js';
import { presentChatMessage } from './chat-messages.js';

const router = Router();
router.use(requirePortalAdmin);

const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

const iso = value => value?.toDate?.().toISOString() || (value instanceof Date ? value.toISOString() : value) || null;

const audit = (client, req, action, targetId, metadata) => client.query(
  `INSERT INTO admin_audit_logs (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
   VALUES ($1,NULL,$2,$3,$4::jsonb,$5,$6)`,
  [newId(), action, targetId, JSON.stringify({ adminUsername: req.portalAdmin.username, ...metadata }),
    req.ip || null, String(req.get('user-agent') || '').slice(0, 500)]
);

// Reports between the same two members, in either direction, make one case.
router.get('/reports', async (_req, res) => {
  const reports = (await pool.query(
    `SELECT id,source,conversation_id,reporter_id,reported_id,reason,details,status,admin_note,handled_by,handled_at,created_at
       FROM member_reports ORDER BY (status='open') DESC,created_at DESC LIMIT 1000`
  )).rows;

  const ids = [...new Set(reports.flatMap(report => [report.reporter_id, report.reported_id]).filter(Boolean))];
  const people = await pool.query(
    `SELECT u.id,u.email,u.is_active,u.account_type,u.role,p.display_name,p.username,p.avatar_url,${AGE_SQL} AS age,photo.object_key,
            (SELECT COUNT(DISTINCT r.reporter_id)::int FROM member_reports r WHERE r.reported_id=u.id) AS reported_by,
            (SELECT COALESCE(jsonb_agg(n ORDER BY n.created_at DESC),'[]') FROM (
               SELECT body,sent_by,created_at,read_at FROM member_notices WHERE user_id=u.id ORDER BY created_at DESC LIMIT 3) n) AS notices
       FROM users u LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN LATERAL (SELECT object_key FROM profile_photos WHERE user_id=u.id ORDER BY position LIMIT 1) photo ON TRUE
      WHERE u.id=ANY($1::uuid[])`, [ids]
  );
  const links = await photoLinks(s3, people.rows.map(row => row.object_key));
  const members = Object.fromEntries(people.rows.map(({ object_key: key, ...row }) =>
    [row.id, { ...row, avatar_url: links.get(key)?.small || row.avatar_url || '' }]));

  const cases = new Map();
  for (const report of reports) {
    const key = report.reporter_id ? [report.reporter_id, report.reported_id].sort().join(':') : report.id;
    if (!cases.has(key)) cases.set(key, { key, reports: [] });
    cases.get(key).reports.push(report);
  }
  const list = [...cases.values()].map(item => ({
    ...item,
    open: item.reports.some(report => report.status === 'open'),
    mutual: new Set(item.reports.map(report => report.reporter_id)).size > 1,
    latest: item.reports.reduce((max, report) => (report.created_at > max ? report.created_at : max), item.reports[0].created_at)
  })).sort((a, b) => b.open - a.open || b.latest - a.latest);
  return res.json({ openCount: list.filter(item => item.open).length, cases: list, members });
});

// Closing names the exact reports on screen, so one that just arrived stays open.
router.patch('/reports', async (req, res) => {
  const parsed = z.object({
    reportIds: z.array(z.string().uuid()).min(1).max(200),
    status: z.enum(['open', 'resolved', 'dismissed']),
    note: z.string().trim().max(1000).default('')
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a report and what to do with it.' });
  const { reportIds, status, note } = parsed.data;
  try {
    const changed = await withTransaction(async client => {
      const result = await client.query(
        `UPDATE member_reports SET status=$2,admin_note=CASE WHEN $3='' THEN admin_note ELSE $3 END,handled_by=$4,handled_at=NOW()
          WHERE id=ANY($1::uuid[]) AND status<>$2 RETURNING id,reported_id`,
        [reportIds, status, note, req.portalAdmin.username]
      );
      for (const row of result.rows) await audit(client, req, `admin.report_${status === 'open' ? 'reopened' : status}`, row.reported_id, { reportId: row.id, note });
      return result.rowCount;
    });
    return res.json({ changed });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'This member already has a newer open report for the same chat.' });
    throw error;
  }
});

// The chat behind a report, from either kind of chat.
router.get('/reports/:id/messages', async (req, res) => {
  const found = await pool.query('SELECT * FROM member_reports WHERE id=$1', [req.params.id]);
  if (!found.rowCount) return res.status(404).json({ error: 'Report not found.' });
  const report = found.rows[0];
  let messages;
  if (report.source === 'blind') {
    messages = (await pool.query(
      'SELECT id,sender_id,body,created_at FROM (SELECT * FROM blind_messages WHERE chat_id=$1 ORDER BY seq DESC LIMIT 500) m ORDER BY seq',
      [report.conversation_id]
    )).rows;
  } else {
    const snap = await chatCollection.doc(report.conversation_id).collection('messages').orderBy('created_at', 'desc').limit(500).get();
    messages = await Promise.all(snap.docs.reverse().map(async doc => {
      const message = await presentChatMessage(doc.data(), report.conversation_id);
      return {
        id: doc.id, sender_id: message.sender_id, body: message.body || '', created_at: iso(message.created_at),
        media: message.media ? { type: message.media.mediaType, url: message.media.url } : null
      };
    }));
  }
  await logPrivateView(req, 'admin.reported_chat_viewed', report.id, { reportId: report.id, conversationId: report.conversation_id, messageCount: messages.length });
  return res.json({ messages });
});

router.post('/users/:id/notices', async (req, res) => {
  const parsed = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Write a message of up to 1,000 characters.' });
  const sent = await withTransaction(async client => {
    const result = await client.query(
      'INSERT INTO member_notices (id,user_id,body,sent_by) SELECT $1,id,$3,$4 FROM users WHERE id=$2 RETURNING id',
      [newId(), req.params.id, parsed.data.body, req.portalAdmin.username]
    );
    if (result.rowCount) await audit(client, req, 'admin.member_messaged', req.params.id, { body: parsed.data.body });
    return result.rowCount;
  });
  if (!sent) return res.status(404).json({ error: 'Member account not found.' });
  notifyMember(req.params.id, 'notice');
  return res.status(201).json({ sent: true });
});

// Suspending signs the member out everywhere. Nothing is deleted.
router.patch('/users/:id/status', async (req, res) => {
  const parsed = z.object({ active: z.boolean(), reason: z.string().trim().max(200).default('') }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose whether to suspend or restore this account.' });
  const { active, reason } = parsed.data;
  const result = await withTransaction(async client => {
    const member = await client.query('SELECT id,role,is_active FROM users WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!member.rowCount) return { status: 404, error: 'Member account not found.' };
    if (member.rows[0].role !== 'user') return { status: 403, error: 'Admin-role accounts cannot be suspended from this portal.' };
    if (member.rows[0].is_active !== active) {
      await client.query('UPDATE users SET is_active=$2 WHERE id=$1', [req.params.id, active]);
      if (!active) await client.query('DELETE FROM sessions WHERE user_id=$1', [req.params.id]);
      await audit(client, req, active ? 'admin.member_restored' : 'admin.member_suspended', req.params.id, { reason });
    }
    return null;
  });
  if (result) return res.status(result.status).json({ error: result.error });
  // Their open app asks for messages, finds it is signed out, and goes to sign-in.
  if (!active) notifyMember(req.params.id, 'notice');
  return res.json({ active });
});

export default router;
