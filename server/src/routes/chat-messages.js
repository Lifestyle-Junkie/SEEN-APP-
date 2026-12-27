import { Router } from 'express';
import { z } from 'zod';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';
import { pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { chatCollection, FieldValue } from '../firebase.js';

const router = Router();
router.use(requireAuth);
const mediaS3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

async function firstProfilePhotoUrl(userId, fallbackUrl) {
  if (!mediaS3 || !userId) return fallbackUrl || null;
  try {
    const photo = await pool.query(
      'SELECT object_key FROM profile_photos WHERE user_id=$1 ORDER BY position ASC LIMIT 1',
      [userId]
    );
    if (!photo.rowCount) return fallbackUrl || null;
    return await getSignedUrl(mediaS3, new GetObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: photo.rows[0].object_key
    }), { expiresIn: 900 });
  } catch (error) {
    console.warn('[SEEN_CHAT_AVATAR] Could not sign the member profile photo:', error?.message || error);
    return fallbackUrl || null;
  }
}
const iso = value => value?.toDate ? value.toDate().toISOString() : (value || new Date().toISOString());
const messageCollection = id => chatCollection.doc(id).collection('messages');
const millis = value => value?.toMillis ? value.toMillis() : new Date(value || 0).getTime();
const chatLog = (event, fields = {}) => console.log('[SEEN_CHAT_SYNC]', JSON.stringify({
  event, uid: fields.uid || null, conversationId: fields.conversationId || null,
  participants: fields.participants || null, messageCount: fields.messageCount ?? null,
  firestoreCollection: 'seen_chat_conversations', at: new Date().toISOString()
}));
const logFirestoreFailure = (event, error, fields = {}) => {
  console.error('[SEEN_CHAT_SYNC_ERROR]', JSON.stringify({
    event, uid: fields.uid || null, conversationId: fields.conversationId || null,
    code: error?.code || null, message: error?.message || String(error),
    at: new Date().toISOString()
  }));
};


/**
 * Authenticated server-sent events stream. Firestore is the message source of
 * truth; this stream forwards new conversation activity to open SEEN tabs.
 */
router.get('/events', (req, res) => {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();

  let closed = false;
  let initialized = false;
  const lastUpdatedAt = new Map();
  const emittedMessageIds = new Set();
  const send = (event, payload) => {
    if (closed || res.destroyed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  send('connected', { connected: true });

  const keepAlive = setInterval(() => {
    if (!closed && !res.destroyed) res.write(': keep-alive\n\n');
  }, 25000);

  const unsubscribe = chatCollection
    .where('participants', 'array-contains', req.user.id)
    .onSnapshot(snapshot => {
      if (!initialized) {
        snapshot.docs.forEach(doc => lastUpdatedAt.set(doc.id, millis(doc.data().updated_at)));
        initialized = true;
        send('ready', { connected: true });
        return;
      }

      snapshot.docChanges().forEach(change => {
        const conversationId = change.doc.id;
        const data = change.doc.data();
        const updatedAt = millis(data.updated_at);
        const previousUpdatedAt = lastUpdatedAt.get(conversationId) || 0;
        lastUpdatedAt.set(conversationId, updatedAt);
        if (change.type !== 'modified' || updatedAt <= previousUpdatedAt) return;

        void (async () => {
          // Read every message after the last observed conversation update. This
          // prevents rapid successive sends from collapsing into only the latest message.
          const freshMessages = await messageCollection(conversationId)
            .where('created_at', '>', new Date(previousUpdatedAt))
            .orderBy('created_at', 'asc')
            .get();
          for (const messageDoc of freshMessages.docs) {
            const rawMessage = messageDoc.data();
            if (emittedMessageIds.has(rawMessage.id)) continue;
            emittedMessageIds.add(rawMessage.id);
            const otherUserId = (data.participants || []).find(id => id !== req.user.id) || null;
            let senderName = 'SEEN member';
            if (rawMessage.sender_id === req.user.id) {
              senderName = req.user.display_name || req.user.username || 'You';
            } else {
              const sender = await pool.query(
                'SELECT display_name,username FROM profiles WHERE user_id=$1',
                [rawMessage.sender_id]
              );
              senderName = sender.rows[0]?.display_name || sender.rows[0]?.username || 'SEEN member';
            }
            const message = {
              ...rawMessage,
              created_at: iso(rawMessage.created_at),
              edited_at: rawMessage.edited_at ? iso(rawMessage.edited_at) : null
            };
            send('message', {
              conversationId,
              senderId: rawMessage.sender_id,
              senderName,
              otherUserId: rawMessage.sender_id === req.user.id ? otherUserId : rawMessage.sender_id,
              unreadCount: Number((data.unread_counts || {})[req.user.id] || 0),
              message
            });
          }
        })().catch(error => {
          console.error('[SEEN_CHAT_STREAM] Could not forward a message update:', error?.message || error);
        });
      });
    }, error => {
      console.error('[SEEN_CHAT_STREAM] Firestore listener failed:', error?.message || error);
      send('stream-error', { error: 'The live chat connection was interrupted.' });
      res.end();
    });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    unsubscribe();
  };
  res.on('close', cleanup);
  req.on('aborted', cleanup);
});

router.get('/conversations', async (req,res) => {
  chatLog('list_conversations_start', {uid:req.user.id});
  const snap=await chatCollection.where('participants','array-contains',req.user.id).get();
  chatLog('list_conversations_success', {uid:req.user.id,messageCount:snap.size});
  const conversations=(await Promise.all(snap.docs.map(async doc=>{
    const data=doc.data();
    if ((data.hidden_for || []).includes(req.user.id)) return null;
    const otherId=(data.participants||[]).find(id=>id!==req.user.id);
    const profile=await pool.query('SELECT username,display_name,avatar_url FROM profiles WHERE user_id=$1',[otherId]);
    const latest=await messageCollection(doc.id).orderBy('created_at','desc').limit(1).get();
    const m=latest.empty?null:latest.docs[0].data();
    const avatarUrl=await firstProfilePhotoUrl(otherId,profile.rows[0]?.avatar_url||null);
    return {id:doc.id,updated_at:iso(data.updated_at),other_user_id:otherId,
      username:profile.rows[0]?.username||'',display_name:profile.rows[0]?.display_name||'',
      avatar_url:avatarUrl,latest_message:m?.body||null,latest_message_at:m?iso(m.created_at):null,
      unread_count:Number((data.unread_counts||{})[req.user.id]||0)};
  }))).filter(Boolean);
  conversations.sort((a,b)=>new Date(b.updated_at)-new Date(a.updated_at));
  return res.json({conversations});
});

router.post('/conversations', async (req,res) => {
  const parsed=z.object({otherUserId:z.string().uuid()}).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'Choose a valid conversation partner.'});
  const other=parsed.data.otherUserId;
  if(other===req.user.id) return res.status(400).json({error:'You cannot message yourself.'});
  const exists=await pool.query(
    'SELECT id,account_type,email_verified_at FROM users WHERE id=$1 AND is_active=TRUE',
    [other]
  );
  if(!exists.rowCount) return res.status(404).json({error:'Member not found.'});

  // Registered members can open a real chat only after the pair has mutually liked
  // each other. Demo bot conversations remain available for the existing demo flow.
  if(exists.rows[0].account_type==='registered') {
    const current=await pool.query(
      'SELECT account_type,email_verified_at FROM users WHERE id=$1 AND is_active=TRUE',
      [req.user.id]
    );
    if(!current.rowCount || current.rows[0].account_type!=='registered' ||
       !current.rows[0].email_verified_at || !exists.rows[0].email_verified_at) {
      return res.status(403).json({error:'Only verified SEEN members can start a member conversation.'});
    }
    const mutualMatch=await pool.query(
      `SELECT id FROM matches
        WHERE status='accepted'
          AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))
        ORDER BY created_at DESC LIMIT 1`,
      [req.user.id,other]
    );
    if(!mutualMatch.rowCount) {
      return res.status(403).json({error:'You can message this member after you both like each other.'});
    }
  }

  const participants=[req.user.id,other].sort();
  const existing=await chatCollection.where('participants','==',participants).limit(1).get();
  const ref=existing.empty?chatCollection.doc(newId()):existing.docs[0].ref;
  const now=new Date();
  if(existing.empty) {
    try { await ref.set({id:ref.id,participants,created_at:now,updated_at:now,unread_counts:{[participants[0]]:0,[participants[1]]:0},hidden_for:[]}); chatLog('conversation_created', {uid:req.user.id,conversationId:ref.id,participants}); }
    catch(error) { logFirestoreFailure('conversation_create_failed',error,{uid:req.user.id,conversationId:ref.id}); throw error; }
  } else {
    await ref.update({hidden_for:FieldValue.arrayRemove(req.user.id)});
    chatLog('conversation_found', {uid:req.user.id,conversationId:ref.id,participants});
  }
  return res.status(201).json({conversation:{id:ref.id,user_one_id:participants[0],user_two_id:participants[1],created_at:now.toISOString(),updated_at:now.toISOString()}});
});

router.get('/conversations/:id/messages', async (req,res) => {
  const parsed=z.string().uuid().safeParse(req.params.id);
  if(!parsed.success) return res.status(400).json({error:'Conversation ID is invalid.'});
  const ref=chatCollection.doc(parsed.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const snap=await messageCollection(parsed.data).orderBy('created_at','asc').limit(2000).get();
  const messages=snap.docs.map(d=>({...d.data(),created_at:iso(d.data().created_at),edited_at:d.data().edited_at?iso(d.data().edited_at):null}));
  return res.json({messages});
});


router.post('/conversations/:id/read', async (req,res) => {
  const parsed=z.string().uuid().safeParse(req.params.id);
  if(!parsed.success) return res.status(400).json({error:'Conversation ID is invalid.'});
  const ref=chatCollection.doc(parsed.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  await ref.update({[`unread_counts.${req.user.id}`]:0});
  return res.json({success:true,unreadCount:0});
});

async function hideConversationForUser(req,res) {
  const parsed=z.string().uuid().safeParse(req.params.id);
  if(!parsed.success) return res.status(400).json({error:'Conversation ID is invalid.'});
  const ref=chatCollection.doc(parsed.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  await ref.update({
    hidden_for:FieldValue.arrayUnion(req.user.id),
    [`unread_counts.${req.user.id}`]:0
  });
  return res.json({success:true,hidden:true,conversationId:parsed.data});
}

router.delete('/conversations/:id', hideConversationForUser);
// POST alias works consistently with the app's same-origin mobile web views.
router.post('/conversations/:id/delete', hideConversationForUser);

router.post('/conversations/:id/messages', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id), body=z.object({body:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID and message text are required.'});
  const ref=chatCollection.doc(params.data), doc=await ref.get();
  if(!doc.exists||!(doc.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const recipientId=(doc.data().participants||[]).find(id=>id!==req.user.id);
  const now=new Date(Math.max(Date.now(),millis(doc.data().updated_at)+1));
  const message={id:newId(),conversation_id:params.data,sender_id:req.user.id,body:body.data.body,created_at:now};
  const batch=ref.firestore.batch();
  batch.set(messageCollection(params.data).doc(message.id),message);
  batch.update(ref,{updated_at:new Date(now.getTime()+1),[`unread_counts.${recipientId}`]:FieldValue.increment(1),hidden_for:FieldValue.arrayRemove(req.user.id,recipientId)});
  try { await batch.commit(); chatLog('message_save_success', {uid:req.user.id,conversationId:params.data,messageCount:1}); }
  catch(error) { logFirestoreFailure('message_save_failed',error,{uid:req.user.id,conversationId:params.data}); throw error; }
  return res.status(201).json({message:{...message,created_at:now.toISOString()}});
});

router.post('/conversations/:id/demo-exchange', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  const body=z.object({body:z.string().trim().min(1).max(10000),reply:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID, message, and reply are required.'});
  const ref=chatCollection.doc(params.data), doc=await ref.get();
  if(!doc.exists||!(doc.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const botId=(doc.data().participants||[]).find(id=>id!==req.user.id);
  const bot=await pool.query('SELECT account_type FROM users WHERE id=$1',[botId]);
  if(!bot.rowCount||bot.rows[0].account_type!=='bot') return res.status(403).json({error:'Demo exchanges are only enabled for SEEN demo bot profiles.'});
  const now=new Date(Math.max(Date.now(),millis(doc.data().updated_at)+1));
  const userMessage={id:newId(),conversation_id:params.data,sender_id:req.user.id,body:body.data.body,created_at:now};
  const botMessage={id:newId(),conversation_id:params.data,sender_id:botId,body:body.data.reply,created_at:new Date(now.getTime()+1)};
  const batch=ref.firestore.batch();
  batch.set(messageCollection(params.data).doc(userMessage.id),userMessage);
  batch.set(messageCollection(params.data).doc(botMessage.id),botMessage);
  batch.update(ref,{updated_at:new Date(botMessage.created_at.getTime()+1),[`unread_counts.${botId}`]:FieldValue.increment(1),[`unread_counts.${req.user.id}`]:FieldValue.increment(1),hidden_for:FieldValue.arrayRemove(req.user.id,botId)});
  try { await batch.commit(); chatLog('demo_exchange_save_success', {uid:req.user.id,conversationId:params.data,participants:doc.data().participants,messageCount:2}); }
  catch(error) { logFirestoreFailure('demo_exchange_save_failed',error,{uid:req.user.id,conversationId:params.data}); throw error; }
  return res.status(201).json({userMessage:{...userMessage,created_at:now.toISOString()},botMessage:{...botMessage,created_at:botMessage.created_at.toISOString()}});
});

router.post('/conversations/:id/demo-reply', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id), body=z.object({body:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID and reply text are required.'});
  const ref=chatCollection.doc(params.data), doc=await ref.get();
  if(!doc.exists||!(doc.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const botId=(doc.data().participants||[]).find(id=>id!==req.user.id), bot=await pool.query('SELECT account_type FROM users WHERE id=$1',[botId]);
  if(!bot.rowCount||bot.rows[0].account_type!=='bot') return res.status(403).json({error:'Demo replies are only enabled for SEEN demo bot profiles.'});
  const now=new Date(Math.max(Date.now(),millis(doc.data().updated_at)+1));
  const message={id:newId(),conversation_id:params.data,sender_id:botId,body:body.data.body,created_at:now};
  const batch=ref.firestore.batch();
  batch.set(messageCollection(params.data).doc(message.id),message);
  batch.update(ref,{updated_at:new Date(now.getTime()+1),[`unread_counts.${req.user.id}`]:FieldValue.increment(1),hidden_for:FieldValue.arrayRemove(req.user.id)});
  try { await batch.commit(); chatLog('demo_reply_save_success', {uid:req.user.id,conversationId:params.data,participants:doc.data().participants,messageCount:1}); }
  catch(error) { logFirestoreFailure('demo_reply_save_failed',error,{uid:req.user.id,conversationId:params.data}); throw error; }
  return res.status(201).json({message:{...message,created_at:now.toISOString()}});
});
export default router;
