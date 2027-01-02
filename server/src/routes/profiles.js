import { Router } from 'express';
import { z } from 'zod';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { blocksWith, notBlockedSql } from '../blocks.js';
import { backfillPhotoVariants, makePhotoVariants, photoLinks } from '../photos.js';
import { config } from '../config.js';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId, safePublicProfile } from '../security.js';
import { debitPoints, ensureWallet } from '../points.js';

const router = Router();
const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;
// Runs after startup, so it never delays the server from answering.
if (s3) setTimeout(() => void backfillPhotoVariants(s3).catch(error => console.warn('[SEEN_PHOTOS] Backfill stopped:', error?.message)), 5000).unref();
const PROFILE_PHOTO_TYPES = new Set(['image/jpeg','image/png','image/webp']);
const MAX_PROFILE_PHOTOS = 12;

async function signedProfilePhotos(userIds) {
  if (!s3 || !userIds.length) return new Map();
  const result = await pool.query(
    'SELECT user_id,object_key,mime_type,size_bytes FROM profile_photos WHERE user_id=ANY($1::uuid[]) ORDER BY position ASC',
    [userIds]
  );
  const links = await photoLinks(s3, result.rows.map(row => row.object_key));
  const grouped = new Map();
  for (const row of result.rows) {
    if (!grouped.has(row.user_id)) grouped.set(row.user_id,[]);
    grouped.get(row.user_id).push({
      objectKey:row.object_key,
      mimeType:row.mime_type,
      sizeBytes:Number(row.size_bytes),
      url:links.get(row.object_key).large,
      thumbUrl:links.get(row.object_key).small
    });
  }
  return grouped;
}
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
            ${AGE_SQL} AS age,
            p.location,p.avatar_url,p.created_at,
            review_stats.rating_average,review_stats.review_count,
            active_boost.duration_minutes AS active_boost_duration_minutes,
            active_boost.starts_at AS active_boost_starts_at,
            active_boost.ends_at AS active_boost_ends_at
       FROM profiles p
       JOIN users u ON u.id=p.user_id
                   AND u.is_active=TRUE
                   AND u.account_type='registered'
                   AND u.email_verified_at IS NOT NULL
       LEFT JOIN LATERAL (
         SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
           FROM reviews r WHERE r.subject_user_id=p.user_id
       ) review_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT b.duration_minutes,b.starts_at,b.ends_at
           FROM point_boosts b
          WHERE b.user_id=p.user_id AND b.starts_at<=NOW() AND b.ends_at>NOW()
          ORDER BY b.ends_at DESC LIMIT 1
       ) active_boost ON TRUE
      WHERE p.user_id <> $1
        AND ${AGE_SQL} >= 18
        AND ${notBlockedSql('$1', 'p.user_id')}
        AND ($2='' OR p.display_name ILIKE $3 OR COALESCE(p.username,'') ILIKE $3)
        AND NOT EXISTS (
          SELECT 1 FROM point_discovery_actions a
           WHERE a.user_id=$1
             AND a.profile_id=p.user_id::text
             AND a.reversed_at IS NULL
        )
      -- Paid Front & Center members must lead every new Discover deck.
      -- Keep boosted members ahead of regular profiles, then shuffle within each group.
      ORDER BY (active_boost.ends_at IS NOT NULL) DESC,
               active_boost.ends_at DESC,
               random()
      LIMIT $4`,
    [req.user.id, search, `%${search}%`, limit]
  );
  const galleries = await signedProfilePhotos(result.rows.map(row=>row.user_id));
  return res.json({
    profiles: result.rows.map(row => {
      const gallery = galleries.get(row.user_id) || [];
      const photos = gallery.map(item=>item.url);
      return {
        id: row.user_id,
        username: row.username,
        displayName: row.display_name,
        bio: row.bio,
        age: row.age == null ? null : Number(row.age),
        location: row.location,
        avatarUrl: gallery[0]?.thumbUrl || row.avatar_url || '',
        photos,
        createdAt: row.created_at,
        ratingAverage: row.rating_average == null ? null : Number(row.rating_average),
        reviewCount: Number(row.review_count || 0),
        activeBoost: row.active_boost_ends_at ? {
          durationMinutes:Number(row.active_boost_duration_minutes),
          startsAt:row.active_boost_starts_at,
          endsAt:row.active_boost_ends_at
        } : null
      };
    })
  });
});


// Signed, account-owned profile photo uploads. The binary is uploaded directly to object storage;
// PostgreSQL stores only object keys and ordering.
router.get('/me/photos',requireAuth,async (req,res) => {
  if (!s3) return res.status(503).json({error:'Profile photo storage is not configured.'});
  const galleries=await signedProfilePhotos([req.user.id]);
  return res.json({photos:galleries.get(req.user.id)||[]});
});

router.post('/me/photos/upload',requireAuth,async (req,res) => {
  if (!s3) return res.status(503).json({error:'Profile photo storage is not configured.'});
  const mimeType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
  if(!PROFILE_PHOTO_TYPES.has(mimeType))return res.status(415).json({error:'Only JPEG, PNG, and WebP profile photos are supported.'});
  if(!Buffer.isBuffer(req.body)||req.body.length===0)return res.status(400).json({error:'Choose a profile photo before uploading.'});
  if(req.body.length>config.S3_MAX_PHOTO_BYTES)return res.status(413).json({error:'This profile photo is larger than the allowed limit.'});
  const extension=mimeType==='image/jpeg'?'jpg':mimeType==='image/png'?'png':'webp';
  const objectKey=`members/${req.user.id}/profile/${newId()}.${extension}`;
  await s3.send(new PutObjectCommand({
    Bucket:config.S3_BUCKET,Key:objectKey,Body:req.body,ContentType:mimeType
  }));
  try { await makePhotoVariants(s3,objectKey,req.body); }
  catch(error) { console.warn('[SEEN_PHOTOS] Could not prepare an upload:',error?.message||error); }
  return res.status(201).json({objectKey,mimeType,sizeBytes:req.body.length});
});

router.post('/me/photos',requireAuth,async (req,res) => {
  if (!s3) return res.status(503).json({error:'Profile photo storage is not configured.'});
  const parsed=z.object({
    photos:z.array(z.object({
      objectKey:z.string().min(1).max(500),
      mimeType:z.enum(['image/jpeg','image/png','image/webp']),
      sizeBytes:z.number().int().positive().max(config.S3_MAX_PHOTO_BYTES)
    }).strict()).max(MAX_PROFILE_PHOTOS)
  }).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'Profile photo list is invalid.'});

  const keys=new Set();
  for(const item of parsed.data.photos) {
    if(!item.objectKey.startsWith(`members/${req.user.id}/profile/`)||keys.has(item.objectKey)) {
      return res.status(403).json({error:'A profile photo must belong to your account.'});
    }
    keys.add(item.objectKey);
    const head=await s3.send(new HeadObjectCommand({Bucket:config.S3_BUCKET,Key:item.objectKey}));
    if(Number(head.ContentLength)!==item.sizeBytes||head.ContentType!==item.mimeType) {
      return res.status(400).json({error:'A profile photo upload could not be verified.'});
    }
  }

  await withTransaction(async client=>{
    await client.query('DELETE FROM profile_photos WHERE user_id=$1',[req.user.id]);
    for(let position=0;position<parsed.data.photos.length;position++) {
      const item=parsed.data.photos[position];
      await client.query(
        'INSERT INTO profile_photos (id,user_id,object_key,mime_type,size_bytes,position) VALUES ($1,$2,$3,$4,$5,$6)',
        [newId(),req.user.id,item.objectKey,item.mimeType,item.sizeBytes,position]
      );
    }
    const first=parsed.data.photos[0];
    await client.query(
      'UPDATE profiles SET avatar_url=$2,updated_at=NOW() WHERE user_id=$1',
      [req.user.id,first ? '' : '']
    );
  });
  const galleries=await signedProfilePhotos([req.user.id]);
  return res.json({photos:galleries.get(req.user.id)||[]});
});

router.get('/me', requireAuth, async (req, res) => {
  const result = await pool.query(`
    SELECT p.*,${AGE_SQL} AS age,review_stats.rating_average,review_stats.review_count
      FROM profiles p
      JOIN users u ON u.id=p.user_id
      LEFT JOIN LATERAL (
        SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
          FROM reviews r WHERE r.subject_user_id=p.user_id
      ) review_stats ON TRUE
     WHERE p.user_id=$1
  `, [req.user.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'Profile not found.' });
  return res.json({ profile: safePublicProfile(result.rows[0]) });
});

// Private answers from the About you screen. Only the member can read them.
router.get('/me/setup', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT p.gender,l.max_miles,(l.user_id IS NOT NULL) AS sharing
       FROM profiles p LEFT JOIN member_locations l ON l.user_id=p.user_id WHERE p.user_id=$1`,
    [req.user.id]
  );
  const row = result.rows[0];
  return res.json({ gender: row.gender, sharing: row.sharing, maxMiles: row.max_miles });
});

router.post('/me/setup', requireAuth, async (req, res) => {
  const parsed = z.object({
    gender: z.enum(['male', 'female', 'other']).optional(),
    maxMiles: z.number().int().min(1).max(100).nullable().optional()
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Those choices could not be saved.' });
  await withTransaction(async client => {
    if (parsed.data.gender) await client.query('UPDATE profiles SET gender=$2,updated_at=NOW() WHERE user_id=$1', [req.user.id, parsed.data.gender]);
    if (parsed.data.maxMiles !== undefined) await client.query('UPDATE member_locations SET max_miles=$2 WHERE user_id=$1', [req.user.id, parsed.data.maxMiles]);
  });
  return res.json({ saved: true });
});

router.get('/me/views', requireAuth, async (req,res) => {
  const result = await withTransaction(async client => {
    const wallet = await ensureWallet(client,req.user.id);
    const count = await client.query(
      `SELECT COUNT(*)::int AS total
         FROM profile_views v
         JOIN users u ON u.id=v.viewer_id AND u.is_active=TRUE
        WHERE v.profile_id=$1 AND ${notBlockedSql('$1', 'v.viewer_id')}`,
      [req.user.id]
    );
    const rows = await client.query(
      `SELECT v.id,v.viewer_id,v.viewed_at,v.revealed_at,
              p.display_name,p.username,${AGE_SQL} AS age,p.location,p.avatar_url
         FROM profile_views v
         JOIN profiles p ON p.user_id=v.viewer_id
         JOIN users u ON u.id=v.viewer_id AND u.is_active=TRUE
        WHERE v.profile_id=$1 AND ${notBlockedSql('$1', 'v.viewer_id')}
        ORDER BY v.viewed_at DESC
        LIMIT 100`,
      [req.user.id]
    );
    return {
      balance:Number(wallet.balance),
      total:Number(count.rows[0].total),
      rows:rows.rows
    };
  });

  // Profile gallery photos live in object storage, not profiles.avatar_url.
  // Only sign photos for viewers whose identity has already been revealed.
  const revealedViewerIds=[...new Set(result.rows.filter(row=>row.revealed_at).map(row=>row.viewer_id))];
  let photoGalleries=new Map();
  try {
    photoGalleries=await signedProfilePhotos(revealedViewerIds);
  } catch(error) {
    console.warn('Could not sign profile-viewer photos.',error);
  }
  const viewers=result.rows.map(row => ({
    id:row.id,
    profileId:row.revealed_at ? row.viewer_id : null,
    viewedAt:row.viewed_at,
    revealed:Boolean(row.revealed_at),
    displayName:row.revealed_at ? row.display_name : null,
    username:row.revealed_at ? row.username : null,
    age:row.revealed_at ? row.age : null,
    location:row.revealed_at ? row.location : null,
    avatarUrl:row.revealed_at
      ? (photoGalleries.get(row.viewer_id)?.[0]?.thumbUrl || row.avatar_url || null)
      : null
  }));
  return res.json({balance:result.balance,total:result.total,viewers});
});

router.post('/me/views/:viewId/reveal', requireAuth, async (req,res) => {
  const parsed = z.string().uuid().safeParse(req.params.viewId);
  if (!parsed.success) return res.status(400).json({error:'Viewer record is invalid.'});
  const result = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    const found = await client.query(
      `SELECT v.id,v.viewer_id,v.viewed_at,v.revealed_at,
              p.display_name,p.username,${AGE_SQL} AS age,p.location,p.avatar_url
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
        id:row.id,userId:row.viewer_id,displayName:row.display_name,username:row.username,
        age:row.age,location:row.location,avatarUrl:row.avatar_url,
        viewedAt:row.viewed_at
      }
    };
  });
  if(result.notFound) return res.status(404).json({error:'That profile viewer could not be found.'});
  if(result.insufficient) return res.status(402).json({error:'You need 25 points to reveal this viewer.',balance:result.balance});

  // Return the same primary signed gallery photo used on the member's profile.
  const {userId,...viewer}=result.viewer;
  let avatarUrl=viewer.avatarUrl || null;
  try {
    const galleries=await signedProfilePhotos([userId]);
    avatarUrl=galleries.get(userId)?.[0]?.thumbUrl || avatarUrl;
  } catch(error) {
    console.warn('Could not sign the revealed profile-viewer photo.',error);
  }
  return res.json({...result,viewer:{...viewer,profileId:userId,avatarUrl}});
});

// Lightweight boost-state lookup for the Discover deck. This avoids reloading
// signed profile photos just to learn whether a member's Spotlight timer changed.
router.get('/boosts', requireAuth, async (req, res) => {
  const ids = [...new Set(String(req.query.ids || '').split(',').map(id => id.trim()).filter(Boolean))].slice(0, 100);
  if (!ids.length) return res.json({ boosts: [] });

  const parsed = z.array(z.string().uuid()).safeParse(ids);
  if (!parsed.success) return res.status(400).json({ error: 'Profile IDs are invalid.' });

  const result = await pool.query(
    `SELECT DISTINCT ON (b.user_id)
            b.user_id,b.duration_minutes,b.starts_at,b.ends_at
       FROM point_boosts b
       JOIN profiles p ON p.user_id=b.user_id
       JOIN users u ON u.id=b.user_id
                  AND u.is_active=TRUE
                  AND u.account_type='registered'
                  AND u.email_verified_at IS NOT NULL
      WHERE b.user_id=ANY($1::uuid[])
        AND b.starts_at<=NOW()
        AND b.ends_at>NOW()
      ORDER BY b.user_id,b.ends_at DESC`,
    [parsed.data]
  );

  return res.json({
    boosts: result.rows.map(row => ({
      userId: row.user_id,
      durationMinutes: Number(row.duration_minutes),
      startsAt: row.starts_at,
      endsAt: row.ends_at
    }))
  });
});


const SAVED_PROFILE_FREE_SLOTS = 3;
const SAVED_PROFILE_SLOT_COST = 25;

async function savedProfileSummary(db,userId) {
  const result = await db.query(
    `SELECT
       (SELECT COUNT(*)::int FROM saved_profiles WHERE user_id=$1) AS saved_count,
       COALESCE(cap.extra_slots,0)::int AS extra_slots,
       membership.plan,
       COALESCE(
         membership.status='active'
         AND (membership.current_period_end IS NULL OR membership.current_period_end>NOW()),
         FALSE
       ) AS membership_active
     FROM (SELECT $1::uuid AS user_id) me
     LEFT JOIN saved_profile_capacity cap ON cap.user_id=me.user_id
     LEFT JOIN user_memberships membership ON membership.user_id=me.user_id`,
    [userId]
  );
  const row=result.rows[0]||{};
  const savedCount=Number(row.saved_count||0);
  const extraSlots=Number(row.extra_slots||0);
  const unlimited=Boolean(row.membership_active&&['plus','ultra'].includes(String(row.plan||'').toLowerCase()));
  const limit=unlimited?null:SAVED_PROFILE_FREE_SLOTS+extraSlots;
  return {
    savedCount,
    freeSlots:SAVED_PROFILE_FREE_SLOTS,
    extraSlots,
    limit,
    remaining:unlimited?null:Math.max(0,limit-savedCount),
    unlimited,
    plan:unlimited?String(row.plan).toLowerCase():'free',
    pointsPerSlot:SAVED_PROFILE_SLOT_COST
  };
}

// Saved profiles are private to the member who saved them.
router.get('/saved', requireAuth, async (req,res) => {
  const result=await pool.query(
    `SELECT sp.profile_id,sp.created_at,
            p.username,p.display_name,p.bio,p.location,p.avatar_url,
            ${AGE_SQL} AS age,
            review_stats.rating_average,review_stats.review_count
       FROM saved_profiles sp
       JOIN profiles p ON p.user_id=sp.profile_id
       JOIN users u ON u.id=p.user_id
                  AND u.is_active=TRUE
                  AND u.account_type='registered'
                  AND u.email_verified_at IS NOT NULL
       LEFT JOIN LATERAL (
         SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
           FROM reviews r WHERE r.subject_user_id=p.user_id
       ) review_stats ON TRUE
      WHERE sp.user_id=$1
        AND ${notBlockedSql('$1','sp.profile_id')}
      ORDER BY sp.created_at DESC`,
    [req.user.id]
  );
  const galleries=await signedProfilePhotos(result.rows.map(row=>row.profile_id));
  const saved=result.rows.map(row=>{
    const gallery=galleries.get(row.profile_id)||[];
    return {
      id:row.profile_id,
      username:row.username,
      displayName:row.display_name,
      bio:row.bio||'',
      age:row.age==null?null:Number(row.age),
      location:row.location||'',
      avatarUrl:gallery[0]?.thumbUrl||row.avatar_url||'',
      photos:gallery.map(photo=>photo.url),
      ratingAverage:row.rating_average==null?null:Number(row.rating_average),
      reviewCount:Number(row.review_count||0),
      savedAt:row.created_at
    };
  });
  return res.json({saved,summary:await savedProfileSummary(pool,req.user.id)});
});

router.post('/saved', requireAuth, async (req,res) => {
  const parsed=z.object({profileId:z.string().uuid()}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'Choose a valid member profile to save.'});
  const result=await withTransaction(async client=>{
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.user.id]);
    const target=await client.query(
      `SELECT p.user_id FROM profiles p
        JOIN users u ON u.id=p.user_id
       WHERE p.user_id=$1 AND p.user_id<>$2
         AND u.is_active=TRUE AND u.account_type='registered' AND u.email_verified_at IS NOT NULL
         AND ${notBlockedSql('$2','p.user_id')}`,
      [parsed.data.profileId,req.user.id]
    );
    if(!target.rowCount)return {unavailable:true};
    const existing=await client.query(
      'SELECT 1 FROM saved_profiles WHERE user_id=$1 AND profile_id=$2',
      [req.user.id,parsed.data.profileId]
    );
    if(existing.rowCount)return {alreadySaved:true,summary:await savedProfileSummary(client,req.user.id)};
    const summary=await savedProfileSummary(client,req.user.id);
    if(!summary.unlimited&&summary.savedCount>=summary.limit)return {limitReached:true,summary};
    await client.query(
      'INSERT INTO saved_profiles (user_id,profile_id) VALUES ($1,$2)',
      [req.user.id,parsed.data.profileId]
    );
    return {saved:true,summary:await savedProfileSummary(client,req.user.id)};
  });
  if(result.unavailable)return res.status(404).json({error:'This member is not available to save.'});
  if(result.limitReached)return res.status(409).json({
    error:'Your saved-profile slots are full. Unlock one more slot for 25 points.',
    summary:result.summary,
    pointsPerSlot:SAVED_PROFILE_SLOT_COST
  });
  return res.status(result.alreadySaved?200:201).json(result);
});

router.delete('/saved/:profileId', requireAuth, async (req,res) => {
  const parsed=z.string().uuid().safeParse(req.params.profileId);
  if(!parsed.success)return res.status(400).json({error:'That saved profile is invalid.'});
  const result=await withTransaction(async client=>{
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.user.id]);
    await client.query(
      'DELETE FROM saved_profiles WHERE user_id=$1 AND profile_id=$2',
      [req.user.id,parsed.data]
    );
    return savedProfileSummary(client,req.user.id);
  });
  return res.json({removed:true,summary:result});
});

router.post('/saved/slots', requireAuth, async (req,res) => {
  const parsed=z.object({purchaseId:z.string().uuid()}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'The saved-slot purchase could not be verified.'});
  const idempotencyKey='saved-profile-slot:'+parsed.data.purchaseId;
  const result=await withTransaction(async client=>{
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.user.id]);
    const previous=await client.query(
      'SELECT 1 FROM point_transactions WHERE user_id=$1 AND idempotency_key=$2',
      [req.user.id,idempotencyKey]
    );
    if(previous.rowCount)return {alreadyUnlocked:true,summary:await savedProfileSummary(client,req.user.id)};
    const summary=await savedProfileSummary(client,req.user.id);
    if(summary.unlimited)return {alreadyUnlocked:true,summary};
    const debit=await debitPoints(
      client,req.user.id,SAVED_PROFILE_SLOT_COST,'saved_profile_slot',
      'Unlocked one additional Saved Profiles slot',idempotencyKey,
      {purchaseId:parsed.data.purchaseId}
    );
    if(debit.insufficient)return {insufficient:true,balance:Number(debit.wallet.balance)};
    await client.query(
      `INSERT INTO saved_profile_capacity (user_id,extra_slots,updated_at)
       VALUES ($1,1,NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET extra_slots=saved_profile_capacity.extra_slots+1,updated_at=NOW()`,
      [req.user.id]
    );
    return {unlocked:true,balance:Number(debit.wallet.balance),summary:await savedProfileSummary(client,req.user.id)};
  });
  if(result.insufficient)return res.status(402).json({
    error:'You need 25 points to unlock another saved-profile slot.',
    required:SAVED_PROFILE_SLOT_COST,
    balance:result.balance
  });
  return res.status(201).json(result);
});

router.get('/:userId', requireAuth, async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.userId);
  if (!parsed.success) return res.status(400).json({ error: 'Profile ID is invalid.' });
  const result = await pool.query(
    `SELECT p.*,${AGE_SQL} AS age,u.account_type,review_stats.rating_average,review_stats.review_count,
            active_boost.duration_minutes AS active_boost_duration_minutes,
            active_boost.starts_at AS active_boost_starts_at,
            active_boost.ends_at AS active_boost_ends_at
       FROM profiles p
       JOIN users u ON u.id=p.user_id AND u.is_active=TRUE
       LEFT JOIN LATERAL (
         SELECT ROUND(AVG(r.rating)::numeric,2) AS rating_average,COUNT(*)::int AS review_count
           FROM reviews r WHERE r.subject_user_id=p.user_id
       ) review_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT b.duration_minutes,b.starts_at,b.ends_at
           FROM point_boosts b
          WHERE b.user_id=p.user_id AND b.starts_at<=NOW() AND b.ends_at>NOW()
          ORDER BY b.ends_at DESC LIMIT 1
       ) active_boost ON TRUE
      WHERE p.user_id=$1`,
    [parsed.data]
  );
  const { byMe, byThem } = await blocksWith(req.user.id, [parsed.data]);
  if (!result.rowCount || byThem.size) return res.status(404).json({ error: 'Member not found.' });
  if (req.user.id !== parsed.data && !byMe.size) {
    await pool.query(
      `INSERT INTO profile_views (id,profile_id,viewer_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (profile_id,viewer_id) DO UPDATE
       SET viewed_at=NOW()
       WHERE profile_views.viewed_at < NOW()-INTERVAL '24 hours'`,
      [newId(),parsed.data,req.user.id]
    );
  }
  const galleries=await signedProfilePhotos([parsed.data]);
  const gallery=galleries.get(parsed.data)||[];
  const photos=gallery.map(item=>item.url);
  const profile=safePublicProfile(result.rows[0]);
  profile.photos=photos;
  if(photos.length) profile.avatarUrl=gallery[0].thumbUrl;
  profile.activeBoost = result.rows[0].active_boost_ends_at ? {
    durationMinutes:Number(result.rows[0].active_boost_duration_minutes),
    startsAt:result.rows[0].active_boost_starts_at,
    endsAt:result.rows[0].active_boost_ends_at
  } : null;
  return res.json({ profile });
});

router.patch('/me', requireAuth, async (req, res) => {
  const parsed = profileUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Profile details are invalid.', details: parsed.error.issues });

  if (parsed.data.age !== undefined) {
    const born = await pool.query('SELECT date_of_birth FROM users WHERE id=$1', [req.user.id]);
    if (born.rows[0]?.date_of_birth) {
      return res.status(403).json({ error: 'Your age comes from your date of birth and cannot be changed.' });
    }
  }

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
