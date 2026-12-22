import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';

const router = Router();
router.use(requireAuth);

router.get('/conversations', async (req,res) => {
  const result=await pool.query(
    `SELECT c.id,c.updated_at,
            CASE WHEN c.user_one_id=$1 THEN c.user_two_id ELSE c.user_one_id END AS other_user_id,
            p.username,p.display_name,p.avatar_url,
            (SELECT m.body FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message,
            (SELECT m.created_at FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message_at
       FROM chat_conversations c
       JOIN profiles p ON p.user_id=CASE WHEN c.user_one_id=$1 THEN c.user_two_id ELSE c.user_one_id END
      WHERE c.user_one_id=$1 OR c.user_two_id=$1
      ORDER BY c.updated_at DESC`,[req.user.id]);
  return res.json({conversations:result.rows});
});

router.post('/conversations', async (req,res) => {
  const parsed=z.object({otherUserId:z.string().uuid()}).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'Choose a valid conversation partner.'});
  const other=parsed.data.otherUserId;
  if(other===req.user.id) return res.status(400).json({error:'You cannot message yourself.'});
  const exists=await pool.query('SELECT id FROM users WHERE id=$1 AND is_active=TRUE',[other]);
  if(!exists.rowCount) return res.status(404).json({error:'Member not found.'});
  const [one,two]=[req.user.id,other].sort();
  const result=await pool.query(
    `INSERT INTO chat_conversations (id,user_one_id,user_two_id) VALUES ($1,$2,$3)
     ON CONFLICT (user_one_id,user_two_id) DO UPDATE SET updated_at=chat_conversations.updated_at
     RETURNING id,user_one_id,user_two_id,created_at,updated_at`,[newId(),one,two]);
  return res.status(201).json({conversation:result.rows[0]});
});

router.get('/conversations/:id/messages', async (req,res) => {
  const parsed=z.string().uuid().safeParse(req.params.id);
  if(!parsed.success) return res.status(400).json({error:'Conversation ID is invalid.'});
  const conversation=await pool.query(
    'SELECT id,user_one_id,user_two_id FROM chat_conversations WHERE id=$1 AND (user_one_id=$2 OR user_two_id=$2)',
    [parsed.data,req.user.id]);
  if(!conversation.rowCount) return res.status(404).json({error:'Conversation not found.'});
  const messages=await pool.query(
    `SELECT m.id,m.sender_id,m.body,m.created_at,m.edited_at,p.username,p.display_name
       FROM chat_messages m LEFT JOIN profiles p ON p.user_id=m.sender_id
      WHERE m.conversation_id=$1 ORDER BY m.created_at ASC LIMIT 2000`,[parsed.data]);
  return res.json({messages:messages.rows});
});

router.post('/conversations/:id/messages', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  const body=z.object({body:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID and message text are required.'});
  const result=await withTransaction(async client=>{
    const conversation=await client.query(
      'SELECT id FROM chat_conversations WHERE id=$1 AND (user_one_id=$2 OR user_two_id=$2) FOR UPDATE',
      [params.data,req.user.id]);
    if(!conversation.rowCount) return null;
    const message=await client.query(
      'INSERT INTO chat_messages (id,conversation_id,sender_id,body) VALUES ($1,$2,$3,$4) RETURNING id,conversation_id,sender_id,body,created_at',
      [newId(),params.data,req.user.id,body.data.body]);
    await client.query('UPDATE chat_conversations SET updated_at=NOW() WHERE id=$1',[params.data]);
    return message.rows[0];
  });
  if(!result) return res.status(404).json({error:'Conversation not found.'});
  return res.status(201).json({message:result});
});


router.post('/conversations/:id/demo-exchange', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  const body=z.object({
    body:z.string().trim().min(1).max(10000),
    reply:z.string().trim().min(1).max(10000)
  }).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID, message, and reply are required.'});
  const result=await withTransaction(async client=>{
    const conversation=await client.query(
      `SELECT c.id,c.user_one_id,c.user_two_id,u.account_type AS one_type,v.account_type AS two_type
         FROM chat_conversations c JOIN users u ON u.id=c.user_one_id JOIN users v ON v.id=c.user_two_id
        WHERE c.id=$1 AND (c.user_one_id=$2 OR c.user_two_id=$2) FOR UPDATE OF c`,
      [params.data,req.user.id]);
    if(!conversation.rowCount) return {missing:true};
    const row=conversation.rows[0];
    const botId=row.user_one_id===req.user.id?row.user_two_id:row.user_one_id;
    const botType=row.user_one_id===req.user.id?row.two_type:row.one_type;
    if(botType!=='bot') return {notBot:true};
    const userMessage=await client.query(
      'INSERT INTO chat_messages (id,conversation_id,sender_id,body) VALUES ($1,$2,$3,$4) RETURNING id,conversation_id,sender_id,body,created_at',
      [newId(),params.data,req.user.id,body.data.body]);
    const botMessage=await client.query(
      'INSERT INTO chat_messages (id,conversation_id,sender_id,body) VALUES ($1,$2,$3,$4) RETURNING id,conversation_id,sender_id,body,created_at',
      [newId(),params.data,botId,body.data.reply]);
    await client.query('UPDATE chat_conversations SET updated_at=NOW() WHERE id=$1',[params.data]);
    return {userMessage:userMessage.rows[0],botMessage:botMessage.rows[0]};
  });
  if(result.missing) return res.status(404).json({error:'Conversation not found.'});
  if(result.notBot) return res.status(403).json({error:'Demo exchanges are only enabled for SEEN demo bot profiles.'});
  return res.status(201).json(result);
});

router.post('/conversations/:id/demo-reply', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  const body=z.object({body:z.string().trim().min(1).max(10000)}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Conversation ID and reply text are required.'});
  const result=await withTransaction(async client=>{
    const conversation=await client.query(
      `SELECT c.id,c.user_one_id,c.user_two_id,u.account_type AS one_type,v.account_type AS two_type
         FROM chat_conversations c JOIN users u ON u.id=c.user_one_id JOIN users v ON v.id=c.user_two_id
        WHERE c.id=$1 AND (c.user_one_id=$2 OR c.user_two_id=$2) FOR UPDATE OF c`,
      [params.data,req.user.id]);
    if(!conversation.rowCount) return {missing:true};
    const row=conversation.rows[0];
    const botId=row.user_one_id===req.user.id?row.user_two_id:row.user_one_id;
    const botType=row.user_one_id===req.user.id?row.two_type:row.one_type;
    if(botType!=='bot') return {notBot:true};
    const message=await client.query(
      'INSERT INTO chat_messages (id,conversation_id,sender_id,body) VALUES ($1,$2,$3,$4) RETURNING id,conversation_id,sender_id,body,created_at',
      [newId(),params.data,botId,body.data.body]);
    await client.query('UPDATE chat_conversations SET updated_at=NOW() WHERE id=$1',[params.data]);
    return {message:message.rows[0]};
  });
  if(result.missing) return res.status(404).json({error:'Conversation not found.'});
  if(result.notBot) return res.status(403).json({error:'Demo replies are only enabled for SEEN demo bot profiles.'});
  return res.status(201).json({message:result.message});
});

export default router;
