import admin from 'firebase-admin';

function serviceAccountFromEnv() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is required to enable Firestore chat storage.');
  let value = raw;
  if (!raw.startsWith('{')) {
    try { value = Buffer.from(raw, 'base64').toString('utf8'); } catch {}
  }
  try { return JSON.parse(value); }
  catch { throw new Error('FIREBASE_SERVICE_ACCOUNT must contain valid service-account JSON (or base64-encoded JSON).'); }
}

const serviceAccount = serviceAccountFromEnv();
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
export const firestore = admin.firestore();
export const chatCollection = firestore.collection('seen_chat_conversations');
