import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { hashPassword, hashSessionToken, newId, newSessionToken, safePublicProfile, verifyPassword } from '../security.js';

const router = Router();
const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(128),
  displayName: z.string().trim().min(1).max(60),
  dateOfBirth: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/),
  ageConfirmed: z.literal(true)
}).strict();
const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128)
}).strict();

async function issueSession(userId) {
  const token = newSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await pool.query(
    'INSERT INTO sessions (id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,$4)',
    [newId(), userId, tokenHash, expiresAt]
  );
  return { token, expiresAt: expiresAt.toISOString() };
}

router.post('/guest', async (req, res) => {
  const parsed = z.object({ guestId: z.string().uuid() }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Guest session identifier is invalid.' });
  const guestId = parsed.data.guestId;
  const email = 'guest-' + guestId + '@guest.seen.invalid';
  const displayName = 'Guest account';
  const username = 'guest_' + guestId.replace(/-/g, '').slice(0, 12);
  const passwordHash = await hashPassword(randomBytes(32).toString('base64url'));
  const userId = newId();
  let savedUserId = userId;
  await withTransaction(async client => {
    await client.query(
      `INSERT INTO users (id,email,password_hash,account_type,guest_key)
       VALUES ($1,$2,$3,'guest',$4)
       ON CONFLICT (guest_key) WHERE guest_key IS NOT NULL DO NOTHING`,
      [userId,email,passwordHash,guestId]
    );
    const saved = await client.query('SELECT id FROM users WHERE guest_key=$1',[guestId]);
    if (!saved.rowCount) throw new Error('Guest account was not saved.');
    savedUserId = saved.rows[0].id;
    await client.query(
      `INSERT INTO profiles (user_id,username,display_name)
       VALUES ($1,$2,$3) ON CONFLICT (user_id) DO NOTHING`,
      [savedUserId,username,displayName]
    );
  });
  const session = await issueSession(savedUserId);
  const profile = await pool.query('SELECT * FROM profiles WHERE user_id=$1',[savedUserId]);
  return res.status(200).json({
    persisted: true,
    accountType: 'guest',
    token: session.token,
    expiresAt: session.expiresAt,
    user: safePublicProfile(profile.rows[0])
  });
});

router.post('/register', async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Enter a valid email, a display name, and a password with at least 12 characters.', details: parsed.error.issues });
  }
  const dateOfBirth = new Date(parsed.data.dateOfBirth + 'T00:00:00.000Z');
  if (!Number.isFinite(dateOfBirth.getTime()) || dateOfBirth.toISOString().slice(0,10) !== parsed.data.dateOfBirth || dateOfBirth > new Date()) return res.status(400).json({ error: 'Enter a valid date of birth.' });
  const today = new Date(); let age = today.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  if (today.getUTCMonth() < dateOfBirth.getUTCMonth() || (today.getUTCMonth() === dateOfBirth.getUTCMonth() && today.getUTCDate() < dateOfBirth.getUTCDate())) age--;
  if (age < 18) return res.status(403).json({ error: 'SEEN is 18+ only. You must be at least 18 to register.' });
  const email = parsed.data.email.toLowerCase();
  const passwordHash = await hashPassword(parsed.data.password);
  const userId = newId();
  const displayName = parsed.data.displayName;
  try {
    await withTransaction(async client => {
      await client.query(
        'INSERT INTO users (id,email,password_hash,date_of_birth) VALUES ($1,$2,$3,$4)',
        [userId, email, passwordHash, parsed.data.dateOfBirth]
      );
      const usernameBase = displayName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 15) || 'user';
      const username = usernameBase + '_' + userId.replace(/-/g, '').slice(0, 8);
      await client.query(
        'INSERT INTO profiles (user_id,username,display_name) VALUES ($1,$2,$3)',
        [userId, username, displayName]
      );
    });
    const session = await issueSession(userId);
    const result = await pool.query('SELECT * FROM profiles WHERE user_id=$1', [userId]);
    return res.status(201).json({ token: session.token, expiresAt: session.expiresAt, user: safePublicProfile(result.rows[0]) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'An account with that email already exists.' });
    throw error;
  }
});

router.post('/login', async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid email and password.' });

  const result = await pool.query(
    'SELECT id,password_hash,is_active FROM users WHERE email=$1 LIMIT 1',
    [parsed.data.email.toLowerCase()]
  );
  const account = result.rows[0];
  const passwordMatches = account ? await verifyPassword(parsed.data.password, account.password_hash) : false;
  if (!account || !account.is_active || !passwordMatches) {
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }

  const session = await issueSession(account.id);
  const profile = await pool.query('SELECT * FROM profiles WHERE user_id=$1', [account.id]);
  return res.json({ token: session.token, expiresAt: session.expiresAt, user: safePublicProfile(profile.rows[0]) });
});

router.get('/me', requireAuth, async (req, res) => {
  const result = await pool.query('SELECT * FROM profiles WHERE user_id=$1', [req.user.id]);
  return res.json({ user: safePublicProfile(result.rows[0]), email: req.user.email, emailVerified: Boolean(req.user.email_verified_at) });
});

router.post('/logout', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM sessions WHERE token_hash=$1', [req.sessionTokenHash]);
  return res.json({ success: true });
});

export default router;
