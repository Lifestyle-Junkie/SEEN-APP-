import { Router } from 'express';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { eraseMemberData, reviewFilesAbout } from '../account-cleanup.js';
import { requireAuth } from '../middleware/auth.js';
import { hashPassword, hashSessionToken, newId, newSessionToken, safePublicProfile, verifyPassword } from '../security.js';
const router=Router();
const registerSchema=z.object({email:z.string().trim().email().max(254),password:z.string().min(8).max(128),displayName:z.string().trim().min(1).max(60).default('Untitled'),dateOfBirth:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),ageConfirmed:z.literal(true)}).strict();
const loginSchema=z.object({email:z.string().trim().email().max(254),password:z.string().min(1).max(128)}).strict();
const codeSchema=z.object({challengeId:z.string().uuid(),code:z.string().regex(/^\d{6}$/)}).strict();
const resendSchema=z.object({challengeId:z.string().uuid()}).strict();
async function issueSession(userId){const token=newSessionToken(),tokenHash=hashSessionToken(token),expiresAt=new Date(Date.now()+30*86400000);await pool.query('INSERT INTO sessions (id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,$4)',[newId(),userId,tokenHash,expiresAt]);return{token,expiresAt:expiresAt.toISOString()};}
function codeHash(id,code){return createHash('sha256').update(id+':'+code).digest('hex');}
function maskedEmail(email){const[name,domain]=email.split('@');return name.slice(0,2)+'***@'+domain;}
async function sendVerificationEmail(email,code){
  const apiKey=process.env.RESEND_API_KEY,from=process.env.RESEND_FROM_EMAIL;
  if(!apiKey||!from)throw Object.assign(new Error('Email verification is not configured yet. Add RESEND_API_KEY and RESEND_FROM_EMAIL in Railway.'),{status:503});
  const response=await fetch('https://api.resend.com/emails',{
    method:'POST',
    headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},
    body:JSON.stringify({
      from,
      to:[email],
      subject:'Your SEEN verification code',
      text:'Your SEEN verification code is '+code+'. It expires in 10 minutes. If you did not request this, ignore this email.',
      html:'<div style="font-family:Arial;background:#08070c;color:#fff;padding:28px"><h1 style="color:#c4b5fd">SEEN</h1><p>Your six-digit verification code is:</p><h2 style="letter-spacing:8px;color:#c4b5fd">'+code+'</h2><p>This code expires in 10 minutes. If you did not request it, ignore this email.</p></div>'
    })
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok){
    console.error('Resend email failed:',response.status,JSON.stringify(result));
    throw Object.assign(new Error('Could not send verification email. Check Resend sender setup.'),{status:502});
  }
  const recipientDomain=String(email.split('@')[1]||'unknown').toLowerCase();
  if(result.id){
    console.info('Resend accepted SEEN verification email:',JSON.stringify({emailId:result.id,recipientDomain}));
    // Acceptance is not proof of delivery. Retrieve Resend's current event so
    // QA can distinguish sent, delivered, delayed, bounced, and suppressed.
    // Runs in the background so signup does not wait up to 2.5 seconds for a log line.
    void (async()=>{try{
      const statusResponse=await fetch('https://api.resend.com/emails/'+encodeURIComponent(result.id),{
        headers:{
          Authorization:'Bearer '+apiKey,
          'User-Agent':'SEEN-API/1.0 (+https://seen.it.com)',
          Accept:'application/json'
        },
        signal:AbortSignal.timeout(2500)
      });
      const statusPayload=await statusResponse.json().catch(()=>({}));
      if(statusResponse.ok){
        console.info('Resend SEEN verification delivery status:',JSON.stringify({
          emailId:result.id,
          lastEvent:statusPayload.last_event||'unknown',
          messageId:statusPayload.message_id||null
        }));
      }else{
        console.warn('Resend delivery status lookup unavailable:',JSON.stringify({
          emailId:result.id,
          status:statusResponse.status,
          reason:statusPayload.message||statusPayload.name||'status lookup rejected'
        }));
      }
    }catch(statusError){
      console.warn('Resend delivery status lookup failed:',JSON.stringify({
        emailId:result.id,
        reason:statusError.name==='TimeoutError'?'timeout':'network_error'
      }));
    }})();
  }else{
    console.warn('Resend returned success without an email ID:',JSON.stringify({status:response.status,recipientDomain}));
  }
  return {emailId:result.id||null};
}
async function startChallenge(userId,email,purpose,{reuseRecent=false}={}){const recent=await pool.query("SELECT id,attempts,created_at,expires_at FROM auth_email_codes WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1",[userId,purpose]);if(recent.rowCount&&Date.now()-new Date(recent.rows[0].created_at).getTime()<60000){
// Signing in again right after going back should return to the code screen, not fail.
if(reuseRecent&&recent.rows[0].attempts<5)return{challengeId:recent.rows[0].id,maskedEmail:maskedEmail(email),expiresInSeconds:Math.max(0,Math.round((new Date(recent.rows[0].expires_at).getTime()-Date.now())/1000)),alreadySent:true};
throw Object.assign(new Error('A code was just sent. Check your inbox and spam folder, then wait 60 seconds before requesting another.'),{status:429});}const id=newId(),code=String(randomInt(0,1000000)).padStart(6,'0');await pool.query("INSERT INTO auth_email_codes (id,user_id,purpose,code_hash,expires_at) VALUES ($1,$2,$3,$4,NOW()+INTERVAL '10 minutes')",[id,userId,purpose,codeHash(id,code)]);try{await sendVerificationEmail(email,code);}catch(error){await pool.query("DELETE FROM auth_email_codes WHERE id=$1",[id]);throw error;}await pool.query("UPDATE auth_email_codes SET used_at=NOW() WHERE user_id=$1 AND purpose=$2 AND id<>$3 AND used_at IS NULL",[userId,purpose,id]);return{challengeId:id,maskedEmail:maskedEmail(email),expiresInSeconds:600};}

const agreementSchema=z.object({version:z.string().min(1).max(32),termsAccepted:z.literal(true),privacyAccepted:z.literal(true),meetupRiskAcknowledged:z.literal(true),safetyGuidelinesAccepted:z.literal(true)}).strict();
router.get('/agreement-status',requireAuth,async(req,res)=>{const version=process.env.SEEN_AGREEMENT_VERSION||'1.0';const r=await pool.query('SELECT terms_accepted,privacy_accepted,meetup_risk_acknowledged,safety_guidelines_accepted,accepted_at FROM user_agreement_acceptances WHERE user_id=$1 AND agreement_version=$2',[req.user.id,version]);return res.json({version,accepted:Boolean(r.rowCount&&r.rows[0].terms_accepted&&r.rows[0].privacy_accepted&&r.rows[0].meetup_risk_acknowledged&&r.rows[0].safety_guidelines_accepted),acceptance:r.rows[0]||null});});
router.post('/accept-agreement',requireAuth,async(req,res)=>{const p=agreementSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:'You must accept the Terms, Privacy Policy, and meetup safety acknowledgment.'});const current=process.env.SEEN_AGREEMENT_VERSION||'1.0';if(p.data.version!==current)return res.status(409).json({error:'The agreement has been updated. Please review the current version and accept again.'});await pool.query('INSERT INTO user_agreement_acceptances (id,user_id,agreement_version,terms_accepted,privacy_accepted,meetup_risk_acknowledged,safety_guidelines_accepted) VALUES ($1,$2,$3,TRUE,TRUE,TRUE,TRUE) ON CONFLICT (user_id,agreement_version) DO UPDATE SET terms_accepted=TRUE,privacy_accepted=TRUE,meetup_risk_acknowledged=TRUE,safety_guidelines_accepted=TRUE,accepted_at=NOW()',[newId(),req.user.id,current]);return res.json({success:true,version:current,acceptedAt:new Date().toISOString()});});
router.post('/guest',async(req,res)=>res.status(403).json({error:'Guest access has been removed. Please create a SEEN account or sign in.'}));
router.post('/register',async(req,res)=>{
  const p=registerSchema.safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Enter a valid email, display name, and password with at least 8 characters.',details:p.error.issues});
  const dob=new Date(p.data.dateOfBirth+'T00:00:00.000Z');
  if(!Number.isFinite(dob.getTime())||dob.toISOString().slice(0,10)!==p.data.dateOfBirth||dob>new Date())return res.status(400).json({error:'Enter a valid date of birth.'});
  let age=new Date().getUTCFullYear()-dob.getUTCFullYear();
  if(new Date().getUTCMonth()<dob.getUTCMonth()||(new Date().getUTCMonth()===dob.getUTCMonth()&&new Date().getUTCDate()<dob.getUTCDate()))age--;
  if(age<18)return res.status(403).json({error:'SEEN is 18+ only. You must be at least 18 to register.'});

  const email=p.data.email.toLowerCase();
  const existing=await pool.query('SELECT id,password_hash,is_active,email_verified_at FROM users WHERE email=$1 LIMIT 1',[email]);
  if(existing.rowCount){
    const account=existing.rows[0];
    // A previous signup may have created the account before an email delivery
    // interruption. Let the same credentials resume verification instead of
    // trapping the person behind a duplicate-email 409.
    if(account.is_active&&!account.email_verified_at&&await verifyPassword(p.data.password,account.password_hash)){
      const challenge=await startChallenge(account.id,email,'signup',{reuseRecent:true});
      return res.status(202).json({verificationRequired:true,purpose:'signup',...challenge,message:challenge.alreadySent?'We just emailed you a code. Enter it to finish creating your account.':'Your signup is already pending. A fresh six-digit verification code has been sent.'});
    }
    // A never-verified, empty signup can be replaced once its codes have expired, so
    // someone who mistyped or forgot that password is not locked out of their email.
    const replaced=account.is_active&&!account.email_verified_at?await pool.query(`DELETE FROM users u WHERE u.id=$1 AND u.email_verified_at IS NULL AND u.role='user' AND u.account_type='registered'
      AND EXISTS(SELECT 1 FROM auth_email_codes c WHERE c.user_id=u.id) AND NOT EXISTS(SELECT 1 FROM auth_email_codes c WHERE c.user_id=u.id AND c.expires_at>NOW())
      AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.user_id=u.id) AND NOT EXISTS(SELECT 1 FROM profile_photos f WHERE f.user_id=u.id)
      AND NOT EXISTS(SELECT 1 FROM matches m WHERE u.id IN (m.initiator_id,m.recipient_id)) AND NOT EXISTS(SELECT 1 FROM point_transactions t WHERE t.user_id=u.id)`,[account.id]):{rowCount:0};
    if(!replaced.rowCount)return res.status(409).json({error:account.email_verified_at
      ?'An account with that email already exists. Sign in to continue.'
      :'A signup with this email is waiting for its code. Go back to login and use the password you chose, or try again in 10 minutes.'});
  }

  const passwordHash=await hashPassword(p.data.password),userId=newId(),displayName=p.data.displayName;
  try{
    await withTransaction(async c=>{
      await c.query('INSERT INTO users (id,email,password_hash,date_of_birth) VALUES ($1,$2,$3,$4)',[userId,email,passwordHash,p.data.dateOfBirth]);
      const base=displayName.toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,15)||'user';
      await c.query('INSERT INTO profiles (user_id,username,display_name) VALUES ($1,$2,$3)',[userId,base+'_'+userId.replace(/-/g,'').slice(0,8),displayName]);
    });
    let challenge;
    try{challenge=await startChallenge(userId,email,'signup');}
    catch(error){
      // No code went out, so remove the unfinished account and let them try again.
      await pool.query('DELETE FROM users WHERE id=$1 AND email_verified_at IS NULL',[userId]);
      throw error;
    }
    return res.status(202).json({verificationRequired:true,purpose:'signup',...challenge,message:'Enter the six-digit code sent to your email.'});
  }catch(e){
    if(e.code==='23505')return res.status(409).json({error:'An account with that email already exists. Sign in to continue.'});
    throw e;
  }
});
router.post('/login',async(req,res)=>{const p=loginSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a valid email and password.'});const r=await pool.query('SELECT id,email,password_hash,is_active,email_verified_at FROM users WHERE email=$1 LIMIT 1',[p.data.email.toLowerCase()]);const a=r.rows[0],matches=a?await verifyPassword(p.data.password,a.password_hash):false;if(!a||!matches)return res.status(401).json({error:'Email or password is incorrect.'});if(!a.is_active)return res.status(403).json({error:'This account has been suspended for breaking the SEEN guidelines.'});if(a.email_verified_at){const session=await issueSession(a.id),profile=await pool.query('SELECT p.*,'+AGE_SQL+' AS age FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1',[a.id]);return res.json({token:session.token,expiresAt:session.expiresAt,user:safePublicProfile(profile.rows[0])});}const challenge=await startChallenge(a.id,a.email,'signup',{reuseRecent:true});return res.status(202).json({verificationRequired:true,purpose:'signup',...challenge,message:challenge.alreadySent?'We just emailed you a code. Enter it to finish creating your account.':'Verify your email to finish creating your account.'});});
router.post('/verify-code',async(req,res)=>{const p=codeSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter the six-digit code and verification ID.'});const r=await pool.query('SELECT id,user_id,purpose,code_hash,expires_at,attempts,used_at FROM auth_email_codes WHERE id=$1 LIMIT 1',[p.data.challengeId]),c=r.rows[0];if(!c||c.used_at||new Date(c.expires_at)<new Date())return res.status(400).json({error:'This code expired or was already used. Request a new code.'});if(c.attempts>=5)return res.status(429).json({error:'Too many incorrect codes. Request a new code.'});const actual=Buffer.from(codeHash(c.id,p.data.code),'hex'),expected=Buffer.from(c.code_hash,'hex');if(actual.length!==expected.length||!timingSafeEqual(actual,expected)){await pool.query('UPDATE auth_email_codes SET attempts=attempts+1 WHERE id=$1',[c.id]);return res.status(401).json({error:'That verification code is incorrect.'});}await pool.query('UPDATE auth_email_codes SET used_at=NOW() WHERE id=$1',[c.id]);if(c.purpose==='signup')await pool.query('UPDATE users SET email_verified_at=NOW(),updated_at=NOW() WHERE id=$1',[c.user_id]);const session=await issueSession(c.user_id),profile=await pool.query('SELECT p.*,'+AGE_SQL+' AS age FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1',[c.user_id]);return res.json({token:session.token,expiresAt:session.expiresAt,user:safePublicProfile(profile.rows[0])});});
router.post('/resend-code',async(req,res)=>{const p=resendSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:'Verification ID is invalid.'});const r=await pool.query('SELECT c.user_id,c.purpose,u.email FROM auth_email_codes c JOIN users u ON u.id=c.user_id WHERE c.id=$1 AND c.used_at IS NULL',[p.data.challengeId]);if(!r.rowCount)return res.status(400).json({error:'Verification request is no longer active. Start again.'});const c= r.rows[0],challenge=await startChallenge(c.user_id,c.email,c.purpose);return res.status(202).json({verificationRequired:true,purpose:c.purpose,...challenge,message:'A new code was sent to your email.'});});
router.get('/me',requireAuth,async(req,res)=>{const r=await pool.query('SELECT p.*,'+AGE_SQL+' AS age FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1',[req.user.id]);return res.json({user:safePublicProfile(r.rows[0]),email:req.user.email,emailVerified:Boolean(req.user.email_verified_at)});});

router.delete('/account',requireAuth,async(req,res)=>{const userId=req.user.id,reviewFiles=await reviewFilesAbout(userId);await withTransaction(async client=>{await client.query('DELETE FROM sessions WHERE user_id=$1',[userId]);await client.query('DELETE FROM auth_email_codes WHERE user_id=$1',[userId]);await client.query('DELETE FROM user_agreement_acceptances WHERE user_id=$1',[userId]);await client.query('DELETE FROM profiles WHERE user_id=$1',[userId]);const deleted=await client.query('DELETE FROM users WHERE id=$1 RETURNING id,email',[userId]);if(!deleted.rowCount)throw Object.assign(new Error('Account was not found.'),{status:404});});await eraseMemberData(userId,reviewFiles);return res.json({success:true,message:'Your SEEN account and signup email have been deleted. You can register again with that email.'});});
router.post('/logout',requireAuth,async(req,res)=>{await pool.query('DELETE FROM sessions WHERE token_hash=$1',[req.sessionTokenHash]);return res.json({success:true});});
export default router;