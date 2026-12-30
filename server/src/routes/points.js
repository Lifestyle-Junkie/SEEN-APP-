import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { blocksWith } from '../blocks.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { creditPoints, debitPoints, ensureWallet } from '../points.js';

const router = Router();
router.use(requireAuth);

const gameQuestions = [
  { id:'planet',prompt:'Which planet is the largest in our solar system?',options:[{id:'a',text:'Mars'},{id:'b',text:'Jupiter'},{id:'c',text:'Venus'}],answerId:'b' },
  { id:'ocean',prompt:'Which ocean is the largest?',options:[{id:'a',text:'Pacific Ocean'},{id:'b',text:'Atlantic Ocean'},{id:'c',text:'Indian Ocean'}],answerId:'a' },
  { id:'color',prompt:'Which two colors make green when mixed?',options:[{id:'a',text:'Red and blue'},{id:'b',text:'Yellow and blue'},{id:'c',text:'Red and yellow'}],answerId:'b' },
  { id:'days',prompt:'How many days are in a leap year?',options:[{id:'a',text:'365'},{id:'b',text:'366'},{id:'c',text:'364'}],answerId:'b' },
  { id:'hexagon',prompt:'How many sides does a hexagon have?',options:[{id:'a',text:'Five'},{id:'b',text:'Seven'},{id:'c',text:'Six'}],answerId:'c' },
  { id:'light',prompt:'What is the closest star to Earth?',options:[{id:'a',text:'The Sun'},{id:'b',text:'Sirius'},{id:'c',text:'Polaris'}],answerId:'a' }
];

function shuffled(values) {
  const result = [...values];
  for (let index=result.length-1; index>0; index--) {
    const swap = Math.floor(Math.random()*(index+1));
    [result[index],result[swap]] = [result[swap],result[index]];
  }
  return result;
}

const boostPricePoints = [
  {minutes:1,points:10},
  {minutes:30,points:300},
  {minutes:60,points:550},
  {minutes:180,points:1200},
  {minutes:360,points:2000},
  {minutes:720,points:3500},
  {minutes:1440,points:6000}
];

function boostCostForMinutes(durationMinutes) {
  const duration = Math.max(1,Math.min(1440,Number(durationMinutes)||1));
  for (let index=1; index<boostPricePoints.length; index++) {
    const upper=boostPricePoints[index],lower=boostPricePoints[index-1];
    if (duration<=upper.minutes) {
      const progress=(duration-lower.minutes)/(upper.minutes-lower.minutes);
      return Math.ceil(lower.points+progress*(upper.points-lower.points));
    }
  }
  return 6000;
}
const dailyLoginRewardTrack = [
  { day:1, points:15, rewinds:0, spotlightMinutes:0, title:'15 points' },
  { day:2, points:5, rewinds:0, spotlightMinutes:0, title:'5 points' },
  { day:3, points:5, rewinds:5, spotlightMinutes:0, title:'5 free Rewinds + 5 points' },
  { day:4, points:0, rewinds:10, spotlightMinutes:0, title:'10 free Rewinds' },
  { day:5, points:0, rewinds:0, spotlightMinutes:30, title:'30-minute free Spotlight' },
  { day:6, points:5, rewinds:0, spotlightMinutes:0, title:'5 points' },
  { day:7, points:25, rewinds:0, spotlightMinutes:0, title:'25 points' }
];
const dailyRewardTimeZone = process.env.SEEN_DAILY_REWARD_TIME_ZONE || 'America/New_York';
if (!/^[A-Za-z0-9_+\/-]+$/.test(dailyRewardTimeZone)) throw new Error('SEEN_DAILY_REWARD_TIME_ZONE is not a valid time zone name.');
// Swipes and quiz plays reset at the same midnight as the daily rewards. The
// server clock is UTC, which used to reset them in the early evening.
const DAY_START_SQL = `(date_trunc('day',NOW() AT TIME ZONE '${dailyRewardTimeZone}') AT TIME ZONE '${dailyRewardTimeZone}')`;
function dailyRewardDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US',{
    timeZone:dailyRewardTimeZone,year:'numeric',month:'2-digit',day:'2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part=>[part.type,part.value]));
  return values.year+'-'+values.month+'-'+values.day;
}
function previousCalendarDate(dateKey) {
  const [year,month,day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year,month-1,day-1)).toISOString().slice(0,10);
}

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
    const today = dailyRewardDate();
    const keys = await client.query(
      'SELECT idempotency_key FROM point_transactions WHERE user_id=$1 AND idempotency_key IN ($2,$3,$4)',
      [req.user.id,'daily-checkin:'+today,'profile-bio-complete','profile-interests-complete']
    );
    const claimed = new Set(keys.rows.map(row => row.idempotency_key));
    const loginResult = await client.query(
      'SELECT streak_day,last_claim_date::text AS last_claim_date FROM user_daily_login_rewards WHERE user_id=$1',
      [req.user.id]
    );
    const loginRow = loginResult.rows[0] || {streak_day:0,last_claim_date:null};
    const lastClaimDate = loginRow.last_claim_date ? String(loginRow.last_claim_date).slice(0,10) : null;
    const yesterday = previousCalendarDate(today);
    const claimedToday = lastClaimDate === today;
    const continuedStreak = lastClaimDate === yesterday;
    const streakDay = Number(loginRow.streak_day || 0);
    const claimableDay = claimedToday ? null : (continuedStreak ? (streakDay % 7) + 1 : 1);
    const completedDays = claimedToday ? streakDay : (continuedStreak && streakDay < 7 ? streakDay : 0);
    const inventoryResult = await client.query(
      'SELECT reward_type,quantity FROM user_reward_inventory WHERE user_id=$1',
      [req.user.id]
    );
    const rewardInventory = {freeRewinds:0,freeSpotlights30:0};
    inventoryResult.rows.forEach(row => {
      if (row.reward_type === 'free_rewind') rewardInventory.freeRewinds = Number(row.quantity);
      if (row.reward_type === 'free_spotlight_30') rewardInventory.freeSpotlights30 = Number(row.quantity);
    });
    const membershipResult = await client.query(
      `SELECT plan,status,current_period_end,
              (status='active' AND (current_period_end IS NULL OR current_period_end>NOW())) AS active
         FROM user_memberships WHERE user_id=$1`,
      [req.user.id]
    );
    const membershipRow=membershipResult.rows[0];
    const membershipActive=Boolean(membershipRow && membershipRow.active);
    const swipesResult=await client.query(
      `SELECT COUNT(*)::int AS used FROM point_discovery_actions WHERE user_id=$1 AND created_at>=${DAY_START_SQL} AND reversed_at IS NULL`,
      [req.user.id]
    );
    const swipesUsed=Number(swipesResult.rows[0].used);
    const plan=membershipActive ? membershipRow.plan : 'free';
    const active = boost.rows[0];
    return {
      balance: Number(balance.balance),
      membership:{
        plan,
        active:membershipActive,
        status:membershipActive?'active':(membershipRow?.status||'inactive'),
        currentPeriodEnd:membershipRow?.current_period_end||null,
        unlimitedSwipes:membershipActive
      },
      swipes:{
        used:swipesUsed,
        limit:membershipActive?null:25,
        remaining:membershipActive?null:Math.max(0,25-swipesUsed),
        unlimited:membershipActive
      },
      lifetimeEarned: Number(balance.lifetime_earned),
      dailyLogin: {
        today,
        claimedToday,
        streakDay,
        completedDays,
        claimableDay,
        lastClaimDate,
        rewards: dailyLoginRewardTrack
      },
      rewardInventory,
      spotlightAvailable:process.env.SEEN_LIVE_DISCOVERY_FEEDS === 'true',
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

router.post('/login-rewards/claim', async (req,res) => {
  const claim = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    await client.query(
      'INSERT INTO user_daily_login_rewards (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [req.user.id]
    );
    const stateResult = await client.query(
      'SELECT streak_day,last_claim_date::text AS last_claim_date FROM user_daily_login_rewards WHERE user_id=$1 FOR UPDATE',
      [req.user.id]
    );
    const state = stateResult.rows[0];
    const today = dailyRewardDate();
    const yesterday = previousCalendarDate(today);
    const lastClaimDate = state.last_claim_date ? String(state.last_claim_date).slice(0,10) : null;
    if (lastClaimDate === today) return {alreadyClaimed:true};
    const day = lastClaimDate === yesterday ? (Number(state.streak_day)%7)+1 : 1;
    const reward = dailyLoginRewardTrack[day-1];
    if (!reward) throw new Error('The daily login reward is not configured.');

    const recorded = await client.query(
      'INSERT INTO user_daily_login_reward_claims (id,user_id,claim_date,day_number,reward) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (user_id,claim_date) DO NOTHING RETURNING id',
      [newId(),req.user.id,today,day,JSON.stringify(reward)]
    );
    if (!recorded.rowCount) return {alreadyClaimed:true};

    let balance = Number((await ensureWallet(client,req.user.id)).balance);
    if (reward.points > 0) {
      const credited = await creditPoints(
        client,req.user.id,reward.points,'daily_login_reward',
        'Daily login reward · Day '+day,
        'daily-login:'+today,{day,rewinds:reward.rewinds,spotlightMinutes:reward.spotlightMinutes}
      );
      balance = Number(credited.wallet.balance);
    }
    if (reward.rewinds > 0) {
      await client.query(
        `INSERT INTO user_reward_inventory (user_id,reward_type,quantity)
         VALUES ($1,'free_rewind',$2)
         ON CONFLICT (user_id,reward_type)
         DO UPDATE SET quantity=user_reward_inventory.quantity+EXCLUDED.quantity,updated_at=NOW()`,
        [req.user.id,reward.rewinds]
      );
    }
    if (reward.spotlightMinutes > 0) {
      await client.query(
        `INSERT INTO user_reward_inventory (user_id,reward_type,quantity)
         VALUES ($1,'free_spotlight_30',$2)
         ON CONFLICT (user_id,reward_type)
         DO UPDATE SET quantity=user_reward_inventory.quantity+EXCLUDED.quantity,updated_at=NOW()`,
        [req.user.id,1]
      );
    }
    await client.query(
      'UPDATE user_daily_login_rewards SET streak_day=$2,last_claim_date=$3,updated_at=NOW() WHERE user_id=$1',
      [req.user.id,day,today]
    );
    return {
      claimed:true,day,pointsAwarded:reward.points,
      freeRewindsAwarded:reward.rewinds,
      freeSpotlightMinutesAwarded:reward.spotlightMinutes,
      reward:reward.title,balance
    };
  });
  if (claim.alreadyClaimed) return res.status(409).json({error:'You have already claimed today’s login reward.'});
  return res.status(201).json(claim);
});

router.post('/ai-debit', async (req,res) => {
  const parsed=z.object({action:z.enum(['analyze','regenerate','change_style','refine']),requestId:z.string().uuid()}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:'SEEN AI charge details are invalid.'});
  const costs={analyze:25,regenerate:10,change_style:5,refine:10};
  const action=parsed.data.action,cost=costs[action],key='seen-ai-local:'+req.user.id+':'+parsed.data.requestId;
  const result=await withTransaction(async client=>{
    const previous=await client.query('SELECT id FROM point_transactions WHERE user_id=$1 AND idempotency_key=$2 LIMIT 1',[req.user.id,key]);
    if(previous.rowCount)return {duplicate:true};
    const debit=await debitPoints(client,req.user.id,cost,'seen_ai_analysis','SEEN AI on-device inference · '+action,key,{action,localInference:true});
    return {insufficient:debit.insufficient,balance:Number(debit.wallet.balance),charged:debit.debited};
  });
  if(result.duplicate)return res.status(409).json({error:'This SEEN AI request was already charged. Start a new request.'});
  if(result.insufficient)return res.status(402).json({error:'Not enough points for this SEEN AI action.',balance:result.balance,required:cost});
  if(!result.charged)return res.status(409).json({error:'This SEEN AI request was already processed.'});
  return res.json({cost,balance:result.balance});
});

router.post('/claim', async (req, res) => {
  const parsed = z.object({ kind: z.enum(['bio','interests']) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Daily points are now claimed through the Daily Login Rewards track. Choose a valid profile reward.' });

  const claim = await withTransaction(async client => {
    let amount, category, description, key;
    {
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
    profileId:z.string().uuid(),
    action:z.enum(['like','nope'])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error:'Swipe details are invalid.' });

  const targetId = parsed.data.profileId;
  if (targetId === req.user.id) return res.status(400).json({ error:'You cannot like or pass on your own profile.' });

  const result = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);

    // Lock both member rows in a consistent order so simultaneous mutual likes
    // cannot create duplicate match records.
    const lockedUsers = await client.query(
      'SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[req.user.id,targetId]]
    );
    if (lockedUsers.rowCount !== 2) return {memberNotFound:true};

    const target = await client.query(
      `SELECT p.user_id
         FROM profiles p
         JOIN users u ON u.id=p.user_id
        WHERE p.user_id=$1
          AND u.is_active=TRUE
          AND u.account_type='registered'
          AND u.email_verified_at IS NOT NULL`,
      [targetId]
    );
    if (!target.rowCount) return {memberNotFound:true};

    const pairBlocks = await blocksWith(req.user.id, [targetId], client);
    if (pairBlocks.byMe.size || pairBlocks.byThem.size) return {blocked:true};

    const previous = await client.query(
      `SELECT id,action FROM point_discovery_actions
        WHERE user_id=$1 AND profile_id=$2 AND reversed_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [req.user.id,targetId]
    );
    if (previous.rowCount) return {alreadyActioned:true};

    const membershipResult = await client.query(
      `SELECT plan,(status='active' AND (current_period_end IS NULL OR current_period_end>NOW())) AS active
         FROM user_memberships WHERE user_id=$1`,
      [req.user.id]
    );
    const membership = membershipResult.rows[0];
    const unlimited = Boolean(membership && membership.active);
    const usedResult = await client.query(
      `SELECT COUNT(*)::int AS used FROM point_discovery_actions WHERE user_id=$1 AND created_at>=${DAY_START_SQL} AND reversed_at IS NULL`,
      [req.user.id]
    );
    const used = Number(usedResult.rows[0].used);
    if (!unlimited && used >= 25) return {limitReached:true,used,limit:25};

    const inserted = await client.query(
      'INSERT INTO point_discovery_actions (id,user_id,page,profile_id,action) VALUES ($1,$2,$3,$4,$5) RETURNING id,page,profile_id,action,created_at',
      [newId(),req.user.id,parsed.data.page,targetId,parsed.data.action]
    );

    let matchRequest = null;
    let matched = false;
    if (parsed.data.action === 'like') {
      const existing = await client.query(
        `SELECT id,status,initiator_id,recipient_id
           FROM matches
          WHERE (initiator_id=$1 AND recipient_id=$2)
             OR (initiator_id=$2 AND recipient_id=$1)
          ORDER BY created_at DESC
          FOR UPDATE`,
        [req.user.id,targetId]
      );
      if (existing.rowCount) {
        const accepted=existing.rows.find(row=>row.status==='accepted');
        const theirLike=existing.rows.find(row=>row.status==='pending' && row.initiator_id===targetId);
        if (accepted) {
          matchRequest=accepted;
          matched=true;
        } else if (['blocked','rejected'].includes(existing.rows[0].status)) {
          return {blocked:true};
        } else if (theirLike) {
          // They already liked this member, so liking back is a match for both.
          await client.query(
            `UPDATE matches SET status='accepted',updated_at=NOW()
              WHERE status='pending'
                AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))`,
            [req.user.id,targetId]
          );
          matchRequest={...theirLike,status:'accepted'};
          matched=true;
        } else {
          matchRequest=existing.rows[0];
        }
      } else {
        const rejectedByTarget=await client.query(
          `SELECT id FROM point_discovery_actions
            WHERE user_id=$1 AND profile_id=$2 AND action='nope' AND reversed_at IS NULL
            ORDER BY created_at DESC LIMIT 1`,
          [targetId,req.user.id]
        );
        if(rejectedByTarget.rowCount)return {blocked:true};
        const created=await client.query(
          "INSERT INTO matches (id,initiator_id,recipient_id,status) VALUES ($1,$2,$3,'pending') RETURNING id,status,initiator_id,recipient_id,created_at",
          [newId(),req.user.id,targetId]
        );
        matchRequest=created.rows[0];
      }
    }

    // A deliberate Like or Pass is a meaningful profile interaction.
    // Record it in Who Viewed You, using the same 24-hour de-duplication
    // window as a direct profile open. Merely loading/scrolling a card does not
    // create a view because this write only runs after a valid swipe succeeds.
    await client.query(
      `INSERT INTO profile_views (id,profile_id,viewer_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (profile_id,viewer_id) DO UPDATE
       SET viewed_at=NOW()
       WHERE profile_views.viewed_at < NOW()-INTERVAL '24 hours'`,
      [newId(),targetId,req.user.id]
    );

    return {
      action:inserted.rows[0],
      matchRequest,
      matched,
      requestCreated:Boolean(!matched && matchRequest && matchRequest.initiator_id===req.user.id),
      membership:{plan:unlimited?membership.plan:'free',unlimitedSwipes:unlimited},
      swipes:{used:used+1,limit:unlimited?null:25,remaining:unlimited?null:Math.max(0,24-used),unlimited}
    };
  });

  if (result.memberNotFound) return res.status(404).json({error:'That member is no longer available.'});
  if (result.alreadyActioned) return res.status(409).json({error:'You have already liked or passed on this member.'});
  if (result.limitReached) return res.status(429).json({
    error:'You have used all 25 free swipes for today. Upgrade to SEEN Plus or SEEN Ultra for unlimited swipes.',
    limitReached:true,swipesUsed:result.used,swipeLimit:result.limit
  });
  if (result.blocked) return res.status(403).json({error:'This member is not available for a new connection.'});
  return res.status(201).json(result);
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

    const inventory = await client.query(
      "SELECT quantity FROM user_reward_inventory WHERE user_id=$1 AND reward_type='free_rewind' FOR UPDATE",
      [req.user.id]
    );
    const freeRewinds = Number(inventory.rows[0]?.quantity || 0);
    let balance;
    let freeRewindUsed = false;
    let freeRewindsRemaining = freeRewinds;
    if (freeRewinds > 0) {
      const consumed = await client.query(
        "UPDATE user_reward_inventory SET quantity=quantity-1,updated_at=NOW() WHERE user_id=$1 AND reward_type='free_rewind' AND quantity>0 RETURNING quantity",
        [req.user.id]
      );
      if (consumed.rowCount) {
        freeRewindUsed = true;
        freeRewindsRemaining = Number(consumed.rows[0].quantity);
        balance = Number((await ensureWallet(client,req.user.id)).balance);
      }
    }
    if (!freeRewindUsed) {
      const debit = await debitPoints(
        client,req.user.id,100,'rewind','Rewound your last NOPE','rewind:'+action.id,
        {page:action.page,profileId:action.profile_id}
      );
      if (debit.insufficient) return { insufficient:true,balance:Number(debit.wallet.balance) };
      balance = Number(debit.wallet.balance);
    }
    await client.query('UPDATE point_discovery_actions SET reversed_at=NOW() WHERE id=$1',[action.id]);
    return {
      action:{id:action.id,page:action.page,profileId:action.profile_id},
      balance,freeRewindUsed,freeRewindsRemaining,
      pointsCharged:freeRewindUsed?0:100
    };
  });
  if (result.error) return res.status(409).json({ error:result.error });
  if (result.insufficient) return res.status(402).json({ error:'You need 100 points to rewind.',balance:result.balance });
  return res.json(result);
});

router.post('/boost', async (req, res) => {
  const parsed = z.object({ durationMinutes:z.number().int().min(1).max(1440) }).strict().safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error:'Choose a Front & Center duration between 1 and 1,440 minutes.' });
  }
  const durationMinutes = parsed.data.durationMinutes;
  const price = boostCostForMinutes(durationMinutes);

  if (process.env.SEEN_LIVE_DISCOVERY_FEEDS !== 'true') {
    return res.status(503).json({
      error:'Front & Center will activate once Explore and Discover are connected to live member profiles. No points have been charged.'
    });
  }

  const result = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    const existing = await client.query(
      'SELECT id,ends_at FROM point_boosts WHERE user_id=$1 AND ends_at>NOW() ORDER BY ends_at DESC LIMIT 1 FOR UPDATE',
      [req.user.id]
    );
    if (existing.rowCount) return { active:true,endsAt:existing.rows[0].ends_at };

    const boostId = newId();
    let pointsSpent = price;
    let balance = Number((await ensureWallet(client,req.user.id)).balance);
    let freeSpotlightUsed = false;
    if (durationMinutes === 30) {
      const voucher = await client.query(
        "SELECT quantity FROM user_reward_inventory WHERE user_id=$1 AND reward_type='free_spotlight_30' FOR UPDATE",
        [req.user.id]
      );
      if (Number(voucher.rows[0]?.quantity || 0) > 0) {
        const consumed = await client.query(
          "UPDATE user_reward_inventory SET quantity=quantity-1,updated_at=NOW() WHERE user_id=$1 AND reward_type='free_spotlight_30' AND quantity>0 RETURNING quantity",
          [req.user.id]
        );
        if (consumed.rowCount) {
          freeSpotlightUsed = true;
          pointsSpent = 0;
        }
      }
    }
    if (!freeSpotlightUsed) {
      const debit = await debitPoints(
        client,req.user.id,price,'front_and_center_boost',
        'Front & Center on Explore + Discover',
        'front-center-boost:'+boostId,{durationMinutes}
      );
      if (debit.insufficient) return { insufficient:true,balance:Number(debit.wallet.balance) };
      balance = Number(debit.wallet.balance);
    }

    const inserted = await client.query(
      "INSERT INTO point_boosts (id,user_id,duration_minutes,points_spent,starts_at,ends_at) VALUES ($1,$2,$3::integer,$4,NOW(),NOW()+($3::double precision * INTERVAL '1 minute')) RETURNING id,duration_minutes,points_spent,starts_at,ends_at",
      [boostId,req.user.id,durationMinutes,pointsSpent]
    );
    const row = inserted.rows[0];
    return {
      boost:{id:row.id,durationMinutes:row.duration_minutes,pointsSpent:row.points_spent,startsAt:row.starts_at,endsAt:row.ends_at},
      balance,freeSpotlightUsed,pointsCharged:pointsSpent
    };
  });

  if (result.active) return res.status(409).json({ error:'Your Front & Center boost is already active.',endsAt:result.endsAt });
  if (result.insufficient) return res.status(402).json({ error:'You do not have enough points for this boost.',balance:result.balance });
  return res.status(201).json(result);
});


router.post('/games/start', async (req,res) => {
  const result = await withTransaction(async client => {
    await ensureWallet(client,req.user.id);
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[req.user.id]);
    const used = await client.query(
      `SELECT COUNT(*)::int AS count FROM point_game_sessions WHERE user_id=$1 AND created_at>=${DAY_START_SQL}`,
      [req.user.id]
    );
    if (used.rows[0].count >= 2) return { limitReached:true };

    const questions = shuffled(gameQuestions).slice(0,3).map(question => ({
      ...question,
      options:shuffled(question.options)
    }));
    const sessionId = newId();
    const inserted = await client.query(
      "INSERT INTO point_game_sessions (id,user_id,questions,expires_at) VALUES ($1,$2,$3::jsonb,NOW()+INTERVAL '10 minutes') RETURNING expires_at",
      [sessionId,req.user.id,JSON.stringify(questions)]
    );
    return {
      sessionId,
      expiresAt:inserted.rows[0].expires_at,
      questions:questions.map(({answerId,...question})=>question),
      playsRemaining:Math.max(0,1-used.rows[0].count)
    };
  });
  if(result.limitReached) return res.status(429).json({error:'You have used both Quick Quiz plays for today. Come back tomorrow.'});
  return res.status(201).json(result);
});

router.post('/games/complete', async (req,res) => {
  const parsed = z.object({
    sessionId:z.string().uuid(),
    answers:z.array(z.object({
      questionId:z.string().min(1).max(40),
      optionId:z.string().min(1).max(10)
    }).strict()).length(3)
  }).strict().safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'Complete all three quiz questions to submit your game.'});

  const result = await withTransaction(async client => {
    const sessionResult = await client.query(
      'SELECT id,questions,expires_at,completed_at FROM point_game_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [parsed.data.sessionId,req.user.id]
    );
    if(!sessionResult.rowCount) return {error:'This Quick Quiz could not be found.'};
    const session = sessionResult.rows[0];
    if(session.completed_at) return {error:'This Quick Quiz has already been completed.'};
    if(new Date(session.expires_at).getTime()<=Date.now()) return {error:'This Quick Quiz expired. Start a new round.'};

    const questions = Array.isArray(session.questions) ? session.questions : [];
    const answerMap = new Map(parsed.data.answers.map(answer=>[answer.questionId,answer.optionId]));
    if(questions.length!==3 || answerMap.size!==3 || questions.some(question=>!answerMap.has(question.id))) {
      return {error:'Your answers do not match this Quick Quiz.'};
    }
    for(const question of questions) {
      const selected = answerMap.get(question.id);
      if(!question.options.some(option=>option.id===selected)) return {error:'One of your answers is invalid.'};
    }

    const score = questions.reduce((total,question)=>total+(answerMap.get(question.id)===question.answerId?1:0),0);
    // Points now depend on correct answers: 3 right = 5, 2 right = 3, 1 right = 1.
    const earned = [0,1,3,5][score] || 0;
    const reward = earned ? await creditPoints(
      client,req.user.id,earned,'mini_game','Completed Quick Quiz','mini-game:'+session.id,
      {sessionId:session.id,score,total:questions.length}
    ) : {credited:false,wallet:await ensureWallet(client,req.user.id)};
    await client.query(
      'UPDATE point_game_sessions SET completed_at=NOW(),score=$2,points_awarded=$3 WHERE id=$1',
      [session.id,score,reward.credited?earned:0]
    );
    return {
      score,
      total:questions.length,
      pointsAwarded:reward.credited?earned:0,
      balance:Number(reward.wallet.balance)
    };
  });
  if(result.error) return res.status(409).json({error:result.error});
  return res.json(result);
});

export default router;
