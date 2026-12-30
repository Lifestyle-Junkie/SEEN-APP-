import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { config } from './config.js';
import { pool } from './db.js';
import { stableSignedUrl } from './storage.js';

// `large` fills a phone-sized card, `small` is for grids, lists and avatars.
// Copies sit beside the original, so deleting an account removes them too.
const SIZES = { large: { width: 900, quality: 76 }, small: { width: 420, quality: 72 } };
const variantKey = (objectKey, size) => `${objectKey}.${size}.webp`;

export async function makePhotoVariants(s3, objectKey, body = null) {
  const { default: sharp } = await import('sharp');
  if (!body) {
    const object = await s3.send(new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: objectKey }));
    body = await object.Body.transformToByteArray();
  }
  const resize = width => sharp(body).rotate().resize({ width, height: Math.round(width * 1.6), fit: 'inside', withoutEnlargement: true });
  await Promise.all(Object.entries(SIZES).map(async ([size, { width, quality }]) => {
    const image = await resize(width).webp({ quality }).toBuffer();
    await s3.send(new PutObjectCommand({
      Bucket: config.S3_BUCKET, Key: variantKey(objectKey, size), Body: image, ContentType: 'image/webp'
    }));
  }));
  const preview = (await resize(18).webp({ quality: 40 }).toBuffer()).toString('base64url');
  await pool.query(
    'INSERT INTO photo_variants (object_key,preview) VALUES ($1,$2) ON CONFLICT (object_key) DO NOTHING',
    [objectKey, preview]
  );
}

// Returns Map(objectKey -> { large, small }). The preview travels in the part of
// the address after `#`, which phones never send over the network. A photo whose
// copies are not ready yet simply uses the original.
export async function photoLinks(s3, objectKeys) {
  const keys = [...new Set(objectKeys.filter(Boolean))];
  const links = new Map();
  if (!s3 || !keys.length) return links;
  const found = await pool.query('SELECT object_key,preview FROM photo_variants WHERE object_key=ANY($1::text[])', [keys]);
  const previews = new Map(found.rows.map(row => [row.object_key, row.preview]));
  await Promise.all(keys.map(async key => {
    if (!previews.has(key)) {
      const url = await stableSignedUrl(s3, key);
      links.set(key, { large: url, small: url });
      return;
    }
    const [large, small] = await Promise.all(['large', 'small'].map(size => stableSignedUrl(s3, variantKey(key, size))));
    const preview = '#p=' + previews.get(key);
    links.set(key, { large: large + preview, small: small + preview });
  }));
  return links;
}

// Prepares photos that were uploaded before copies existed, one at a time.
export async function backfillPhotoVariants(s3) {
  const missing = await pool.query(
    `SELECT f.object_key FROM profile_photos f JOIN users u ON u.id=f.user_id
      WHERE u.is_active=TRUE AND NOT EXISTS (SELECT 1 FROM photo_variants v WHERE v.object_key=f.object_key)
      ORDER BY f.position LIMIT 5000`
  );
  let done = 0;
  for (const { object_key: key } of missing.rows) {
    try { await makePhotoVariants(s3, key); done += 1; }
    catch (error) { console.warn('[SEEN_PHOTOS] Could not prepare a photo:', error?.message || error); }
  }
  if (missing.rowCount) console.log(`[SEEN_PHOTOS] Prepared ${done} of ${missing.rowCount} earlier photos.`);
}
