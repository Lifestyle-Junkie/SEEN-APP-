import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from './config.js';

// A signed link normally contains the current second, so every API response used
// to hand the browser a brand-new URL and force it to download every photo again.
// Signing against a fixed 6-hour window keeps the URL identical, so photos are
// reused from the device cache. Links always have at least 6 hours left.
const SIGNING_WINDOW_MS = 6 * 60 * 60 * 1000;
export const PHOTO_URL_TTL_SECONDS = 12 * 60 * 60;
const MAX_CACHED_URLS = 5000;

let cachedWindow = 0;
const cachedUrls = new Map();

export async function stableSignedUrl(s3, objectKey, { mimeType = '', expiresIn = PHOTO_URL_TTL_SECONDS } = {}) {
  const windowStart = Math.floor(Date.now() / SIGNING_WINDOW_MS) * SIGNING_WINDOW_MS;
  if (windowStart !== cachedWindow || cachedUrls.size >= MAX_CACHED_URLS) {
    cachedUrls.clear();
    cachedWindow = windowStart;
  }
  const cacheKey = `${expiresIn}|${mimeType}|${objectKey}`;
  const cached = cachedUrls.get(cacheKey);
  if (cached) return cached;

  const url = await getSignedUrl(s3, new GetObjectCommand({
    Bucket: config.S3_BUCKET,
    Key: objectKey,
    ResponseCacheControl: `private, max-age=${PHOTO_URL_TTL_SECONDS}, immutable`,
    ...(mimeType ? { ResponseContentType: mimeType, ResponseContentDisposition: 'inline' } : {})
  }), { expiresIn, signingDate: new Date(windowStart) });
  if (cachedWindow === windowStart) cachedUrls.set(cacheKey, url);
  return url;
}
