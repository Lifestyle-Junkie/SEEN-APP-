import { Router } from 'express';
import { z } from 'zod';
import { AGE_SQL, pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { signedProfilePhotos } from './profiles.js';

const router = Router();
router.use(requireAuth);

const PAGE_SIZE = 40;
const ONLINE_WINDOW_SECONDS = 75;
// Members who have not opened Nearby for this long drop off the list.
const LOCATION_MAX_AGE_DAYS = 30;
const MILES_PER_DEGREE = 69;

// About 1.4 miles. Members' exact positions are never saved or sent to anyone.
const roundCoordinate = value => Math.round(value * 50) / 50;

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180)
}).strict();
const querySchema = z.object({
  radius: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10000).default(0)
});

router.post('/location', async (req, res) => {
  const parsed = locationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Your location could not be read.' });
  await pool.query(
    `INSERT INTO member_locations (user_id,latitude,longitude) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE
     SET latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,updated_at=NOW()`,
    [req.user.id, roundCoordinate(parsed.data.latitude), roundCoordinate(parsed.data.longitude)]
  );
  return res.json({ sharing: true });
});

router.delete('/location', async (req, res) => {
  await pool.query('DELETE FROM member_locations WHERE user_id=$1', [req.user.id]);
  return res.json({ sharing: false });
});

// Only members who share their own area can see who is nearby.
router.get('/', async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a distance between 1 and 100 miles.' });
  const { radius, offset } = parsed.data;

  const mine = await pool.query(
    'SELECT latitude,longitude FROM member_locations WHERE user_id=$1',
    [req.user.id]
  );
  if (!mine.rowCount) return res.json({ sharing: false, total: 0, members: [] });
  const { latitude, longitude } = mine.rows[0];

  const result = await pool.query(
    `SELECT *,COUNT(*) OVER()::int AS total FROM (
       SELECT p.user_id,p.username,p.display_name,p.location,p.avatar_url,${AGE_SQL} AS age,
              3958.8*2*ASIN(SQRT(LEAST(1,
                POWER(SIN(RADIANS(l.latitude-$2::float8)/2),2)
                +COS(RADIANS($2::float8))*COS(RADIANS(l.latitude))
                 *POWER(SIN(RADIANS(l.longitude-$3::float8)/2),2)
              ))) AS miles,
              EXISTS (
                SELECT 1 FROM sessions s
                 WHERE s.user_id=u.id AND s.expires_at>NOW()
                   AND s.last_presence_at>=NOW()-($6::int * INTERVAL '1 second')
              ) AS online
         FROM member_locations l
         JOIN users u ON u.id=l.user_id
                     AND u.is_active=TRUE
                     AND u.account_type='registered'
                     AND u.email_verified_at IS NOT NULL
         JOIN profiles p ON p.user_id=l.user_id
        WHERE l.user_id<>$1
          AND l.updated_at>NOW()-($7::int * INTERVAL '1 day')
          AND l.latitude BETWEEN $2::float8-$4::float8/${MILES_PER_DEGREE}-0.1
                             AND $2::float8+$4::float8/${MILES_PER_DEGREE}+0.1
          AND ${AGE_SQL}>=18
          AND NOT EXISTS (
            SELECT 1 FROM matches m
             WHERE m.status IN ('blocked','rejected')
               AND ((m.initiator_id=$1 AND m.recipient_id=l.user_id)
                 OR (m.recipient_id=$1 AND m.initiator_id=l.user_id))
          )
     ) nearby
      WHERE miles<=$4::float8
      ORDER BY miles,user_id
      LIMIT ${PAGE_SIZE} OFFSET $5`,
    [req.user.id, latitude, longitude, radius, offset, ONLINE_WINDOW_SECONDS, LOCATION_MAX_AGE_DAYS]
  );

  let galleries = new Map();
  try {
    galleries = await signedProfilePhotos(result.rows.map(row => row.user_id));
  } catch (error) {
    console.warn('Could not sign nearby member photos.', error);
  }
  return res.json({
    sharing: true,
    total: result.rows[0]?.total || 0,
    members: result.rows.map(row => ({
      id: row.user_id,
      displayName: row.display_name,
      username: row.username,
      age: row.age == null ? null : Number(row.age),
      location: row.location,
      avatarUrl: galleries.get(row.user_id)?.[0]?.url || row.avatar_url || '',
      online: row.online,
      distanceMiles: Math.max(1, Math.round(row.miles))
    }))
  });
});

export default router;
