import { pool } from '../db.js';
import { hashSessionToken } from '../security.js';

export async function requireAuth(req, res, next) {
  const authorization = req.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+([A-Za-z0-9_-]{32,})$/i);
  if (!match) {
    return res.status(401).json({ error: 'Sign in to continue.' });
  }

  const tokenHash = hashSessionToken(match[1]);
  try {
    const result = await pool.query(
      `SELECT u.id, u.email, u.email_verified_at, u.role, p.display_name, p.username, p.avatar_url
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         JOIN profiles p ON p.user_id = u.id
        WHERE s.token_hash = $1
          AND s.expires_at > NOW()
          AND u.is_active = TRUE
        LIMIT 1`,
      [tokenHash]
    );
    if (!result.rowCount) {
      return res.status(401).json({ error: 'Your session expired. Please sign in again.' });
    }

    req.user = result.rows[0];
    req.sessionTokenHash = tokenHash;
    // One write a minute is enough; writing on every request slowed the database.
    void pool.query('UPDATE sessions SET last_used_at = NOW() WHERE token_hash = $1 AND last_used_at < NOW() - INTERVAL \'1 minute\'', [tokenHash]).catch(() => {});
    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireAdmin(req, res, next) {
  if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Admin access is required.' });
  }
  return next();
}
