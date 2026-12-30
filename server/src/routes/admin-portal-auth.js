import { Router } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { creditPoints, debitPoints } from '../points.js';
import { newId } from '../security.js';
import { eraseMemberData, reviewFilesAbout } from '../account-cleanup.js';
import { chatCollection } from '../firebase.js';

const router = Router();
// Renewable 30-day remember-device session; /me rotates it on each successful restore.
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

// Each admin has their own login, kept only in Railway's variables. A login works
// once both its username and its password are set.
function portalLogins() {
  return ['', '_2'].map(suffix => ({
    username: (process.env['ADMIN_PORTAL_USERNAME' + suffix] || '').trim(),
    password: process.env['ADMIN_PORTAL_PASSWORD' + suffix] || ''
  })).filter(login => login.username && login.password);
}

const digest = value => createHash('sha256').update(value).digest();
const sameText = (a, b) => timingSafeEqual(digest(a), digest(b));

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

export function requirePortalAdmin(req, res, next) {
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
    // Removing a login in Railway also ends its open sessions.
    if (!portalLogins().some(login => login.username === claims.sub)) return res.status(401).json({ error: 'This Admin Portal login is no longer active.' });
    req.portalAdmin = { username: claims.sub };
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid Admin Portal session.' });
  }
}

// The portal refreshes open chats every few seconds. Record each chat an admin
// opens, then stay quiet about the refreshes for 15 minutes.
const VIEW_LOG_INTERVAL_MS = 15 * 60 * 1000;
const lastViewLogged = new Map();
export async function logPrivateView(req, action, subjectId, metadata) {
  const key = [req.portalAdmin.username, action, subjectId].join('|');
  const now = Date.now();
  if (now - (lastViewLogged.get(key) || 0) < VIEW_LOG_INTERVAL_MS) return;
  for (const [oldKey, at] of lastViewLogged) if (now - at >= VIEW_LOG_INTERVAL_MS) lastViewLogged.delete(oldKey);
  lastViewLogged.set(key, now);
  try {
    await pool.query(
      `INSERT INTO admin_audit_logs (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
       VALUES ($1,NULL,$2,NULL,$3::jsonb,$4,$5)`,
      [newId(), action, JSON.stringify({ adminUsername: req.portalAdmin.username, ...metadata }),
        req.ip || null, String(req.get('user-agent') || '').slice(0, 500)]
    );
  } catch (error) {
    lastViewLogged.delete(key);
    throw error;
  }
}

router.post('/login', (req, res) => {
  const parsed = z.object({ username: z.string().trim().min(1).max(100), password: z.string().min(1).max(200) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter your Admin Portal username and password.' });
  const logins = portalLogins();
  const tokenSecret = process.env.ADMIN_PORTAL_TOKEN_SECRET;
  if (!logins.length || !tokenSecret || tokenSecret.length < 32) return res.status(503).json({ error: 'Admin Portal credentials are not configured in Railway.' });
  const login = logins.find(item => sameText(parsed.data.username, item.username) && sameText(parsed.data.password, item.password));
  if (!login) return res.status(401).json({ error: 'Incorrect Admin Portal username or password.' });
  return res.json({ token: issueToken(login.username), admin: { username: login.username, role: 'admin' } });
});

router.get('/me', requirePortalAdmin, (req, res) => res.json({
  admin: { username: req.portalAdmin.username, role: 'admin' },
  sessionToken: issueToken(req.portalAdmin.username)
}));

router.get('/overview', requirePortalAdmin, async (_req, res) => {
  const result = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM users) AS total_users,
      (SELECT COUNT(*)::int FROM users WHERE is_active = TRUE) AS active_users,
      (SELECT COUNT(*)::int FROM users WHERE is_active = FALSE) AS disabled_users,
      (SELECT COUNT(*)::int FROM users WHERE created_at >= NOW() - INTERVAL '7 days') AS new_users_7d,
      (SELECT COUNT(*)::int FROM reviews) AS total_reviews,
      (SELECT COUNT(*)::int FROM matches) AS total_matches,
      (SELECT COUNT(*)::int FROM user_memberships WHERE status = 'active' AND (current_period_end IS NULL OR current_period_end > NOW())) AS active_memberships,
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
  const result = await pool.query(`SELECT u.id, u.email, u.role, u.account_type, u.is_active, u.email_verified_at, u.created_at, p.display_name, p.username,
      m.plan AS membership_plan, COALESCE(m.status,'inactive') AS membership_status,
      m.current_period_start, m.current_period_end,
      COALESCE(m.status='active' AND (m.current_period_end IS NULL OR m.current_period_end>NOW()), FALSE) AS membership_active
      FROM users u LEFT JOIN profiles p ON p.user_id = u.id
      LEFT JOIN user_memberships m ON m.user_id=u.id
      WHERE ${filter} ORDER BY u.created_at DESC LIMIT $4 OFFSET $5`, [search, `%${search}%`, accountType, limit, offset]);
  const count = await pool.query(`SELECT COUNT(*)::int AS total FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${filter}`, [search, `%${search}%`, accountType]);
  res.json({ users: result.rows, pagination: { page, limit, total: count.rows[0].total, pages: Math.ceil(count.rows[0].total / limit) } });
});

router.get('/users/:id/profile', requirePortalAdmin, async (req, res) => {
  const result = await pool.query(
    `SELECT u.id,u.email,u.role,u.is_active,u.created_at,
            p.username,p.display_name,p.bio,${AGE_SQL} AS age,p.location,p.avatar_url,p.updated_at,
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
  const snap = await chatCollection.where('participants','array-contains',userId.data).get();
  const conversations = await Promise.all(snap.docs.map(async doc => {
    const data=doc.data(), otherId=(data.participants||[]).find(id=>id!==userId.data);
    const profile=await pool.query('SELECT username,display_name FROM profiles WHERE user_id=$1',[otherId]);
    // Only the newest message and a count are needed here, not the whole chat.
    const messages=chatCollection.doc(doc.id).collection('messages');
    const [newest,counted]=await Promise.all([messages.orderBy('created_at','desc').limit(1).get(),messages.count().get()]);
    const latest=newest.docs[0]?.data();
    return {id:doc.id,created_at:data.created_at?.toDate?.().toISOString()||data.created_at,
      updated_at:data.updated_at?.toDate?.().toISOString()||data.updated_at,other_user_id:otherId,
      other_username:profile.rows[0]?.username||'',other_display_name:profile.rows[0]?.display_name||'',
      message_count:counted.data().count,latest_message:latest?.body||null,latest_message_at:latest?.created_at?.toDate?.().toISOString()||latest?.created_at||null};
  }));
  conversations.sort((a,b)=>new Date(b.updated_at)-new Date(a.updated_at));
  await logPrivateView(req,'admin.message_history_viewed',userId.data,{targetUserId:userId.data,targetEmail:member.rows[0].email,conversationCount:conversations.length});
  return res.json({ member_id:userId.data,conversation_count:conversations.length,conversations });
});

router.get('/conversations/:conversationId/messages', requirePortalAdmin, async (req, res) => {
  const conversationId = z.string().uuid().safeParse(req.params.conversationId);
  if (!conversationId.success) return res.status(400).json({ error: 'Conversation ID is invalid.' });
  const ref=chatCollection.doc(conversationId.data),conversation=await ref.get();
  if(!conversation.exists) return res.status(404).json({error:'Conversation not found.'});
  const data=conversation.data();
  const messagesSnap=await ref.collection('messages').orderBy('created_at','desc').limit(2000).get();
  const messages=messagesSnap.docs.reverse().map(d=>{
    const m=d.data();return {...m,created_at:m.created_at?.toDate?.().toISOString()||m.created_at,
      edited_at:m.edited_at?.toDate?.().toISOString()||m.edited_at||null};
  });
  await logPrivateView(req,'admin.conversation_messages_viewed',conversationId.data,{conversationId:conversationId.data,participants:data.participants||[],messageCount:messages.length});
  return res.json({conversation:{id:conversationId.data,participants:data.participants||[]},messages});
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
    const walletCheck = await client.query(
      'SELECT balance FROM point_wallets WHERE user_id=$1 FOR UPDATE',
      [target.id]
    );
    const transactionCheck = await client.query(
      'SELECT id,amount,category,description,created_at FROM point_transactions WHERE user_id=$1 AND idempotency_key=$2',
      [target.id, 'admin-grant:' + grantId]
    );
    if (!credit.credited || !transactionCheck.rowCount) {
      throw new Error('Points grant was not recorded; transaction rolled back.');
    }
    const balance = Number(walletCheck.rows[0].balance);
    await client.query(
      `INSERT INTO admin_audit_logs
        (id, actor_user_id, action, target_user_id, metadata, ip_address, user_agent)
       VALUES ($1, NULL, $2, $3, $4::jsonb, $5, $6)`,
      [newId(), 'admin.points_granted', target.id,
        JSON.stringify({ adminUsername: req.portalAdmin.username, amount: parsed.data.amount, reason: parsed.data.reason, newBalance: balance, transactionId: transactionCheck.rows[0].id }),
        req.ip || null, String(req.get('user-agent') || '').slice(0, 500)]
    );
    return { balance, amount: parsed.data.amount, transaction: transactionCheck.rows[0] };
  });
  return res.status(201).json({ member: { id: target.id, email: target.email }, ...result });
});


router.post('/users/:id/points/revoke', requirePortalAdmin, async (req, res) => {
  const parsed = z.object({
    amount: z.number().int().min(1).max(1000000),
    reason: z.string().trim().min(3).max(200),
    requestId: z.string().uuid()
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a whole-number points amount, a reason, and a valid request ID.' });

  const userResult = await pool.query('SELECT id,email FROM users WHERE id=$1', [req.params.id]);
  if (!userResult.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const target = userResult.rows[0];
  const idempotencyKey = 'admin-revoke:' + parsed.data.requestId;

  const result = await withTransaction(async client => {
    const debit = await debitPoints(
      client, target.id, parsed.data.amount, 'admin_revoke',
      'Admin points removal: ' + parsed.data.reason,
      idempotencyKey,
      { adminUsername: req.portalAdmin.username, reason: parsed.data.reason, requestId: parsed.data.requestId }
    );
    if (debit.insufficient) {
      return { insufficient: true, balance: Number(debit.wallet.balance) };
    }

    const transactionCheck = await client.query(
      'SELECT id,amount,category,description,created_at FROM point_transactions WHERE user_id=$1 AND idempotency_key=$2',
      [target.id, idempotencyKey]
    );
    if (!transactionCheck.rowCount || Number(transactionCheck.rows[0].amount) !== -parsed.data.amount) {
      throw new Error('Points removal was not recorded; transaction rolled back.');
    }

    const balance = Number(debit.wallet.balance);
    const duplicate = !debit.debited;
    if (!duplicate) {
      await client.query(
        `INSERT INTO admin_audit_logs
          (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
         VALUES ($1,NULL,$2,$3,$4::jsonb,$5,$6)`,
        [newId(), 'admin.points_revoked', target.id,
          JSON.stringify({ adminUsername: req.portalAdmin.username, amount: parsed.data.amount, reason: parsed.data.reason, newBalance: balance, transactionId: transactionCheck.rows[0].id, requestId: parsed.data.requestId }),
          req.ip || null, String(req.get('user-agent') || '').slice(0, 500)]
      );
    }
    return {
      duplicate,
      balance,
      amount: parsed.data.amount,
      transaction: transactionCheck.rows[0]
    };
  });

  if (result.insufficient) {
    return res.status(409).json({
      error: 'This member only has ' + result.balance.toLocaleString() + ' points available. No points were removed.',
      balance: result.balance,
      availableBalance: result.balance
    });
  }
  return res.status(result.duplicate ? 200 : 201).json({
    member: { id: target.id, email: target.email },
    ...result
  });
});

router.get('/memberships', requirePortalAdmin, async (_req, res) => {
  const result = await pool.query(`
    SELECT u.id AS user_id,u.email,p.display_name,p.username,
           COALESCE(m.plan,'free') AS plan,
           COALESCE(m.status,'inactive') AS status,
           m.current_period_start,m.current_period_end,
           (m.status='active' AND (m.current_period_end IS NULL OR m.current_period_end>NOW())) AS active
      FROM users u
      LEFT JOIN profiles p ON p.user_id=u.id
      LEFT JOIN user_memberships m ON m.user_id=u.id
     WHERE u.account_type <> 'bot'
     ORDER BY u.created_at DESC
     LIMIT 500
  `);
  return res.json({ memberships: result.rows });
});

router.patch('/users/:id/membership', requirePortalAdmin, async (req, res) => {
  const parsed = z.object({
    plan: z.enum(['plus','ultra']),
    status: z.enum(['active','inactive']).default('active'),
    durationDays: z.number().int().min(1).max(3650).nullable().default(30),
    reason: z.string().trim().min(3).max(200).default('Admin membership update')
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose Plus or Ultra, a valid duration, and a reason.' });

  const userResult = await pool.query('SELECT id,email FROM users WHERE id=$1', [req.params.id]);
  if (!userResult.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const target = userResult.rows[0];
  const { plan,status,reason,durationDays } = parsed.data;

  const result = await withTransaction(async client => {
    const membershipUpdate = status === 'active'
      ? await client.query(`
          INSERT INTO user_memberships
            (user_id,plan,status,billing_provider,billing_customer_id,billing_subscription_id,current_period_start,current_period_end,updated_at)
          VALUES ($1,$2,'active','admin_grant',NULL,NULL,NOW(),
                  CASE WHEN $3::int IS NULL THEN NULL ELSE NOW()+($3::int * INTERVAL '1 day') END,NOW())
          ON CONFLICT (user_id) DO UPDATE SET plan=EXCLUDED.plan,status='active',
            billing_provider='admin_grant',billing_customer_id=NULL,billing_subscription_id=NULL,
            current_period_start=NOW(),current_period_end=EXCLUDED.current_period_end,updated_at=NOW()
          RETURNING plan,status,current_period_start,current_period_end,
                    (status='active' AND (current_period_end IS NULL OR current_period_end>NOW())) AS active
        `, [target.id,plan,durationDays])
      : await client.query(`
          INSERT INTO user_memberships
            (user_id,plan,status,billing_provider,billing_customer_id,billing_subscription_id,current_period_start,current_period_end,updated_at)
          VALUES ($1,$2,'inactive',NULL,NULL,NULL,NULL,NOW(),NOW())
          ON CONFLICT (user_id) DO UPDATE SET plan=EXCLUDED.plan,status='inactive',
            billing_provider=NULL,billing_customer_id=NULL,billing_subscription_id=NULL,
            current_period_end=NOW(),updated_at=NOW()
          RETURNING plan,status,current_period_start,current_period_end,FALSE AS active
        `, [target.id,plan]);

    const membership = membershipUpdate.rows[0];
    await client.query(
      `INSERT INTO admin_audit_logs
        (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
       VALUES ($1,NULL,$2,$3,$4::jsonb,$5,$6)`,
      [newId(),'admin.membership_updated',target.id,
       JSON.stringify({adminUsername:req.portalAdmin.username,plan,status,reason,durationDays,expiresAt:membership.current_period_end,active:Boolean(membership.active)}),
       req.ip||null,String(req.get('user-agent')||'').slice(0,500)]
    );
    return membership;
  });
  return res.json({ member:{id:target.id,email:target.email}, membership:result });
});

router.post('/users/:id/membership/revoke', requirePortalAdmin, async (req, res) => {
  const parsed = z.object({
    reason: z.string().trim().min(3).max(200).default('Admin membership revoked')
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a reason of at least 3 characters.' });

  const userResult = await pool.query('SELECT id,email FROM users WHERE id=$1', [req.params.id]);
  if (!userResult.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const target = userResult.rows[0];

  const membership = await withTransaction(async client => {
    const result = await client.query(`
      INSERT INTO user_memberships
        (user_id,plan,status,billing_provider,billing_customer_id,billing_subscription_id,current_period_start,current_period_end,updated_at)
      VALUES ($1,'plus','inactive',NULL,NULL,NULL,NOW(),NOW(),NOW())
      ON CONFLICT (user_id) DO UPDATE SET status='inactive',
        billing_provider=NULL,billing_customer_id=NULL,billing_subscription_id=NULL,
        current_period_end=NOW(),updated_at=NOW()
      RETURNING plan,status,current_period_start,current_period_end,FALSE AS active
    `, [target.id]);
    const row = result.rows[0];
    await client.query(
      `INSERT INTO admin_audit_logs
        (id,actor_user_id,action,target_user_id,metadata,ip_address,user_agent)
       VALUES ($1,NULL,$2,$3,$4::jsonb,$5,$6)`,
      [newId(),'admin.membership_revoked',target.id,
       JSON.stringify({adminUsername:req.portalAdmin.username,plan:row.plan,reason:parsed.data.reason,revokedAt:row.current_period_end}),
       req.ip||null,String(req.get('user-agent')||'').slice(0,500)]
    );
    return row;
  });

  return res.json({ member:{id:target.id,email:target.email}, membership });
});

router.delete('/users/:id', requirePortalAdmin, async (req, res) => {
  const userResult = await pool.query('SELECT id,email,role FROM users WHERE id=$1', [req.params.id]);
  if (!userResult.rowCount) return res.status(404).json({ error: 'Member account not found.' });
  const target = userResult.rows[0];
  if (target.role === 'super_admin' || target.role === 'admin') {
    return res.status(403).json({ error: 'Admin-role accounts cannot be deleted from this portal.' });
  }

  const reviewFiles = await reviewFilesAbout(target.id);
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
  await eraseMemberData(target.id, reviewFiles);
  return res.json({ deleted: true, user: { id: target.id, email: target.email } });
});

router.get('/audit-logs', requirePortalAdmin, async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const result = await pool.query(`SELECT id, actor_user_id, action, target_user_id, metadata, ip_address, user_agent, created_at FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1`, [limit]);
  res.json({ logs: result.rows });
});

export default router;
