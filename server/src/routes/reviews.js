import express, { Router } from 'express';
import { z } from 'zod';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { creditPoints } from '../points.js';

const router = Router();
const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

const fileTypes = {
  'image/jpeg': { extension: 'jpg', mediaType: 'photo' },
  'image/png': { extension: 'png', mediaType: 'photo' },
  'image/webp': { extension: 'webp', mediaType: 'photo' },
  'audio/webm': { extension: 'webm', mediaType: 'voice' },
  'audio/mp4': { extension: 'm4a', mediaType: 'voice' },
  'audio/mpeg': { extension: 'mp3', mediaType: 'voice' },
  'audio/ogg': { extension: 'ogg', mediaType: 'voice' },
  'video/mp4': { extension: 'mp4', mediaType: 'video' },
  'video/webm': { extension: 'webm', mediaType: 'video' },
  'video/quicktime': { extension: 'mov', mediaType: 'video' }
};

router.post('/reviews/media/upload-url', requireAuth, async (req, res) => {
  if (!s3) return res.status(503).json({ error: 'Review media storage is not configured yet.' });
  const parsed = z.object({
    mimeType: z.string(),
    sizeBytes: z.number().int().positive(),
    mediaType: z.enum(['photo','voice','video'])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Upload details are invalid.' });

  const allowed = fileTypes[parsed.data.mimeType];
  if (!allowed || allowed.mediaType !== parsed.data.mediaType) return res.status(415).json({ error: 'That file type is not supported.' });
  const limit = parsed.data.mediaType === 'photo' ? config.S3_MAX_PHOTO_BYTES : parsed.data.mediaType === 'voice' ? config.S3_MAX_AUDIO_BYTES : config.S3_MAX_VIDEO_BYTES;
  if (parsed.data.mediaType === 'voice' && parsed.data.sizeBytes < 512) {
    return res.status(400).json({ error: 'The voice memo contains no usable audio. Please record it again.' });
  }
  if (parsed.data.sizeBytes > limit) return res.status(413).json({ error: 'That file is larger than the allowed limit.' });

  const key = `members/${req.user.id}/reviews/${newId()}.${allowed.extension}`;
  // Keep the signed browser PUT to Content-Type only. This matches the
  // storage CORS allow-list and avoids sending an unnecessary extra request header.
  const command = new PutObjectCommand({
    Bucket: config.S3_BUCKET,
    Key: key,
    ContentType: parsed.data.mimeType
  });
  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 300 });
  return res.status(201).json({
    uploadUrl,
    objectKey: key,
    requiredHeaders: { 'Content-Type': parsed.data.mimeType },
    expiresIn: 300
  });
});

router.post('/reviews/media/upload', requireAuth, express.raw({ type: Object.keys(fileTypes), limit: '31mb' }), async (req, res) => {
  if (!s3) return res.status(503).json({ error: 'Review media storage is not configured yet.' });
  const mimeType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const allowed = fileTypes[mimeType];
  if (!allowed) return res.status(415).json({ error: 'That file type is not supported.' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'Choose a review attachment before uploading.' });
  }
  const limit = allowed.mediaType === 'photo'
    ? config.S3_MAX_PHOTO_BYTES
    : allowed.mediaType === 'voice'
      ? config.S3_MAX_AUDIO_BYTES
      : config.S3_MAX_VIDEO_BYTES;
  if (allowed.mediaType === 'voice' && req.body.length < 512) {
    return res.status(400).json({ error: 'The voice memo contains no usable audio. Please record it again.' });
  }
  if (req.body.length > limit) return res.status(413).json({ error: 'That file is larger than the allowed limit.' });

  const key = `members/${req.user.id}/reviews/${newId()}.${allowed.extension}`;
  await s3.send(new PutObjectCommand({
    Bucket: config.S3_BUCKET,
    Key: key,
    Body: req.body,
    ContentType: mimeType,
    ContentDisposition: 'inline'
  }));
  return res.status(201).json({
    objectKey: key,
    mediaType: allowed.mediaType,
    mimeType,
    sizeBytes: req.body.length
  });
});

router.get('/profiles/:profileId/reviews', async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.profileId);
  if (!parsed.success) return res.status(400).json({ error: 'Profile ID is invalid.' });
  const result = await pool.query(
    `SELECT r.id,r.reviewer_id,r.rating,r.comment,r.created_at,
            author.display_name AS author_name,author.avatar_url AS author_avatar,
            COALESCE(
              json_agg(json_build_object(
                'id',rm.id,'objectKey',rm.object_key,'mediaType',rm.media_type,
                'mimeType',rm.mime_type,'sizeBytes',rm.size_bytes
              ) ORDER BY rm.created_at) FILTER (WHERE rm.id IS NOT NULL),
              '[]'::json
            ) AS media
       FROM reviews r
       JOIN profiles author ON author.user_id=r.reviewer_id
       LEFT JOIN review_media rm ON rm.review_id=r.id
      WHERE r.subject_user_id=$1
      GROUP BY r.id,author.display_name,author.avatar_url
      ORDER BY r.created_at DESC
      LIMIT 100`,
    [parsed.data]
  );
  const reviews = await Promise.all(result.rows.map(async row => {
    // Keep review voice attachments visible even when an older recording is damaged.
    // Mark tiny header-only files unavailable instead of silently hiding the attachment.
    const media = await Promise.all((row.media || []).map(async item => ({
      unavailable: item.mediaType === 'voice' && Number(item.sizeBytes) < 512,
      id: item.id,
      url: s3 ? await getSignedUrl(s3, new GetObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: item.objectKey,
        ResponseContentType: item.mimeType,
        ResponseContentDisposition: 'inline'
      }), { expiresIn: 3600 }) : null,
      mediaType: item.mediaType,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes
    })));
    return {
      id: row.id,
      reviewerId: row.reviewer_id,
      rating: row.rating,
      comment: row.comment,
      author: row.author_name,
      authorAvatarUrl: row.author_avatar,
      createdAt: row.created_at,
      media
    };
  }));
  return res.json({ reviews });
});

router.post('/reviews', requireAuth, async (req, res) => {
  const schema = z.object({
    matchId: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().min(8).max(1000),
    media: z.array(z.object({
      objectKey: z.string().min(1).max(500),
      mediaType: z.enum(['photo','voice','video']),
      mimeType: z.string(),
      sizeBytes: z.number().int().positive()
    }).strict()).max(8).default([])
  }).strict();
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Review details are invalid.', details: parsed.error.issues });
  if (parsed.data.media.some(item => !item.objectKey.startsWith(`members/${req.user.id}/reviews/`))) {
    return res.status(403).json({ error: 'A review can only use media uploaded by your account.' });
  }
  if (parsed.data.media.length && !s3) return res.status(503).json({ error: 'Review media storage is not configured yet.' });

  if (parsed.data.media.length) {
    for (const item of parsed.data.media) {
      const type = fileTypes[item.mimeType];
      const limit = item.mediaType === 'photo' ? config.S3_MAX_PHOTO_BYTES : item.mediaType === 'voice' ? config.S3_MAX_AUDIO_BYTES : config.S3_MAX_VIDEO_BYTES;
      if (!type || type.mediaType !== item.mediaType || item.sizeBytes > limit ||
          (item.mediaType === 'voice' && item.sizeBytes < 512)) {
        return res.status(400).json({ error: 'One of the review attachments is invalid or contains no usable audio.' });
      }
      const head = await s3.send(new HeadObjectCommand({ Bucket: config.S3_BUCKET, Key: item.objectKey }));
      if (!head.ContentLength || head.ContentLength !== item.sizeBytes || head.ContentType !== item.mimeType) {
        return res.status(400).json({ error: 'A review attachment could not be verified.' });
      }
    }
  }

  let review;
  try {
    review = await withTransaction(async client => {
    const matchResult = await client.query(
      `SELECT m.* FROM matches m
       JOIN meeting_checks mc ON mc.match_id=m.id AND mc.status='verified'
       WHERE m.id=$1 AND m.status='accepted'
         AND (m.initiator_id=$2 OR m.recipient_id=$2)
       FOR UPDATE OF m`,
      [parsed.data.matchId, req.user.id]
    );
    if (!matchResult.rowCount) return { error: 'A review is only available after both members verify an accepted meetup.' };
    const match = matchResult.rows[0];
    const subjectId = match.initiator_id === req.user.id ? match.recipient_id : match.initiator_id;
    const reviewId = newId();
    const inserted = await client.query(
      `INSERT INTO reviews (id,match_id,reviewer_id,subject_user_id,rating,comment)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id,rating,comment,created_at`,
      [reviewId, match.id, req.user.id, subjectId, parsed.data.rating, parsed.data.comment]
    );

    for (const item of parsed.data.media) {
      await client.query(
        `INSERT INTO review_media (id,review_id,uploaded_by,object_key,media_type,mime_type,size_bytes)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [newId(), reviewId, req.user.id, item.objectKey, item.mediaType, item.mimeType, item.sizeBytes]
      );
    }

    const media = await client.query('SELECT id,object_key,media_type,mime_type,size_bytes FROM review_media WHERE review_id=$1 ORDER BY created_at', [reviewId]);
    await client.query(
      'INSERT INTO point_wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [req.user.id]
    );
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    const monthlyRewards = await client.query(
      "SELECT COUNT(*)::int AS count FROM point_transactions WHERE user_id=$1 AND category='verified_review' AND created_at>=date_trunc('month',NOW())",
      [req.user.id]
    );
    let pointsAwarded = 0;
    if (monthlyRewards.rows[0].count < 4) {
      const reward = await creditPoints(
        client,req.user.id,25,'verified_review','Verified meetup review reward',
        'verified-review:'+reviewId,{reviewId,matchId:match.id}
      );
      if (reward.credited) pointsAwarded = 25;
    }
    return { ...inserted.rows[0], subjectUserId: subjectId, media: media.rows, pointsAwarded };
    });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'You have already left a review for this meetup.' });
    throw error;
  }

  if (review.error) return res.status(409).json({ error: review.error });
  return res.status(201).json({ review });
});

export default router;
