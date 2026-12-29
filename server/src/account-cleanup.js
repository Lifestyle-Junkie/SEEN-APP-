import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { config } from './config.js';
import { pool } from './db.js';
import { aiGenerationCollection, chatCollection, firestore } from './firebase.js';

const s3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

async function deleteStoredFiles(userId, extraKeys) {
  if (!s3) return;
  const removeKeys = async keys => {
    for (let start = 0; start < keys.length; start += 1000) {
      const result = await s3.send(new DeleteObjectsCommand({
        Bucket: config.S3_BUCKET,
        Delete: { Quiet: true, Objects: keys.slice(start, start + 1000).map(Key => ({ Key })) }
      }));
      if (result.Errors?.length) throw new Error(`${result.Errors.length} stored files could not be deleted.`);
    }
  };
  let ContinuationToken;
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: config.S3_BUCKET, Prefix: `members/${userId}/`, ContinuationToken
    }));
    await removeKeys((page.Contents || []).map(item => item.Key));
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  await removeKeys(extraKeys);
}

async function deleteConversations(userId) {
  const conversations = await chatCollection.where('participants', 'array-contains', userId).get();
  for (const conversation of conversations.docs) await firestore.recursiveDelete(conversation.ref);
}

async function deleteAiJobs(userId) {
  const jobs = await aiGenerationCollection.where('owner_id', '==', userId).get();
  for (const job of jobs.docs) await job.ref.delete();
}

// Files other members attached to reviews of this person. Read these before the
// account row is deleted, because the review rows disappear with it.
export async function reviewFilesAbout(userId) {
  const result = await pool.query(
    `SELECT rm.object_key FROM review_media rm
       JOIN reviews r ON r.id=rm.review_id WHERE r.subject_user_id=$1`,
    [userId]
  );
  return result.rows.map(row => row.object_key);
}

// Erase what PostgreSQL's cascading delete cannot reach. Each part runs even if
// another fails, and a failure never brings a deleted account back.
export async function eraseMemberData(userId, reviewFiles = []) {
  const parts = {
    conversations: deleteConversations(userId),
    files: deleteStoredFiles(userId, reviewFiles),
    aiJobs: deleteAiJobs(userId)
  };
  const names = Object.keys(parts);
  const results = await Promise.allSettled(Object.values(parts));
  const failed = names.filter((_, index) => results[index].status === 'rejected');
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error('[SEEN_ACCOUNT_CLEANUP] Not erased:', names[index], 'member', userId, result.reason?.message || result.reason);
    }
  });
  return { failed };
}
