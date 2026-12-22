import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { creditPoints } from '../points.js';
import { newId } from '../security.js';

const router = Router();
const TOKEN_TTL_SECONDS = 8 * 60 * 60;

function sign(value) {
  return createHmac('sha256', process.env.ADMIN_PORTAL_TOKEN_SECRET || '')
    .update(value).digest('base64url');
}

function issueToken(username) {
  const payload = Buffer.from(JSON.stringify({
    sub: username,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
    aud: 'seen-admin-portal'
  })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function requirePortalAdmin(req, res, next) {
  const secret = process.env.ADMIN_PORTAL_TOKEN_SECRET;
  if (!secret || secret.length < 32) return res.status(503).json({ error: 'Admin Portal authentication is not configured on the server.' });
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return res.status(401).json({ error: 'Admin Portal session required.' });
  const expected = Buffer.from(sign(payload));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return res.status(401).json({ error: 'Invalid Admin Portal session.' });
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.aud !== 'seen-admin-portal' || !claims.sub || claims.exp <= Math.floor(Date.now() / 1000)) return res.status(401).json({ error: 'Admin Portal session expired. Please sign in again.' });
    req.portalAdmin = { username: claims.sub };
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid Admin Portal session.' });
  }
}

router.post('/login', (req, res) => {
  const parsed = z.object({ username: z.string().trim().min(1).max(100), password: z.string().min(1).max(200) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter your Admin Portal username and password.' });
  const expectedUsername = process.env.ADMIN_PORTAL_USERNAME;
  const expectedPassword = process.env.ADMIN_PORTAL_PASSWORD;
  const tokenSecret = process.env.ADMIN_PORTAL_TOKEN_SECRET;
  if (!expectedUsername || !expectedPassword || !tokenSecret || tokenSecret.length < 32) return res.status(503).json({ error: 'Admin Portal credentials are not configured in Railway.' });
  const usernameMatch = parsed.data.username === expectedUsername;
  const passwordMatch = parsed.data.password === expectedPassword;
  if (!usernameMatch || !passwordMatch) return res.status(401).json({ error: 'Incorrect Admin Portal username or password.' });
  return res.json({ token: issueToken(expectedUsername), admin: { username: expectedUsername, role: 'admin' } });
});

router.get('/me', requirePortalAdmin, (req, res) => res.json({ admin: { username: req.portalAdmin.username, role: 'admin' } }));

router.get('/overview', requirePortalAdmin, async (_req, res) => {
  const result = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM users) AS total_users,
      (SELECT COUNT(*)::int FROM users WHERE is_active = TRUE) AS active_users,
      (SELECT COUNT(*)::int FROM users WHERE is_active = FALSE) AS disabled_users,
      (SELECT COUNT(*)::int FROM users WHERE created_at >= NOW() - INTERVAL '7 days') AS new_users_7d,
      (SELECT COUNT(*)::int FROM reviews) AS total_reviews,
      (SELECT COUNT(*)::int FROM matches) AS total_matches,
      (SELECT COUNT(*)::int FROM user_memberships WHERE status = 'active') AS active_memberships,
      (SELECT COALESCE(SUM(balance), 0)::bigint FROM point_wallets) AS total_points_in_wallets
  `);
  res.json({ overview: result.rows[0] });
});

router.get('/users', requirePortalAdmin, async (req, res) => {
  const parsed = z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).default(''),
    accountType: z.enum(['all','guest','registered','bot']).default('all')
  }).safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'User list filters are invalid.' });
  const { page, limit, search, accountType } = parsed.data;
  const offset = (page - 1) * limit;
  const filter = `($1 = '' OR u.email ILIKE $2 OR p.display_name ILIKE $2 OR COALESCE(p.username, '') ILIKE $2)
                 AND ($3 = 'all' OR u.account_type = $3)`;
  const result = await pool.query(`SELECT u.id, u.email, u.role, u.account_type, u.is_active, u.email_verified_at, u.created_at, p.display_name, p.username FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${filter} ORDER BY u.created_at DESC LIMIT $4 OFFSET $5`, [search, `%${search}%`, accountType, limit, offset]);
  const count = await pool.query(`SELECT COUNT(*)::int AS total FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${filter}`, [search, `%${search}%`, accountType]);
  res.json({ users: result.rows, pagination: { page, limit, total: count.rows[0].total, pages: Math.ceil(count.rows[0].total / limit) } });
});

router.get('/users/:id/profile', requirePortalAdmin, async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.email,u.role,u.is_active,u.created_at,
            p.username,p.display_name,p.bio,p.age,p.location,p.avatar_url,p.updated_at,
            COALESCE(w.balance,0)::bigint AS points_balance,
            COALESCE(w.lifetime_earned,0)::bigint AS lifetime_points
       FROM users u
       LEFT JOIN profiles p ON p.user_id=u.id
       LEFT JOIN point_wallets w ON w.user_id=u.id
      WHERE u.id=$1`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  return res.json({ memberProfile: result.rows[0] });
});


router.get('/users/:id/message-history', requirePortalAdmin, async (req, res) => {
  const userId = z.string().uuid().safeParse(req.params.id);
  if (!userId.success) return res.status(400).json({ error: 'Member ID is invalid.' });
  const member = await pool.query('SELECT id,email FROM users WHERE id=$1', [userId.data]);
  if (!member.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const conversations = await pool.query(
    `SELECT c.id,c.created_at,c.updated_at,
            CASE WHEN c.user_one_id=$1 THEN c.user_two_id ELSE c.user_one_id END AS other_user_id,
            p.username AS other_username,p.display_name AS other_display_name,
            (SELECT COUNT(*)::int FROM chat_messages m WHERE m.conversation_id=c.id) AS message_count,
            (SELECT m.body FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message,
            (SELECT m.created_at FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message_at
       FROM chat_conversations c
       LEFT JOIN profiles p ON p.user_id=CASE WHEN c.user_one_id=$1 THEN c.user_two_id ELSE c.user_one_id END
      WHERE c.user_one_id=$1 OR c.user_two_id=$1
      ORDER BY c.updated_at DESC`, [userId.data]);
  await pool.query(
    `INSERT INTO admin_audit_logs (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
     VALUES ($1,NULL,$2,NULL,$3::jsonb,$4,$5)`,
    [newId(),'admin.message_history_viewed',JSON.stringify({adminUsername:req.portalAdmin.username,targetUserId:userId.data,targetEmail:member.rows[0].email,conversationCount:conversations.rowCount}),req.ip||null,String(req.get('user-agent')||'').slice(0,500)]
  );
  return res.json({ member_id: userId.data, conversation_count: conversations.rowCount, conversations: conversations.rows });
});

router.get('/conversations/:conversationId/messages', requirePortalAdmin, async (req, res) => {
  const conversationId = z.string().uuid().safeParse(req.params.conversationId);
  if (!conversationId.success) return res.status(400).json({ error: 'Conversation ID is invalid.' });
  const conversation = await pool.query('SELECT id,user_one_id,user_two_id FROM chat_conversations WHERE id=$1',[conversationId.data]);
  if (!conversation.rowCount) return res.status(404).json({ error: 'Conversation not found.' });
  const messages = await pool.query(
    `SELECT m.id,m.sender_id,m.body,m.created_at,m.edited_at,
            p.username AS sender_username,p.display_name AS sender_display_name
       FROM chat_messages m LEFT JOIN profiles p ON p.user_id=m.sender_id
      WHERE m.conversation_id=$1 ORDER BY m.created_at ASC LIMIT 2000`,[conversationId.data]);
  // Log an intentional history open, but not every live refresh poll.
  if (req.query.live !== '1') {
    await pool.query(
      `INSERT INTO admin_audit_logs (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
       VALUES ($1,NULL,$2,NULL,$3::jsonb,$4,$5)`,
      [newId(),'admin.conversation_messages_viewed',JSON.stringify({adminUsername:req.portalAdmin.username,conversationId:conversationId.data,participants:[conversation.rows[0].user_one_id,conversation.rows[0].user_two_id],messageCount:messages.rowCount}),req.ip||null,String(req.get('user-agent')||'').slice(0,500)]
    );
  }
  return res.json({ conversation:conversation.rows[0], messages:messages.rows });
});

router.post('/users/:id/points', requirePortalAdmin, async (req, res) => {
  const parsed = z.object({
    amount: z.number().int().min(1).max(1000000),
    reason: z.string().trim().min(3).max(200)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a whole-number points amount (1–1,000,000) and a reason.' });

  const userResult = await pool.query('SELECT id,email FROM users WHERE id=$1', [req.params.id]);
  if (!userResult.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const target = userResult.rows[0];
  const grantId = newId();
  const result = await withTransaction(async client => {
    const credit = await creditPoints(
      client, target.id, parsed.data.amount, 'admin_grant',
      'Admin points grant: ' + parsed.data.reason,
      'admin-grant:' + grantId,
      { adminUsername: req.portalAdmin.username, reason: parsed.data.reason }
    );
    await client.query(
      `INSERT INTO admin_audit_logs
        (id, actor_user_id, action, target_user_id, metadata, ip_address, user_agent)
       VALUES ($1, NULL, $2, $3, $4::jsonb, $5, $6)`,
      [newId(), 'admin.points_granted', target.id,
        JSON.stringify({ adminUsername: req.portalAdmin.username, amount: parsed.data.amount, reason: parsed.data.reason, newBalance: Number(credit.wallet.balance) }),
        req.ip || null, String(req.get('user-agent') || '').slice(0, 500)]
    );
    return { balance: Number(credit.wallet.balance), amount: parsed.data.amount };
  });
  return res.status(201).json({ member: { id: target.id, email: target.email }, ...result });
});

router.delete('/users/:id', requirePortalAdmin, async (req, res) => {
  const userResult = await pool.query('SELECT id,email,role FROM users WHERE id=$1', [req.params.id]);
  if (!userResult.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const target = userResult.rows[0];
  if (target.role === 'super_admin' || target.role === 'admin') {
    return res.status(403).json({ error: 'Admin-role accounts cannot be deleted from this portal.' });
  }

  await withTransaction(async client => {
    await client.query('DELETE FROM users WHERE id=$1', [target.id]);
    await client.query(
      `INSERT INTO admin_audit_logs
        (id, actor_user_id, action, target_user_id, metadata, ip_address, user_agent)
       VALUES ($1, NULL, $2, NULL, $3::jsonb, $4, $5)`,
      [newId(), 'admin.user_deleted',
        JSON.stringify({ adminUsername: req.portalAdmin.username, deletedUserId: target.id, deletedEmail: target.email }),
        req.ip || null, String(req.get('user-agent') || '').slice(0, 500)]
    );
  });
  return res.json({ deleted: true, user: { id: target.id, email: target.email } });
});

router.get('/audit-logs', requirePortalAdmin, async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const result = await pool.query(`SELECT id, actor_user_id, action, target_user_id, metadata, ip_address, user_agent, created_at FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1`, [limit]);
  res.json({ logs: result.rows });
});

export default router;
