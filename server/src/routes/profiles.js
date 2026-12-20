import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { safePublicProfile } from '../security.js';

const router = Router();
const profileUpdateSchema = z.object({
  username: z.string().trim().regex(/^[a-zA-Z0-9_]{3,24}$/).nullable().optional(),
  displayName: z.string().trim().min(1).max(60).optional(),
  bio: z.string().max(500).optional(),
  age: z.number().int().min(18).max(120).nullable().optional(),
  location: z.string().max(100).optional(),
  avatarUrl: z.string().url().max(2048).or(z.literal('')).optional()
}).strict();

router.get('/:userId', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.userId);
  if (!parsed.success) return res.status(400).json({ error: 'Profile ID is invalid.' });
  const result = await pool.query('SELECT * FROM profiles WHERE user_id=$1', [parsed.data]);
  if (!result.rowCount) return res.status(404).json({ error: 'Member not found.' });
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
    avatarUrl: 'avatar_url'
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
