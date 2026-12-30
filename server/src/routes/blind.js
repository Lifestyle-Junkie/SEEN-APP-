import { Router } from 'express';
import { z } from 'zod';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { notBlockedSql } from '../blocks.js';
import { notifyMember } from '../live.js';
import { FINAL_STAGE, STAGE_WIDTHS, milesSql, revealProgress, roundCoordinate } from '../blind.js';

const router = Router();
router.use(requireAuth);

const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

const QUEUE_HOURS = 48;
const REMATCH_DAYS = 7;
const REPORTS_TO_PAUSE = 3;
const PAIRING_LOCK = 7214001;

const PAUSED_SQL = `(SELECT COUNT(DISTINCT r.reporter_id) FROM blind_reports r WHERE r.reported_id=u.id)>=${REPORTS_TO_PAUSE}`;
const HAS_PHOTO_SQL = 'EXISTS (SELECT 1 FROM profile_photos ph WHERE ph.user_id=u.id)';
const ELIGIBLE_SQL = `u.is_active=TRUE AND u.account_type='registered' AND u.email_verified_at IS NOT NULL
  AND COALESCE(${AGE_SQL},0)>=18 AND ${HAS_PHOTO_SQL} AND NOT ${PAUSED_SQL}`;

// Adds "which side am I" so the rest of the code never mixes the two people up.
function asSide(row, userId) {
  if (!row) return null;
  const isOne = row.user_one_id === userId;
  return {
    ...row,
    side: isOne ? 'one' : 'two',
    otherId: isOne ? row.user_two_id : row.user_one_id,
    iKeep: isOne ? row.one_keeps : row.two_keeps,
    theyKeep: isOne ? row.two_keeps : row.one_keeps,
    readSeq: Number(isOne ? row.one_read_seq : row.two_read_seq)
  };
}

async function activeChat(db, userId, lock = false) {
  const result = await db.query(
    `SELECT c.* FROM blind_chats c
      WHERE c.status='active' AND (c.user_one_id=$1 OR c.user_two_id=$1)
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id IN (c.user_one_id,c.user_two_id) AND u.is_active=FALSE)
      ORDER BY c.created_at DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [userId]
  );
  return asSide(result.rows[0], userId);
}

async function chatById(db, chatId, userId, lock = false) {
  const result = await db.query(
    `SELECT * FROM blind_chats WHERE id=$1 AND (user_one_id=$2 OR user_two_id=$2) ${lock ? 'FOR UPDATE' : ''}`,
    [chatId, userId]
  );
  return asSide(result.rows[0], userId);
}

async function progressOf(db, chat, userId) {
  const result = await db.query(
    `SELECT COUNT(*) FILTER (WHERE sender_id=$2)::int AS mine,
            COUNT(*) FILTER (WHERE sender_id<>$2)::int AS theirs
       FROM blind_messages WHERE chat_id=$1`,
    [chat.id, userId]
  );
  return revealProgress(result.rows[0].mine, result.rows[0].theirs);
}

// Never sends the other member's ID, name or photo link before the reveal.
async function presentChat(chat, userId, after) {
  const [progress, messages, person, apart] = await Promise.all([
    progressOf(pool, chat, userId),
    pool.query(
      `SELECT * FROM (
         SELECT seq,id,body,created_at,sender_id=$2 AS mine FROM blind_messages
          WHERE chat_id=$1 AND seq>$3 ORDER BY seq DESC LIMIT 300
       ) latest ORDER BY seq`,
      [chat.id, userId, after]
    ),
    pool.query(
      `SELECT p.display_name,p.interests,${AGE_SQL} AS age
         FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1`,
      [chat.otherId]
    ),
    // Only exists when both people share their location.
    pool.query(
      `SELECT ${milesSql('a', 'b')} AS miles FROM member_locations a, member_locations b
        WHERE a.user_id=$1 AND b.user_id=$2`,
      [userId, chat.otherId]
    )
  ]);
  const other = person.rows[0] || {};
  const lastSeq = messages.rows.length ? Number(messages.rows.at(-1).seq) : 0;
  if (lastSeq > chat.readSeq) {
    await pool.query(`UPDATE blind_chats SET ${chat.side}_read_seq=GREATEST(${chat.side}_read_seq,$2) WHERE id=$1`, [chat.id, lastSeq]);
  }
  const open = progress.revealed || chat.status === 'matched';
  return {
    id: chat.id,
    status: chat.status,
    progress,
    iKeep: chat.iKeep,
    theyKeep: progress.revealed && chat.theyKeep,
    person: {
      name: open ? other.display_name : null,
      age: other.age == null ? null : Number(other.age),
      distanceMiles: apart.rowCount ? Math.max(1, Math.round(apart.rows[0].miles)) : null,
      interests: (other.interests || []).slice(0, 3),
      profileId: chat.status === 'matched' ? chat.otherId : null
    },
    messages: messages.rows.map(row => ({
      seq: Number(row.seq), id: row.id, body: row.body, mine: row.mine, createdAt: row.created_at
    }))
  };
}

async function readState(userId, { chatId = null, after = 0 } = {}) {
  let chat = await activeChat(pool, userId);
  // Lets an open screen learn how its chat finished.
  if (!chat && chatId) {
    chat = await chatById(pool, chatId, userId);
    if (chat && chat.status === 'active') chat.status = 'ended';
  }
  if (chat) {
    return { state: 'chat', chat: await presentChat(chat, userId, chat.id === chatId ? after : 0) };
  }
  const result = await pool.query(
    `SELECT ${HAS_PHOTO_SQL} AS has_photo,${PAUSED_SQL} AS paused,
            EXISTS (SELECT 1 FROM blind_queue q WHERE q.user_id=u.id
                     AND q.joined_at>NOW()-INTERVAL '${QUEUE_HOURS} hours') AS waiting,
            EXISTS (SELECT 1 FROM member_locations l WHERE l.user_id=u.id) AS sharing,
            (SELECT q.max_miles FROM blind_queue q WHERE q.user_id=u.id) AS max_miles
       FROM users u WHERE u.id=$1`,
    [userId]
  );
  const row = result.rows[0];
  return { state: row.waiting ? 'waiting' : 'idle', hasPhoto: row.has_photo, paused: row.paused, sharing: row.sharing, maxMiles: row.max_miles };
}

router.get('/', async (req, res) => {
  const parsed = z.object({
    chatId: z.string().uuid().optional(),
    after: z.coerce.number().int().min(0).default(0)
  }).safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'That chat is invalid.' });
  return res.json(await readState(req.user.id, parsed.data));
});

// Small check for the dot on the home screen tab.
router.get('/unread', async (req, res) => {
  const chat = await activeChat(pool, req.user.id);
  if (!chat) return res.json({ unread: false });
  const result = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM blind_messages WHERE chat_id=$1 AND sender_id<>$2 AND seq>$3) AS unread,
            NOT EXISTS (SELECT 1 FROM blind_messages WHERE chat_id=$1) AS fresh`,
    [chat.id, req.user.id, chat.readSeq]
  );
  return res.json({ unread: result.rows[0].unread || result.rows[0].fresh });
});

// Location is optional. Turning it off erases the saved area right away.
router.post('/location', async (req, res) => {
  const parsed = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180)
  }).strict().safeParse(req.body);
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
  await pool.query('UPDATE blind_queue SET max_miles=NULL WHERE user_id=$1', [req.user.id]);
  return res.json({ sharing: false });
});

router.post('/join', async (req, res) => {
  // The distance comes from the About you screen unless they widen this search.
  const anyDistance = req.body?.anyDistance === true;
  const userId = req.user.id;
  let pairedWith = null;
  const problem = await withTransaction(async client => {
    // One pairing at a time, so nobody can land in two chats.
    await client.query('SELECT pg_advisory_xact_lock($1)', [PAIRING_LOCK]);
    if (await activeChat(client, userId)) return null;
    const me = await client.query(
      `SELECT ${HAS_PHOTO_SQL} AS has_photo,${PAUSED_SQL} AS paused,(${ELIGIBLE_SQL}) AS eligible,
              (SELECT l.max_miles FROM member_locations l WHERE l.user_id=u.id) AS max_miles
         FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1`,
      [userId]
    );
    if (me.rows[0]?.paused) return 'Blind Chat is paused for your account because several members reported your chats.';
    if (me.rows[0] && !me.rows[0].has_photo) return 'Add a profile photo first, so there is something to reveal.';
    if (!me.rows[0]?.eligible) return 'Blind Chat is for verified SEEN members 18 and older.';

    const maxMiles = anyDistance ? null : me.rows[0].max_miles;
    await client.query(`DELETE FROM blind_queue WHERE joined_at<NOW()-INTERVAL '${QUEUE_HOURS} hours'`);
    const partner = await client.query(
      `SELECT q.user_id FROM blind_queue q
         JOIN users u ON u.id=q.user_id
         JOIN profiles p ON p.user_id=q.user_id
         LEFT JOIN LATERAL (
           SELECT ${milesSql('a', 'b')} AS miles FROM member_locations a, member_locations b
            WHERE a.user_id=$1 AND b.user_id=q.user_id
         ) apart ON TRUE
        WHERE q.user_id<>$1 AND ${ELIGIBLE_SQL}
          -- Both people's distance choices must be met. Unknown distance only
          -- fits members who picked any distance.
          AND ($2::int IS NULL OR apart.miles<=$2::int)
          AND (q.max_miles IS NULL OR apart.miles<=q.max_miles)
          AND NOT EXISTS (SELECT 1 FROM blind_chats c
                           WHERE c.status='active' AND q.user_id IN (c.user_one_id,c.user_two_id))
          AND ${notBlockedSql('$1', 'q.user_id')}
          AND NOT EXISTS (SELECT 1 FROM matches m
                           WHERE m.status IN ('accepted','blocked','rejected')
                             AND ((m.initiator_id=$1 AND m.recipient_id=q.user_id)
                               OR (m.recipient_id=$1 AND m.initiator_id=q.user_id)))
          AND NOT EXISTS (SELECT 1 FROM blind_chats c
                           WHERE c.updated_at>NOW()-INTERVAL '${REMATCH_DAYS} days'
                             AND ((c.user_one_id=$1 AND c.user_two_id=q.user_id)
                               OR (c.user_two_id=$1 AND c.user_one_id=q.user_id)))
          AND NOT EXISTS (SELECT 1 FROM blind_reports r
                           WHERE (r.reporter_id=$1 AND r.reported_id=q.user_id)
                              OR (r.reported_id=$1 AND r.reporter_id=q.user_id))
        ORDER BY EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=q.user_id
                          AND s.expires_at>NOW() AND s.last_presence_at>NOW()-INTERVAL '75 seconds') DESC,
                 apart.miles ASC NULLS LAST,q.joined_at
        LIMIT 1`,
      [userId, maxMiles]
    );
    if (partner.rowCount) {
      const otherId = partner.rows[0].user_id;
      await client.query('DELETE FROM blind_queue WHERE user_id=ANY($1::uuid[])', [[userId, otherId]]);
      await client.query('INSERT INTO blind_chats (id,user_one_id,user_two_id) VALUES ($1,$2,$3)', [newId(), otherId, userId]);
      pairedWith = otherId;
    } else {
      await client.query(
        'INSERT INTO blind_queue (user_id,max_miles) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET joined_at=NOW(),max_miles=EXCLUDED.max_miles',
        [userId, maxMiles]
      );
    }
    return null;
  });
  if (problem) return res.status(403).json({ error: problem });
  if (pairedWith) notifyMember(pairedWith, 'blind');
  return res.json(await readState(userId));
});

router.post('/cancel', async (req, res) => {
  await pool.query('DELETE FROM blind_queue WHERE user_id=$1', [req.user.id]);
  return res.json(await readState(req.user.id));
});

router.param('chatId', (req, res, next, value) => {
  if (!z.string().uuid().safeParse(value).success) return res.status(400).json({ error: 'That chat is invalid.' });
  return next();
});

// Runs `work` on the caller's own active chat while it is locked.
async function withActiveChat(req, work) {
  let otherId = null;
  const result = await withTransaction(async client => {
    const chat = await chatById(client, req.params.chatId, req.user.id, true);
    if (!chat) return { status: 404, error: 'Chat not found.' };
    if (chat.status !== 'active') return { status: 409, error: 'This chat has ended.' };
    otherId = chat.otherId;
    return work(client, chat);
  });
  // Only after the change is saved, so their screen reads the new state.
  if (!result.error) notifyMember(otherId, 'blind');
  return result;
}

router.post('/chats/:chatId/messages', async (req, res) => {
  const parsed = z.object({
    id: z.string().uuid(),
    body: z.string().trim().min(1).max(1000)
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Write a message of up to 1,000 characters.' });
  const result = await withActiveChat(req, async (client, chat) => {
    const recent = await client.query(
      "SELECT COUNT(*)::int AS sent FROM blind_messages WHERE chat_id=$1 AND sender_id=$2 AND created_at>NOW()-INTERVAL '30 seconds'",
      [chat.id, req.user.id]
    );
    if (recent.rows[0].sent >= 15) return { status: 429, error: 'Slow down a little, then send that again.' };
    // The phone picks the ID, so a retry never posts the same message twice.
    await client.query(
      'INSERT INTO blind_messages (id,chat_id,sender_id,body) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [parsed.data.id, chat.id, req.user.id, parsed.data.body]
    );
    await client.query('UPDATE blind_chats SET updated_at=NOW() WHERE id=$1', [chat.id]);
    return {};
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.status(201).json({ sent: true });
});

// The blur is baked into the picture here. The clear photo never reaches the
// other phone until it has been earned, so it cannot be uncovered early.
const photoCache = new Map();
router.get('/chats/:chatId/photo', async (req, res) => {
  const chat = await chatById(pool, req.params.chatId, req.user.id);
  if (!chat || chat.status === 'ended') return res.status(404).json({ error: 'Chat not found.' });
  const stage = chat.status === 'matched' ? FINAL_STAGE : (await progressOf(pool, chat, req.user.id)).stage;
  const found = await pool.query('SELECT object_key FROM profile_photos WHERE user_id=$1 ORDER BY position LIMIT 1', [chat.otherId]);
  if (!s3 || !found.rowCount) return res.json({ stage, photo: null });

  const key = `${stage}|${found.rows[0].object_key}`;
  if (!photoCache.has(key)) {
    const { default: sharp } = await import('sharp');
    const object = await s3.send(new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: found.rows[0].object_key }));
    const original = await object.Body.transformToByteArray();
    const width = STAGE_WIDTHS[stage];
    let image = await sharp(original).rotate().resize(width, width, { fit: 'cover', position: 'attention' }).png().toBuffer();
    if (stage < FINAL_STAGE) {
      image = await sharp(image).resize(360, 360, { kernel: 'cubic' }).blur(Math.max(3, 60 / width)).jpeg({ quality: 70 }).toBuffer();
    } else {
      image = await sharp(image).jpeg({ quality: 82 }).toBuffer();
    }
    if (photoCache.size >= 200) photoCache.delete(photoCache.keys().next().value);
    photoCache.set(key, 'data:image/jpeg;base64,' + image.toString('base64'));
  }
  return res.json({ stage, photo: photoCache.get(key) });
});

// When both people choose this after the reveal, they become a normal match.
router.post('/chats/:chatId/keep', async (req, res) => {
  const result = await withActiveChat(req, async (client, chat) => {
    const progress = await progressOf(client, chat, req.user.id);
    if (!progress.revealed) return { status: 409, error: 'Finish the reveal first.' };
    if (!chat.theyKeep) {
      await client.query(`UPDATE blind_chats SET ${chat.side}_keeps=TRUE,updated_at=NOW() WHERE id=$1`, [chat.id]);
      return {};
    }
    const pair = [req.user.id, chat.otherId];
    const existing = await client.query(
      `UPDATE matches SET status='accepted',updated_at=NOW()
        WHERE status<>'blocked'
          AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))`,
      pair
    );
    if (!existing.rowCount) {
      await client.query("INSERT INTO matches (id,initiator_id,recipient_id,status) VALUES ($1,$2,$3,'accepted')", [newId(), ...pair]);
    }
    await client.query("UPDATE blind_chats SET one_keeps=TRUE,two_keeps=TRUE,status='matched',updated_at=NOW() WHERE id=$1", [chat.id]);
    return {};
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.json({ kept: true });
});

router.post('/chats/:chatId/leave', async (req, res) => {
  const left = await pool.query(
    "UPDATE blind_chats SET status='ended',updated_at=NOW() WHERE id=$1 AND status='active' AND (user_one_id=$2 OR user_two_id=$2) RETURNING *",
    [req.params.chatId, req.user.id]
  );
  if (left.rowCount) notifyMember(asSide(left.rows[0], req.user.id).otherId, 'blind');
  return res.json({ ended: true });
});

// Works after a chat ends too, so leaving first does not protect anyone.
router.post('/chats/:chatId/report', async (req, res) => {
  const parsed = z.object({ reason: z.enum(['harassment', 'sexual', 'spam', 'underage', 'other']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a reason for the report.' });
  const found = await withTransaction(async client => {
    const chat = await chatById(client, req.params.chatId, req.user.id, true);
    if (!chat) return null;
    const details = [newId(), chat.id, req.user.id, chat.otherId, parsed.data.reason];
    const report = await client.query(
      `INSERT INTO blind_reports (id,chat_id,reporter_id,reported_id,reason) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (chat_id,reporter_id) DO NOTHING`,
      details
    );
    // The Admin Portal reads every report from member_reports.
    if (report.rowCount) await client.query(
      "INSERT INTO member_reports (id,source,conversation_id,reporter_id,reported_id,reason) VALUES ($1,'blind',$2,$3,$4,$5)",
      details
    );
    await client.query("UPDATE blind_chats SET status='ended',updated_at=NOW() WHERE id=$1 AND status='active'", [chat.id]);
    return chat.otherId;
  });
  if (!found) return res.status(404).json({ error: 'Chat not found.' });
  notifyMember(found, 'blind');
  return res.status(201).json({ reported: true });
});

export default router;
