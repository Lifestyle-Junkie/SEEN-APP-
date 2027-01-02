import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { notBlockedSql } from '../blocks.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { chatCollection, FieldValue } from '../firebase.js';

const router = Router();
router.use(requireAuth);

const DAY_START_SQL = "(date_trunc('day',NOW() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York')";
const DAY_END_SQL = "((date_trunc('day',NOW() AT TIME ZONE 'America/New_York') + INTERVAL '1 day') AT TIME ZONE 'America/New_York')";

function quotaLimit(plan) {
  const tier=String(plan||'').toLowerCase();
  if (tier === 'ultra') return 10;
  if (tier === 'plus') return 5;
  return 3;
}

async function getQuota(client,userId,plan='free') {
  const result = await client.query(
    `SELECT COUNT(*)::int AS used
       FROM first_move_requests
      WHERE sender_id=$1 AND created_at>=${DAY_START_SQL}`,
    [userId]
  );
  const used=Number(result.rows[0]?.used||0);
  const limit=quotaLimit(plan);
  const reset=await client.query(`SELECT ${DAY_END_SQL} AS reset_at`);
  return {plan,used,limit,remaining:Math.max(0,limit-used),resetAt:reset.rows[0]?.reset_at||null};
}

async function ensureFirstMoveConversation(request) {
  const participants=[request.sender_id,request.recipient_id].sort();
  const existing=await chatCollection.where('participants','==',participants).limit(1).get();
  const conversationId=existing.empty ? (request.conversation_id || newId()) : existing.docs[0].id;
  const ref=chatCollection.doc(conversationId);
  const messageRef=ref.collection('messages').doc(request.id);
  const now=new Date();
  const message={
    id:request.id,
    conversation_id:conversationId,
    sender_id:request.sender_id,
    body:request.message,
    created_at:now,
    first_move_request_id:request.id
  };

  // The request UUID is the seeded message ID, so an accept retry cannot duplicate it.
  await chatCollection.firestore.runTransaction(async transaction=>{
    const [threadSnapshot,messageSnapshot]=await Promise.all([
      transaction.get(ref),
      transaction.get(messageRef)
    ]);
    if(messageSnapshot.exists) return;
    transaction.set(messageRef,message);
    if(threadSnapshot.exists) {
      transaction.update(ref,{
        updated_at:new Date(now.getTime()+1),
        [`unread_counts.${request.recipient_id}`]:FieldValue.increment(1),
        hidden_for:FieldValue.arrayRemove(request.sender_id,request.recipient_id)
      });
    } else {
      transaction.set(ref,{
        id:conversationId,
        participants,
        created_at:now,
        updated_at:new Date(now.getTime()+1),
        unread_counts:{[request.sender_id]:0,[request.recipient_id]:1},
        hidden_for:[]
      });
    }
  });

  await pool.query('UPDATE first_move_requests SET conversation_id=$2 WHERE id=$1',[request.id,conversationId]);
  return conversationId;
}

router.get('/', async (req,res)=>{
  await pool.query(
    `UPDATE first_move_requests
        SET status='expired',responded_at=COALESCE(responded_at,expires_at)
      WHERE status='pending' AND expires_at<=NOW()`
  );

  const [member,requests]=await Promise.all([
    pool.query(
      `SELECT p.gender,u.account_type,u.email_verified_at,COALESCE(um.plan,'free') AS plan
         FROM users u
         JOIN profiles p ON p.user_id=u.id
         LEFT JOIN user_memberships um
           ON um.user_id=u.id AND um.status='active'
          AND (um.current_period_end IS NULL OR um.current_period_end>NOW())
        WHERE u.id=$1 AND u.is_active=TRUE`,
      [req.user.id]
    ),
    pool.query(
      `SELECT r.id,r.sender_id,r.message,r.created_at,r.expires_at,
              p.display_name,p.username,p.avatar_url
         FROM first_move_requests r
         JOIN profiles p ON p.user_id=r.sender_id
         JOIN users u ON u.id=r.sender_id AND u.is_active=TRUE
        WHERE r.recipient_id=$1 AND r.status='pending' AND r.expires_at>NOW()
          AND ${notBlockedSql('r.sender_id','r.recipient_id')}
        ORDER BY r.created_at DESC LIMIT 100`,
      [req.user.id]
    )
  ]);
  const current=member.rows[0];
  let quota=null;
  if(current?.gender==='female' && current.account_type==='registered' && current.email_verified_at) {
    quota=await getQuota(pool,req.user.id,current.plan);
  }
  return res.json({requests:requests.rows,quota});
});

router.post('/', async (req,res)=>{
  const parsed=z.object({
    profileId:z.string().uuid(),
    message:z.string().trim().min(1).max(500)
  }).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'Write a First Move of 1–500 characters.'});

  const result=await withTransaction(async client=>{
    const senderResult=await client.query(
      `SELECT u.id,u.account_type,u.email_verified_at,p.gender,COALESCE(um.plan,'free') AS plan
         FROM users u
         JOIN profiles p ON p.user_id=u.id
         LEFT JOIN user_memberships um
           ON um.user_id=u.id AND um.status='active'
          AND (um.current_period_end IS NULL OR um.current_period_end>NOW())
        WHERE u.id=$1 AND u.is_active=TRUE
        FOR UPDATE OF u`,
      [req.user.id]
    );
    if(!senderResult.rowCount) { const e=new Error('Your SEEN account is not eligible to send a First Move.'); e.status=403; throw e; }
    const sender=senderResult.rows[0];
    if(sender.account_type!=='registered'||!sender.email_verified_at) { const e=new Error('Verify your SEEN account before sending a First Move.'); e.status=403; throw e; }
    if(sender.gender!=='female') { const e=new Error('First Move is currently available to women.'); e.status=403; throw e; }
    if(parsed.data.profileId===req.user.id) { const e=new Error('You cannot send a First Move to yourself.'); e.status=400; throw e; }

    const target=await client.query(
      `SELECT u.id FROM users u
        WHERE u.id=$2 AND u.is_active=TRUE AND u.account_type='registered'
          AND u.email_verified_at IS NOT NULL
          AND ${notBlockedSql('$1','u.id')}`,
      [req.user.id,parsed.data.profileId]
    );
    if(!target.rowCount) { const e=new Error('That member is unavailable for First Move requests.'); e.status=404; throw e; }

    const mutual=await client.query(
      `SELECT 1 FROM matches
        WHERE status='accepted'
          AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))
        LIMIT 1`,
      [req.user.id,parsed.data.profileId]
    );
    if(mutual.rowCount) { const e=new Error('You are already connected. Open Messages to continue the conversation.'); e.status=409; throw e; }

    const recent=await client.query(
      `SELECT created_at FROM first_move_requests
        WHERE sender_id=$1 AND recipient_id=$2 AND created_at>NOW()-INTERVAL '30 days'
        ORDER BY created_at DESC LIMIT 1`,
      [req.user.id,parsed.data.profileId]
    );
    if(recent.rowCount) { const e=new Error('You can send another First Move to this member 30 days after your last request.'); e.status=429; throw e; }

    const quota=await getQuota(client,req.user.id,sender.plan);
    if(quota.remaining<=0) { const e=new Error(`You have used all ${quota.limit} First Moves for today. Your limit resets at midnight Eastern.`); e.status=429; throw e; }

    const id=newId();
    const inserted=await client.query(
      `INSERT INTO first_move_requests
        (id,sender_id,recipient_id,message,status,expires_at,conversation_id)
       VALUES ($1,$2,$3,$4,'pending',NOW()+INTERVAL '24 hours',$5)
       RETURNING id,message,status,created_at,expires_at`,
      [id,req.user.id,parsed.data.profileId,parsed.data.message,newId()]
    );
    return {request:inserted.rows[0],quota:await getQuota(client,req.user.id,sender.plan)};
  });
  return res.status(201).json(result);
});

router.post('/:requestId/accept',async(req,res)=>{
  const parsed=z.string().uuid().safeParse(req.params.requestId);
  if(!parsed.success)return res.status(400).json({error:'First Move request ID is invalid.'});
  const request=await withTransaction(async client=>{
    const found=await client.query(
      `SELECT id,sender_id,recipient_id,message,status,expires_at,conversation_id
         FROM first_move_requests
        WHERE id=$1 AND recipient_id=$2
          AND ${notBlockedSql('sender_id','recipient_id')}
        FOR UPDATE`,
      [parsed.data,req.user.id]
    );
    if(!found.rowCount)return null;
    let row=found.rows[0];
    if(row.status==='pending' && new Date(row.expires_at)<=new Date()) {
      await client.query(
        `UPDATE first_move_requests SET status='expired',responded_at=COALESCE(responded_at,expires_at)
          WHERE id=$1`,
        [row.id]
      );
      return {expired:true};
    }
    if(row.status==='pending') {
      const updated=await client.query(
        `UPDATE first_move_requests SET status='accepted',accepted_at=NOW(),responded_at=NOW()
          WHERE id=$1 RETURNING id,sender_id,recipient_id,message,status,expires_at,conversation_id`,
        [row.id]
      );
      row=updated.rows[0];
    }
    if(row.status!=='accepted')return {unavailable:true};
    return row;
  });
  if(!request)return res.status(404).json({error:'First Move request not found.'});
  if(request.expired)return res.status(410).json({error:'This First Move expired after 24 hours.'});
  if(request.unavailable)return res.status(409).json({error:'This First Move is no longer available.'});

  const conversationId=await ensureFirstMoveConversation(request);
  const partner=await pool.query('SELECT p.display_name,p.username FROM profiles p WHERE p.user_id=$1',[request.sender_id]);
  return res.json({
    request:{id:request.id,status:'accepted',conversation_id:conversationId},
    conversation:{id:conversationId,other_user_id:request.sender_id},
    otherUser:{displayName:partner.rows[0]?.display_name||partner.rows[0]?.username||'SEEN member'}
  });
});

router.post('/:requestId/decline',async(req,res)=>{
  const parsed=z.string().uuid().safeParse(req.params.requestId);
  if(!parsed.success)return res.status(400).json({error:'First Move request ID is invalid.'});
  const result=await pool.query(
    `UPDATE first_move_requests SET status='declined',responded_at=NOW()
      WHERE id=$1 AND recipient_id=$2 AND status='pending' AND expires_at>NOW()
      RETURNING id,status`,
    [parsed.data,req.user.id]
  );
  if(!result.rowCount)return res.status(404).json({error:'Pending First Move request not found.'});
  return res.json({request:result.rows[0]});
});

export default router;
