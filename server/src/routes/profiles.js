import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId, safePublicProfile } from '../security.js';
import { debitPoints, ensureWallet } from '../points.js';

const router = Router();
const profileUpdateSchema = z.object({
  username: z.string().trim().regex(/^[a-zA-Z0-9_]{3,24}$/).nullable().optional(),
  displayName: z.string().trim().min(1).max(60).optional(),
  bio: z.string().max(500).optional(),
  age: z.number().int().min(18).max(120).nullable().optional(),
  location: z.string().max(100).optional(),
  avatarUrl: z.string().url().max(2048).or(z.literal('')).optional(),
  interests: z.array(z.string().trim().min(1).max(32)).max(20).optional()
}).strict();

router.get('/', requireAuth, async (req, res) => {
  const search = String(req.query.search || '').trim().slice(0, 80);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 40));
  const result = await pool.query(
    `SELECT p.user_id,p.username,p.display_name,p.bio,
            COALESCE(p.age,EXTRACT(YEAR FROM AGE(CURRENT_DATE,u.date_of_birth))::int) AS age,
            p.location,p.avatar_url,p.created_at,
            review_stats.rating_average,review_stats.review_count
       FROM profiles p
       JOIN users u ON u.id=p.user_id
                   AND u.is_active=TRUE
                   AND u.account_type='registered'
                   AND u.email_verified_at IS NOT NULL
       LEFT JOIN LATERAL (
         SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
           FROM reviews r WHERE r.subject_user_id=p.user_id
       ) review_stats ON TRUE
      WHERE p.user_id <> $1
        AND COALESCE(p.age,EXTRACT(YEAR FROM AGE(CURRENT_DATE,u.date_of_birth))::int) >= 18
        AND ($2='' OR p.display_name ILIKE $3 OR COALESCE(p.username,'') ILIKE $3)
        AND NOT EXISTS (
          SELECT 1 FROM point_discovery_actions a
           WHERE a.user_id=$1
             AND a.profile_id=p.user_id::text
             AND a.reversed_at IS NULL
        )
      ORDER BY random()
      LIMIT $4`,
    [req.user.id, search, `%${search}%`, limit]
  );
  return res.json({
    profiles: result.rows.map(row => ({
      id: row.user_id,
      username: row.username,
      displayName: row.display_name,
      bio: row.bio,
      age: row.age == null ? null : Number(row.age),
      location: row.location,
      avatarUrl: row.avatar_url,
      createdAt: row.created_at,
      ratingAverage: row.rating_average == null ? null : Number(row.rating_average),
      reviewCount: Number(row.review_count || 0)
    }))
  });
});

router.get('/me', requireAuth, async (req, res) => {
  const result = await pool.query(`
    SELECT p.*,review_stats.rating_average,review_stats.review_count
      FROM profiles p
      LEFT JOIN LATERAL (
        SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
          FROM reviews r WHERE r.subject_user_id=p.user_id
      ) review_stats ON TRUE
     WHERE p.user_id=$1
  `, [req.user.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'Profile not found.' });
  return res.json({ profile: safePublicProfile(result.rows[0]) });
});

router.get('/me/views', requireAuth, async (req,res) => {
  const result = await withTransaction(async client => {
    const wallet = await ensureWallet(client,req.user.id);
    const count = await client.query(
      `SELECT COUNT(*)::int AS total
         FROM profile_views v
         JOIN users u ON u.id=v.viewer_id AND u.is_active=TRUE
        WHERE v.profile_id=$1`,
      [req.user.id]
    );
    const rows = await client.query(
      `SELECT v.id,v.viewed_at,v.revealed_at,
              p.display_name,p.username,p.age,p.location,p.avatar_url
         FROM profile_views v
         JOIN profiles p ON p.user_id=v.viewer_id
         JOIN users u ON u.id=v.viewer_id AND u.is_active=TRUE
        WHERE v.profile_id=$1
        ORDER BY v.viewed_at DESC
        LIMIT 100`,
      [req.user.id]
    );
    return {
      balance:Number(wallet.balance),
      total:Number(count.rows[0].total),
      viewers:rows.rows.map(row => ({
        id:row.id,
        viewedAt:row.viewed_at,
        revealed:Boolean(row.revealed_at),
        displayName:row.revealed_at ? row.display_name : null,
        username:row.revealed_at ? row.username : null,
        age:row.revealed_at ? row.age : null,
        location:row.revealed_at ? row.location : null,
        avatarUrl:row.revealed_at ? row.avatar_url : null
      }))
    };
  });
  return res.json(result);
});

router.post('/me/views/:viewId/reveal', requireAuth, async (req,res) => {
  const parsed = z.string().uuid().safeParse(req.params.viewId);
  if (!parsed.success) return res.status(400).json({error:'Viewer record is invalid.'});
  const result = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    const found = await client.query(
      `SELECT v.id,v.viewed_at,v.revealed_at,
              p.display_name,p.username,p.age,p.location,p.avatar_url
         FROM profile_views v
         JOIN profiles p ON p.user_id=v.viewer_id
         JOIN users u ON u.id=v.viewer_id AND u.is_active=TRUE
        WHERE v.id=$1 AND v.profile_id=$2
        FOR UPDATE OF v`,
      [parsed.data,req.user.id]
    );
    if (!found.rowCount) return {notFound:true};
    const row=found.rows[0];
    let balance;
    if (!row.revealed_at) {
      const debit=await debitPoints(
        client,req.user.id,25,'profile_view_reveal',
        'Revealed a profile viewer','profile-view-reveal:'+row.id,
        {viewId:row.id}
      );
      if (debit.insufficient) return {insufficient:true,balance:Number(debit.wallet.balance)};
      await client.query('UPDATE profile_views SET revealed_at=NOW(),points_spent=25 WHERE id=$1',[row.id]);
      balance=Number(debit.wallet.balance);
    } else {
      const wallet=await client.query('SELECT balance FROM point_wallets WHERE user_id=$1',[req.user.id]);
      balance=Number(wallet.rows[0]?.balance||0);
    }
    return {
      revealed:true,
      balance,
      viewer:{
        id:row.id,displayName:row.display_name,username:row.username,
        age:row.age,location:row.location,avatarUrl:row.avatar_url,
        viewedAt:row.viewed_at
      }
    };
  });
  if(result.notFound) return res.status(404).json({error:'That profile viewer could not be found.'});
  if(result.insufficient) return res.status(402).json({error:'You need 25 points to reveal this viewer.',balance:result.balance});
  return res.json(result);
});

router.get('/:userId', requireAuth, async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.userId);
  if (!parsed.success) return res.status(400).json({ error: 'Profile ID is invalid.' });
  const result = await pool.query(
    `SELECT p.*,review_stats.rating_average,review_stats.review_count
       FROM profiles p
       JOIN users u ON u.id=p.user_id AND u.is_active=TRUE
       LEFT JOIN LATERAL (
         SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
           FROM reviews r WHERE r.subject_user_id=p.user_id
       ) review_stats ON TRUE
      WHERE p.user_id=$1`,
    [parsed.data]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Member not found.' });
  if (req.user.id !== parsed.data) {
    await pool.query(
      `INSERT INTO profile_views (id,profile_id,viewer_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (profile_id,viewer_id) DO UPDATE
       SET viewed_at=NOW()
       WHERE profile_views.viewed_at < NOW()-INTERVAL '24 hours'`,
      [newId(),parsed.data,req.user.id]
    );
  }
  return res.json({ profile: safePublicProfile(result.rows[0]) });
});

router.patch('/me', requireAuth, async (req, res) => {
  const parsed = profileUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Profile details are invalid.', details: parsed.error.issues });

  const columns = {
    username: 'username',
    displayName: 'display_name',
    bio: 'bio',
    age: 'age',
    location: 'location',
    avatarUrl: 'avatar_url',
    interests: 'interests'
  };
  const entries = Object.entries(parsed.data);
  if (!entries.length) return res.status(400).json({ error: 'There are no profile changes to save.' });

  const values = [req.user.id];
  const assignments = entries.map(([key, value]) => {
    values.push(value);
    return `${columns[key]}=$${values.length}`;
  });
  assignments.push('updated_at=NOW()');

  try {
    const result = await pool.query(
      `UPDATE profiles SET ${assignments.join(', ')} WHERE user_id=$1 RETURNING *`,
      values
    );
    return res.json({ profile: safePublicProfile(result.rows[0]) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already taken.' });
    throw error;
  }
});

export default router;
