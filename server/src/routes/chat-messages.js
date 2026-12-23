import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { chatCollection } from '../firebase.js';

const router = Router();
router.use(requireAuth);
const iso = value => value?.toDate ? value.toDate().toISOString() : (value || new Date().toISOString());
const messageCollection = id => chatCollection.doc(id).collection('messages');

router.get('/conversations', async (req,res) => {
  const snap=await chatCollection.where('participants','array-contains',req.user.id).get();
  const conversations=await Promise.all(snap.docs.map(async doc=>{
    const data=doc.data(), otherId=(data.participants||[]).find(id=>id!==req.user.id);
    const profile=await pool.query('SELECT username,display_name,avatar_url FROM profiles WHERE user_id=$1',[otherId]);
    const latest=await messageCollection(doc.id).orderBy('created_at','desc').limit(1).get();
    const m=latest.empty?null:latest.docs[0].data();
    return {id:doc.id,updated_at:iso(data.updated_at),other_user_id:otherId,
      username:profile.rows[0]?.username||'',display_name:profile.rows[0]?.display_name||'',
      avatar_url:profile.rows[0]?.avatar_url||null,latest_message:m?.body||null,latest_message_at:m?iso(m.created_at):null};
  }));
  conversations.sort((a,b)=>new Date(b.updated_at)-new Date(a.updated_at));
  return res.json({conversations});
});

router.post('/conversations', async (req,res) => {
  const parsed=z.object({otherUserId:z.string().uuid()}).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'Choose a valid conversation partner.'});
  const other=parsed.data.otherUserId;
  if(other===req.user.id) return res.status(400).json({error:'You cannot message yourself.'});
  const exists=await pool.query('SELECT id FROM users WHERE id=$1 AND is_active=TRUE',[other]);
  if(!exists.rowCount) return res.status(404).json({error:'Member not found.'});
  const participants=[req.user.id,other].sort();
  const existing=await chatCollection.where('participants','==',participants).limit(1).get();
  const ref=existing.empty?chatCollection.doc(newId()):existing.docs[0].ref;
  const now=new Date();
  if(existing.empty) await ref.set({id:ref.id,participants,created_at:now,updated_at:now});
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

router.post('/conversations/:id/messages', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id), body=z.object({body:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID and message text are required.'});
  const ref=chatCollection.doc(params.data), doc=await ref.get();
  if(!doc.exists||!(doc.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const now=new Date(), message={id:newId(),conversation_id:params.data,sender_id:req.user.id,body:body.data.body,created_at:now};
  const batch=ref.firestore.batch(); batch.set(messageCollection(params.data).doc(message.id),message); batch.update(ref,{updated_at:now}); await batch.commit();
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
  const now=new Date(), userMessage={id:newId(),conversation_id:params.data,sender_id:req.user.id,body:body.data.body,created_at:now}, botMessage={id:newId(),conversation_id:params.data,sender_id:botId,body:body.data.reply,created_at:new Date(now.getTime()+1)};
  const batch=ref.firestore.batch(); batch.set(messageCollection(params.data).doc(userMessage.id),userMessage); batch.set(messageCollection(params.data).doc(botMessage.id),botMessage); batch.update(ref,{updated_at:botMessage.created_at}); await batch.commit();
  return res.status(201).json({userMessage:{...userMessage,created_at:now.toISOString()},botMessage:{...botMessage,created_at:botMessage.created_at.toISOString()}});
});

router.post('/conversations/:id/demo-reply', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id), body=z.object({body:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID and reply text are required.'});
  const ref=chatCollection.doc(params.data), doc=await ref.get();
  if(!doc.exists||!(doc.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const botId=(doc.data().participants||[]).find(id=>id!==req.user.id), bot=await pool.query('SELECT account_type FROM users WHERE id=$1',[botId]);
  if(!bot.rowCount||bot.rows[0].account_type!=='bot') return res.status(403).json({error:'Demo replies are only enabled for SEEN demo bot profiles.'});
  const now=new Date(),message={id:newId(),conversation_id:params.data,sender_id:botId,body:body.data.body,created_at:now};
  const batch=ref.firestore.batch();batch.set(messageCollection(params.data).doc(message.id),message);batch.update(ref,{updated_at:now});await batch.commit();
  return res.status(201).json({message:{...message,created_at:now.toISOString()}});
});
export default router;
