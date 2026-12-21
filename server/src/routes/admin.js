import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { newId } from '../security.js';

const router = Router();
router.use(requireAuth, requireAdmin);

async function audit(req, action, metadata = {}) {
  await pool.query(
    `INSERT INTO admin_audit_logs
      (id, actor_user_id, action, metadata, ip_address, user_agent)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [newId(), req.user.id, action, JSON.stringify(metadata), req.ip || null,
      String(req.get('user-agent') || '').slice(0, 500)]
  );
}

router.get('/me', async (req, res) => res.json({
  admin: { id: req.user.id, email: req.user.email, displayName: req.user.display_name, role: req.user.role }
}));

router.get('/overview', async (req, res) => {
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
  await audit(req, 'admin.view_overview');
  return res.json({ overview: result.rows[0] });
});

router.get('/users', async (req, res) => {
  const parsed = z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().trim().max(100).default('')
  }).safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'User list filters are invalid.' });
  const { page, limit, search } = parsed.data;
  const offset = (page - 1) * limit;
  const filter = `($1 = '' OR u.email ILIKE $2 OR p.display_name ILIKE $2 OR COALESCE(p.username, '') ILIKE $2)`;
  const result = await pool.query(
    `SELECT u.id, u.email, u.role, u.is_active, u.email_verified_at, u.created_at,
            p.display_name, p.username
       FROM users u LEFT JOIN profiles p ON p.user_id = u.id
      WHERE ${filter} ORDER BY u.created_at DESC LIMIT $3 OFFSET $4`,
    [search, `%${search}%`, limit, offset]
  );
  const count = await pool.query(
    `SELECT COUNT(*)::int AS total FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${filter}`,
    [search, `%${search}%`]
  );
  await audit(req, 'admin.list_users', { page, limit, search: Boolean(search) });
  return res.json({ users: result.rows, pagination: { page, limit, total: count.rows[0].total, pages: Math.ceil(count.rows[0].total / limit) } });
});

router.get('/audit-logs', async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const result = await pool.query(
    `SELECT id, actor_user_id, action, target_user_id, metadata, ip_address, user_agent, created_at
       FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1`, [limit]
  );
  await audit(req, 'admin.view_audit_logs', { limit });
  return res.json({ logs: result.rows });
});

export default router;
