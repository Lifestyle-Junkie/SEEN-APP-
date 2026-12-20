import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { creditPoints, debitPoints, ensureWallet } from '../points.js';

const router = Router();
router.use(requireAuth);

const boostOptions = new Map([
  [30,125], [60,225], [180,550], [360,950], [720,1650], [1440,2700]
]);

router.get('/wallet', async (req, res) => {
  const wallet = await withTransaction(async client => {
    const balance = await ensureWallet(client, req.user.id);
    const transactions = await client.query(
      'SELECT id,amount,category,description,created_at FROM point_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30',
      [req.user.id]
    );
    const boost = await client.query(
      'SELECT id,duration_minutes,points_spent,starts_at,ends_at FROM point_boosts WHERE user_id=$1 AND ends_at>NOW() ORDER BY ends_at DESC LIMIT 1',
      [req.user.id]
    );
    const today = new Date().toISOString().slice(0,10);
    const keys = await client.query(
      'SELECT idempotency_key FROM point_transactions WHERE user_id=$1 AND idempotency_key IN ($2,$3,$4)',
      [req.user.id,'daily-checkin:'+today,'profile-bio-complete','profile-interests-complete']
    );
    const claimed = new Set(keys.rows.map(row => row.idempotency_key));
    const active = boost.rows[0];
    return {
      balance: Number(balance.balance),
      lifetimeEarned: Number(balance.lifetime_earned),
      transactions: transactions.rows.map(row => ({
        id: row.id, amount: row.amount, category: row.category,
        description: row.description, createdAt: row.created_at
      })),
      rewards: {
        dailyCheckin: claimed.has('daily-checkin:'+today),
        bio: claimed.has('profile-bio-complete'),
        interests: claimed.has('profile-interests-complete')
      },
      activeBoost: active ? {
        id: active.id, durationMinutes: active.duration_minutes,
        pointsSpent: active.points_spent, startsAt: active.starts_at, endsAt: active.ends_at
      } : null
    };
  });
  return res.json({ wallet });
});

router.post('/claim', async (req, res) => {
  const parsed = z.object({ kind: z.enum(['daily','bio','interests']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a valid points reward.' });

  const claim = await withTransaction(async client => {
    let amount, category, description, key;
    if (parsed.data.kind === 'daily') {
      amount = 10;
      category = 'daily_checkin';
      description = 'Daily check-in';
      key = 'daily-checkin:' + new Date().toISOString().slice(0,10);
    } else {
      const result = await client.query(
        'SELECT bio,interests FROM profiles WHERE user_id=$1 FOR UPDATE',
        [req.user.id]
      );
      const profile = result.rows[0];
      if (!profile) return { error: 'Your profile could not be found.' };
      if (parsed.data.kind === 'bio') {
        if (String(profile.bio || '').trim().length < 35) {
          return { error: 'Add at least 35 characters to your bio before claiming this reward.' };
        }
        amount = 40;
        category = 'profile_completion';
        description = 'Completed profile bio';
        key = 'profile-bio-complete';
      } else {
        const interests = Array.isArray(profile.interests)
          ? [...new Set(profile.interests.map(value => String(value).trim().toLowerCase()).filter(Boolean))]
          : [];
        if (interests.length < 3) return { error: 'Add at least 3 interests before claiming this reward.' };
        amount = 25;
        category = 'profile_completion';
        description = 'Added 3 profile interests';
        key = 'profile-interests-complete';
      }
    }
    const credited = await creditPoints(client,req.user.id,amount,category,description,key,{reward:parsed.data.kind});
    if (!credited.credited) return { alreadyClaimed:true,balance:Number(credited.wallet.balance) };
    return { awarded:amount,balance:Number(credited.wallet.balance) };
  });

  if (claim.error) return res.status(409).json({ error:claim.error });
  if (claim.alreadyClaimed) return res.status(409).json({ error:'You have already claimed this reward.',balance:claim.balance });
  return res.status(201).json(claim);
});

router.post('/actions', async (req, res) => {
  const parsed = z.object({
    page:z.enum(['explore','discover']),
    profileId:z.string().trim().min(1).max(100),
    action:z.enum(['like','nope'])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error:'Swipe details are invalid.' });
  const result = await pool.query(
    'INSERT INTO point_discovery_actions (id,user_id,page,profile_id,action) VALUES ($1,$2,$3,$4,$5) RETURNING id,page,profile_id,action,created_at',
    [newId(),req.user.id,parsed.data.page,parsed.data.profileId,parsed.data.action]
  );
  return res.status(201).json({ action:result.rows[0] });
});

router.post('/rewind', async (req, res) => {
  const result = await withTransaction(async client => {
    const latest = await client.query(
      'SELECT id,page,profile_id,action FROM point_discovery_actions WHERE user_id=$1 AND reversed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
      [req.user.id]
    );
    if (!latest.rowCount) return { error:'There is no recent swipe to rewind.' };
    const action = latest.rows[0];
    if (action.action !== 'nope') return { error:'Rewind only works on your most recent NOPE.' };

    const debit = await debitPoints(
      client,req.user.id,100,'rewind','Rewound your last NOPE','rewind:'+action.id,
      {page:action.page,profileId:action.profile_id}
    );
    if (debit.insufficient) return { insufficient:true,balance:Number(debit.wallet.balance) };
    await client.query('UPDATE point_discovery_actions SET reversed_at=NOW() WHERE id=$1',[action.id]);
    return {
      action:{id:action.id,page:action.page,profileId:action.profile_id},
      balance:Number(debit.wallet.balance)
    };
  });
  if (result.error) return res.status(409).json({ error:result.error });
  if (result.insufficient) return res.status(402).json({ error:'You need 100 points to rewind.',balance:result.balance });
  return res.json(result);
});

router.post('/boost', async (req, res) => {
  const parsed = z.object({ durationMinutes:z.number().int() }).strict().safeParse(req.body);
  if (!parsed.success || !boostOptions.has(parsed.data.durationMinutes)) {
    return res.status(400).json({ error:'Choose one of the available Front & Center durations.' });
  }
  const durationMinutes = parsed.data.durationMinutes;
  const price = boostOptions.get(durationMinutes);

  const result = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    const existing = await client.query(
      'SELECT id,ends_at FROM point_boosts WHERE user_id=$1 AND ends_at>NOW() ORDER BY ends_at DESC LIMIT 1 FOR UPDATE',
      [req.user.id]
    );
    if (existing.rowCount) return { active:true,endsAt:existing.rows[0].ends_at };

    const boostId = newId();
    const debit = await debitPoints(
      client,req.user.id,price,'front_and_center_boost',
      'Front & Center on Explore + Discover',
      'front-center-boost:'+boostId,{durationMinutes}
    );
    if (debit.insufficient) return { insufficient:true,balance:Number(debit.wallet.balance) };

    const inserted = await client.query(
      "INSERT INTO point_boosts (id,user_id,duration_minutes,points_spent,starts_at,ends_at) VALUES ($1,$2,$3,$4,NOW(),NOW()+($3 * INTERVAL '1 minute')) RETURNING id,duration_minutes,points_spent,starts_at,ends_at",
      [boostId,req.user.id,durationMinutes,price]
    );
    const row = inserted.rows[0];
    return {
      boost:{id:row.id,durationMinutes:row.duration_minutes,pointsSpent:row.points_spent,startsAt:row.starts_at,endsAt:row.ends_at},
      balance:Number(debit.wallet.balance)
    };
  });

  if (result.active) return res.status(409).json({ error:'Your Front & Center boost is already active.',endsAt:result.endsAt });
  if (result.insufficient) return res.status(402).json({ error:'You do not have enough points for this boost.',balance:result.balance });
  return res.status(201).json(result);
});

export default router;
