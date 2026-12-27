import admin from 'firebase-admin';

function serviceAccountFromEnv() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is required to enable Firestore chat storage.');

  const candidates = [raw];
  // Railway values are sometimes pasted as a JSON string, escaped JSON, or base64 JSON.
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { candidates.push(JSON.parse(raw)); } catch {}
  }
  if (!raw.startsWith('{')) {
    try { candidates.push(Buffer.from(raw, 'base64').toString('utf8').trim()); } catch {}
  }
  for (const candidate of candidates) {
    try {
      let parsed = JSON.parse(candidate);
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
      if (parsed && parsed.project_id && parsed.client_email && parsed.private_key) {
        parsed.private_key = String(parsed.private_key).replace(/\\n/g, '\n');
        return parsed;
      }
    } catch {}
  }
  throw new Error('FIREBASE_SERVICE_ACCOUNT could not be parsed. Set it to the full Firebase Admin service-account JSON object (or base64 of that JSON), without extra text or smart quotes.');
}

const serviceAccount = serviceAccountFromEnv();
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
export const firestore = admin.firestore();
export const chatCollection = firestore.collection('seen_chat_conversations');
export const FieldValue = admin.firestore.FieldValue;

export const aiGenerationCollection = firestore.collection('seen_ai_generation_jobs');
