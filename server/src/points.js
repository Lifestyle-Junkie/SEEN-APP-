import { newId } from './security.js';

export async function ensureWallet(client, userId) {
  await client.query(
    'INSERT INTO point_wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
    [userId]
  );
  const result = await client.query(
    'SELECT balance,lifetime_earned FROM point_wallets WHERE user_id=$1',
    [userId]
  );
  return result.rows[0];
}

export async function creditPoints(client, userId, amount, category, description, idempotencyKey, metadata = {}) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('Point credit must be a positive whole number.');
  await ensureWallet(client, userId);
  const inserted = await client.query(
    'INSERT INTO point_transactions (id,user_id,amount,category,description,idempotency_key,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (user_id,idempotency_key) DO NOTHING RETURNING id',
    [newId(), userId, amount, category, description, idempotencyKey, JSON.stringify(metadata)]
  );
  if (inserted.rowCount) {
    const lifetimeEligible = ['daily_checkin','daily_login_reward','profile_completion','verified_review','mini_game','rewarded_ad','first_move_reply'].includes(category);
    await client.query(
      'UPDATE point_wallets SET balance=balance+$2,lifetime_earned=lifetime_earned+$3,updated_at=NOW() WHERE user_id=$1',
      [userId, amount, lifetimeEligible ? amount : 0]
    );
  }
  return { credited: Boolean(inserted.rowCount), wallet: await ensureWallet(client, userId) };
}

export async function debitPoints(client, userId, amount, category, description, idempotencyKey, metadata = {}) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('Point debit must be a positive whole number.');
  await ensureWallet(client, userId);
  const locked = await client.query(
    'SELECT balance,lifetime_earned FROM point_wallets WHERE user_id=$1 FOR UPDATE',
    [userId]
  );
  if (Number(locked.rows[0].balance) < amount) {
    return { debited: false, insufficient: true, wallet: locked.rows[0] };
  }
  const inserted = await client.query(
    'INSERT INTO point_transactions (id,user_id,amount,category,description,idempotency_key,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (user_id,idempotency_key) DO NOTHING RETURNING id',
    [newId(), userId, -amount, category, description, idempotencyKey, JSON.stringify(metadata)]
  );
  if (inserted.rowCount) {
    await client.query(
      'UPDATE point_wallets SET balance=balance-$2,updated_at=NOW() WHERE user_id=$1',
      [userId, amount]
    );
  }
  return { debited: Boolean(inserted.rowCount), insufficient: false, wallet: await ensureWallet(client, userId) };
}
