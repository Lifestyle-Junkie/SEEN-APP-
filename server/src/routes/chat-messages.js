import express, { Router } from 'express';
import { z } from 'zod';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';
import { stableSignedUrl } from '../storage.js';
import { photoLinks } from '../photos.js';
import { blocksWith, refuseIfBlocked } from '../blocks.js';
import { AGE_SQL, pool, withTransaction } from '../db.js';
import { creditPoints, ensureWallet } from '../points.js';
import { requireAuth } from '../middleware/auth.js';
import { newId } from '../security.js';
import { onMemberEvent } from '../live.js';
import { chatCollection, FieldValue } from '../firebase.js';

const router = Router();
router.use(requireAuth);
const mediaS3 = config.objectStorageEnabled ? new S3Client({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
}) : null;

const chatMediaTypes = {
  'image/jpeg': { extension: 'jpg', mediaType: 'photo' },
  'image/png': { extension: 'png', mediaType: 'photo' },
  'image/webp': { extension: 'webp', mediaType: 'photo' },
  'image/heic': { extension: 'heic', mediaType: 'photo' },
  'image/heif': { extension: 'heif', mediaType: 'photo' },
  'audio/mp4': { extension: 'm4a', mediaType: 'voice' },
  'audio/webm': { extension: 'webm', mediaType: 'voice' },
  'audio/ogg': { extension: 'ogg', mediaType: 'voice' },
  'audio/mpeg': { extension: 'mp3', mediaType: 'voice' }
};

export async function presentChatMessage(message, conversationId = message?.conversation_id) {
  if (!message || !message.media || !message.media.objectKey) return message;
  const media = { ...message.media, url: null };
  const allowed = chatMediaTypes[media.mimeType];
  // Older message snapshots may omit the conversation field. Use the route's
  // verified conversation ID when rehydrating history, but still enforce that
  // the stored object belongs to the actual sender and conversation.
  const resolvedConversationId = conversationId || message.conversation_id;
  const expectedPrefix = `members/${message.sender_id}/chat/${resolvedConversationId}/`;
  if (mediaS3 && allowed && allowed.mediaType === media.mediaType && media.objectKey.startsWith(expectedPrefix)) {
    try {
      // The database stores the permanent object key, never this temporary URL.
      // Re-sign every history/live response so reopening chat gets a fresh link.
      media.url = await stableSignedUrl(mediaS3, media.objectKey, { mimeType: media.mimeType, expiresIn: 604800 });
    } catch (error) {
      console.error('[SEEN_CHAT_MEDIA] Could not refresh attachment URL:', error?.message || error);
    }
  }
  return { ...message, media };
}

async function createChatMediaUpload(req, conversationId, mimeType, mediaType, sizeBytes, body = null) {
  if (!mediaS3) {
    const error = new Error('Chat photo and voice storage is not configured yet.');
    error.status = 503;
    throw error;
  }
  const allowed = chatMediaTypes[mimeType];
  if (!allowed || allowed.mediaType !== mediaType) {
    const error = new Error('That chat attachment type is not supported.');
    error.status = 415;
    throw error;
  }
  const limit = mediaType === 'photo' ? config.S3_MAX_PHOTO_BYTES : config.S3_MAX_AUDIO_BYTES;
  if (!Number.isInteger(sizeBytes) || sizeBytes < (mediaType === 'voice' ? 512 : 1) || sizeBytes > limit) {
    const error = new Error(mediaType === 'voice'
      ? 'Voice memos must contain audio and be no larger than the allowed limit.'
      : 'That photo is larger than the allowed limit.');
    error.status = sizeBytes > limit ? 413 : 400;
    throw error;
  }
  const key = `members/${req.user.id}/chat/${conversationId}/${newId()}.${allowed.extension}`;
  if (body) {
    await mediaS3.send(new PutObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: mimeType,
      ContentDisposition: 'inline'
    }));
    return { objectKey: key, mediaType, mimeType, sizeBytes };
  }
  const uploadUrl = await getSignedUrl(mediaS3, new PutObjectCommand({
    Bucket: config.S3_BUCKET,
    Key: key,
    ContentType: mimeType
  }), { expiresIn: 300 });
  return {
    uploadUrl,
    objectKey: key,
    mediaType,
    mimeType,
    sizeBytes,
    requiredHeaders: { 'Content-Type': mimeType },
    expiresIn: 300
  };
}

async function firstProfilePhotoUrl(userId, fallbackUrl) {
  if (!mediaS3 || !userId) return fallbackUrl || null;
  try {
    const photo = await pool.query(
      'SELECT object_key FROM profile_photos WHERE user_id=$1 ORDER BY position ASC LIMIT 1',
      [userId]
    );
    if (!photo.rowCount) return fallbackUrl || null;
    const key = photo.rows[0].object_key;
    return (await photoLinks(mediaS3, [key])).get(key).small;
  } catch (error) {
    console.warn('[SEEN_CHAT_AVATAR] Could not sign the member profile photo:', error?.message || error);
    return fallbackUrl || null;
  }
}
const iso = value => value?.toDate ? value.toDate().toISOString() : (value || new Date().toISOString());
const messageCollection = id => chatCollection.doc(id).collection('messages');
const millis = value => value?.toMillis ? value.toMillis() : new Date(value || 0).getTime();
const FIRST_MOVE_DAY_START_SQL = "(date_trunc('day',NOW() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York')";
async function rewardFirstMoveReply(conversationId,replyUserId) {
  return withTransaction(async client=>{
    const pending=await client.query(
      `SELECT id,sender_id FROM first_move_requests
        WHERE conversation_id=$1 AND recipient_id=$2 AND status='accepted'
          AND reward_processed_at IS NULL
        ORDER BY accepted_at ASC LIMIT 1 FOR UPDATE`,
      [conversationId,replyUserId]
    );
    if(!pending.rowCount)return false;
    const request=pending.rows[0];
    await ensureWallet(client,request.sender_id);
    await client.query('SELECT user_id FROM point_wallets WHERE user_id=$1 FOR UPDATE',[request.sender_id]);
    const earned=await client.query(
      `SELECT COUNT(*)::int AS total FROM point_transactions
        WHERE user_id=$1 AND category='first_move_reply'
          AND created_at>=${FIRST_MOVE_DAY_START_SQL}`,
      [request.sender_id]
    );
    const awarded=Number(earned.rows[0]?.total||0)<5;
    if(awarded) {
      await creditPoints(client,request.sender_id,5,'first_move_reply',
        'First Move reply bonus','first-move-reply:'+request.id,
        {requestId:request.id,conversationId});
    }
    await client.query(
      'UPDATE first_move_requests SET reward_processed_at=NOW(),reward_awarded=$2 WHERE id=$1',
      [request.id,awarded]
    );
    return awarded;
  });
}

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



const GAME_CATALOG = {
  questions: { title: '21 Questions', icon: '❓' },
  tic_tac_toe: { title: 'Tic Tac Toe', icon: '⭕' },
  never_have_i_ever: { title: 'Never Have I Ever', icon: '🙈' },
  charades: { title: 'Charades', icon: '🎭' }
};

const QUESTION_PROMPTS = [
  'What is something you wish more people knew about you?',
  'What does your ideal first date look like?',
  'What is your biggest green flag in someone?',
  'What is a small thing that instantly makes your day better?',
  'What is one place you want to visit together someday?',
  'What is a song you can always listen to?',
  'What is something you are unexpectedly good at?',
  'What is your favorite way to spend a free Saturday?',
  'What is one thing you find attractive that has nothing to do with looks?',
  'What is the funniest thing that has happened to you recently?',
  'What is a childhood memory that still makes you smile?',
  'What is one skill you would love to learn?',
  'What is your definition of a perfect night in?',
  'What is a harmless opinion you will defend forever?',
  'What is the best compliment someone has given you?',
  'What is something on your bucket list?',
  'What is your favorite comfort food?',
  'What is one thing you value most in a relationship?',
  'What is a movie or show you wish you could watch again for the first time?',
  'What is something you want to accomplish this year?',
  'What question have you always wanted someone to ask you?'
];

const SPICY_QUESTION_PROMPTS = [
  'What is the first thing someone can do that makes you feel serious chemistry?',
  'What is one thought about me you have had but have not said out loud?',
  'What is your biggest turn-on that has nothing to do with physical appearance?',
  'Do you prefer slow-burn tension or instant, can’t-ignore-it chemistry?',
  'What is the boldest first move you wish someone would make on you?',
  'What kind of kiss makes you forget what you were about to say?',
  'What flirting move works on you almost every time?',
  'Have you ever had undeniable chemistry with someone at the worst possible time?',
  'What is something you wish a partner would initiate more often?',
  'What outfit makes you feel dangerously confident?',
  'What romantic fantasy would you actually love to experience one day?',
  'Do you like being teased with anticipation or surprised in the moment?',
  'Where would you choose for a kiss that feels straight out of a movie?',
  'What is the most daring thing you have done because you were attracted to someone?',
  'What kind of touch makes you feel closest to someone?',
  'What is an instant mood-killer when someone is flirting with you?',
  'What makes you feel genuinely wanted rather than just complimented?',
  'What boundary do you think is important to talk about before things get heated?',
  'What is one adventurous thing you are curious to try with a partner?',
  'If we had an entire evening alone with no plans, what would you secretly hope happens?',
  'What is the question you are hoping I ask you but haven’t yet?'
];

const NEVER_PROMPTS = [
  'Never have I ever gone on a date just for the food.',
  'Never have I ever had a crush on a friend.',
  'Never have I ever traveled somewhere on a last-minute decision.',
  'Never have I ever pretended to know a song everyone was singing.',
  'Never have I ever stayed up all night talking to someone.',
  'Never have I ever sent a message and immediately regretted it.',
  'Never have I ever had a celebrity crush.',
  'Never have I ever learned a dance just for fun.',
  'Never have I ever forgotten someone’s name right after meeting them.',
  'Never have I ever planned a whole trip in my head.',
  'Never have I ever laughed at the wrong moment.',
  'Never have I ever had a completely unexpected first date.',
  'Never have I ever sung karaoke in public.',
  'Never have I ever made the first move.',
  'Never have I ever watched an entire season in one weekend.'
];

const CHARADES_WORDS = [
  'Penguin', 'Roller coaster', 'Shark', 'Pop star', 'Firefighter',
  'Astronaut', 'Ballet dancer', 'Photographer', 'Puppy', 'Chef',
  'Superhero', 'Surfer', 'Robot', 'Magician', 'Lifeguard',
  'Elephant', 'Detective', 'Rock star', 'Pirate', 'Personal trainer',
  'Snowboarding', 'Karaoke', ' making a pizza', 'Winning a race',
  'Walking a tightrope', 'Riding a horse', 'Brushing your teeth',
  'Taking a selfie', 'Building a sandcastle', 'Missing the bus'
];

function makeInitialGameData(game) {
  if (game.type === 'tic_tac_toe') {
    return {
      board: Array(9).fill(null),
      current_turn_id: game.invited_by,
      symbols: { [game.invited_by]: 'X', [game.invited_to]: 'O' },
      moves: 0
    };
  }
  if (game.type === 'questions') {
    const prompts = game.questions_version === 'spicy' ? SPICY_QUESTION_PROMPTS : QUESTION_PROMPTS;
    return {
      question_index: 0,
      current_prompt: prompts[0],
      answers: {},
      question_picker_id: game.invited_by
    };
  }
  if (game.type === 'never_have_i_ever') {
    return {
      statement_index: 0,
      current_prompt: NEVER_PROMPTS[0],
      answers: {}
    };
  }
  const word = CHARADES_WORDS[Math.floor(Math.random() * CHARADES_WORDS.length)].trim();
  return {
    round: 1,
    actor_id: game.invited_by,
    secret_word: word,
    guess_attempts: 0,
    scores: { [game.invited_by]: 0, [game.invited_to]: 0 },
    last_result: ''
  };
}

function gamePublicView(game, viewerId) {
  if (!game) return null;
  const safe = JSON.parse(JSON.stringify(game));
  let privatePrompt = null;
  if (safe.type === 'charades') {
    if (safe.status === 'active' && safe.data.actor_id === viewerId) {
      privatePrompt = safe.data.secret_word || null;
    }
    delete safe.data.secret_word;
  }
  if (['questions', 'never_have_i_ever'].includes(safe.type)) {
    const answers = safe.data.answers || {};
    if (Object.keys(answers).length < 2) {
      safe.data.answers = Object.fromEntries(Object.entries(answers).filter(([userId]) => userId === viewerId));
    }
  }
  return { game: safe, privatePrompt, viewerId };
}

function gameActivityMessage(ref, conversation, game, senderId, body, createdAt) {
  const participants = conversation.participants || [];
  const recipientId = participants.find(id => id !== senderId);
  const message = {
    id: newId(),
    conversation_id: ref.id,
    sender_id: senderId,
    body,
    created_at: createdAt
  };
  return { message, recipientId };
}

function persistGameInTransaction(transaction, ref, conversation, game, senderId, activityText = '') {
  const participants = conversation.participants || [];
  const timestamp = new Date(Math.max(Date.now(), millis(conversation.updated_at) + 2));
  const savedGame = { ...game, updated_at: timestamp.toISOString() };
  const update = {
    active_game: savedGame,
    updated_at: new Date(timestamp.getTime() + 1)
  };
  let activityMessage = null;
  if (activityText) {
    const activity = gameActivityMessage(ref, conversation, savedGame, senderId, activityText, timestamp);
    activityMessage = activity.message;
    transaction.set(messageCollection(ref.id).doc(activityMessage.id), activityMessage);
    if (activity.recipientId) {
      update['unread_counts.' + activity.recipientId] = FieldValue.increment(1);
    }
    update.hidden_for = FieldValue.arrayRemove(...participants);
  }
  transaction.update(ref, update);
  return { game: savedGame, activityMessage };
}

async function getGameConversation(req, res) {
  const parsed = z.string().uuid().safeParse(req.params.id);
  if (!parsed.success) {
    res.status(400).json({ error: 'Conversation ID is invalid.' });
    return null;
  }
  const ref = chatCollection.doc(parsed.data);
  const snapshot = await ref.get();
  if (!snapshot.exists || !(snapshot.data().participants || []).includes(req.user.id)) {
    res.status(404).json({ error: 'Conversation not found.' });
    return null;
  }
  // A blocked pair can still look at an old game, but not invite or play.
  if (req.method === 'POST') {
    const other = snapshot.data().participants.find(id => id !== req.user.id);
    if (other && await refuseIfBlocked(res, req.user.id, other)) return null;
  }
  return { ref, snapshot, data: snapshot.data() };
}

router.get('/conversations/:id/game', async (req, res) => {
  const context = await getGameConversation(req, res);
  if (!context) return;
  const view = gamePublicView(context.data.active_game || null, req.user.id);
  return res.json(view || { game: null, privatePrompt: null, viewerId: req.user.id });
});

router.post('/conversations/:id/game/invite', async (req, res) => {
  const context = await getGameConversation(req, res);
  if (!context) return;
  const parsed = z.object({
    type: z.enum(['questions', 'tic_tac_toe', 'never_have_i_ever', 'charades']),
    version: z.enum(['basic', 'spicy']).optional()
  }).strict().safeParse(req.body);
  if (!parsed.success || (parsed.data.type !== 'questions' && parsed.data.version)) {
    return res.status(400).json({ error: 'Choose a valid SEEN mini game and version.' });
  }

  const result = await context.ref.firestore.runTransaction(async transaction => {
    const snapshot = await transaction.get(context.ref);
    if (!snapshot.exists || !(snapshot.data().participants || []).includes(req.user.id)) {
      return { error: 'Conversation not found.', status: 404 };
    }
    const conversation = snapshot.data();
    const current = conversation.active_game;
    if (current && ['invited', 'active'].includes(current.status)) {
      return { error: 'Finish or end the current game before starting another one.', status: 409 };
    }
    const recipientId = (conversation.participants || []).find(id => id !== req.user.id);
    if (!recipientId) return { error: 'A second player is required.', status: 400 };
    const now = new Date().toISOString();
    const game = {
      id: newId(),
      type: parsed.data.type,
      title: parsed.data.type === 'questions'
        ? '21 Questions · ' + ((parsed.data.version || 'basic') === 'spicy' ? 'Spicy' : 'Basic')
        : GAME_CATALOG[parsed.data.type].title,
      ...(parsed.data.type === 'questions' ? { questions_version: parsed.data.version || 'basic' } : {}),
      status: 'invited',
      invited_by: req.user.id,
      invited_to: recipientId,
      created_at: now,
      updated_at: now,
      data: {}
    };
    const saved = persistGameInTransaction(
      transaction, context.ref, conversation, game, req.user.id,
      '🎮 Game invitation: ' + game.title + '. Accept or decline in the SEEN Mini Games panel.'
    );
    return { game: saved.game, activityMessage: saved.activityMessage };
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.status(201).json({ ...gamePublicView(result.game, req.user.id), activityMessage: result.activityMessage });
});

router.post('/conversations/:id/game/respond', async (req, res) => {
  const context = await getGameConversation(req, res);
  if (!context) return;
  const parsed = z.object({
    gameId: z.string().uuid(),
    response: z.enum(['accept', 'decline'])
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose whether to accept or decline this game invitation.' });

  const result = await context.ref.firestore.runTransaction(async transaction => {
    const snapshot = await transaction.get(context.ref);
    if (!snapshot.exists || !(snapshot.data().participants || []).includes(req.user.id)) {
      return { error: 'Conversation not found.', status: 404 };
    }
    const conversation = snapshot.data();
    const current = conversation.active_game;
    if (!current || current.id !== parsed.data.gameId || current.status !== 'invited') {
      return { error: 'This game invitation is no longer available.', status: 409 };
    }
    if (current.invited_to !== req.user.id) {
      return { error: 'Only the invited player can respond to this game.', status: 403 };
    }
    const next = { ...current };
    let activityText;
    if (parsed.data.response === 'decline') {
      next.status = 'declined';
      next.completed_at = new Date().toISOString();
      next.result = 'Game invitation declined.';
      activityText = '🎮 ' + current.title + ' invitation declined.';
    } else {
      next.status = 'active';
      next.started_at = new Date().toISOString();
      next.data = makeInitialGameData(next);
      activityText = '🎮 ' + current.title + ' started. Have fun!';
    }
    const saved = persistGameInTransaction(transaction, context.ref, conversation, next, req.user.id, activityText);
    return { game: saved.game, activityMessage: saved.activityMessage };
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.json({ ...gamePublicView(result.game, req.user.id), activityMessage: result.activityMessage });
});

router.post('/conversations/:id/game/action', async (req, res) => {
  const context = await getGameConversation(req, res);
  if (!context) return;
  const parsed = z.object({
    gameId: z.string().uuid(),
    action: z.enum(['move', 'answer', 'next_question', 'next_statement', 'guess', 'end']),
    cell: z.number().int().min(0).max(8).optional(),
    value: z.string().max(300).optional()
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'The game action is invalid.' });

  const result = await context.ref.firestore.runTransaction(async transaction => {
    const snapshot = await transaction.get(context.ref);
    if (!snapshot.exists || !(snapshot.data().participants || []).includes(req.user.id)) {
      return { error: 'Conversation not found.', status: 404 };
    }
    const conversation = snapshot.data();
    const game = conversation.active_game;
    if (!game || game.id !== parsed.data.gameId) {
      return { error: 'This game is no longer available.', status: 404 };
    }
    if (!['invited', 'active'].includes(game.status)) {
      return { error: 'This game has already ended.', status: 409 };
    }
    if (parsed.data.action === 'end') {
      game.status = 'ended';
      game.completed_at = new Date().toISOString();
      game.result = 'The game was ended by a player.';
      const saved = persistGameInTransaction(transaction, context.ref, conversation, game, req.user.id, '🏁 ' + game.title + ' ended.');
      return { game: saved.game, activityMessage: saved.activityMessage };
    }
    if (game.status !== 'active') return { error: 'Accept the invitation before playing.', status: 409 };

    const otherId = (conversation.participants || []).find(id => id !== req.user.id);
    let activityText = '';
    const action = parsed.data.action;
    const value = String(parsed.data.value || '').trim();

    if (game.type === 'tic_tac_toe') {
      if (action !== 'move' || typeof parsed.data.cell !== 'number') return { error: 'Choose a square on the board.', status: 400 };
      if (game.data.current_turn_id !== req.user.id) return { error: 'It is the other player’s turn.', status: 409 };
      const board = Array.isArray(game.data.board) ? game.data.board.slice() : Array(9).fill(null);
      if (board[parsed.data.cell]) return { error: 'That square is already taken.', status: 409 };
      const symbol = game.data.symbols[req.user.id];
      board[parsed.data.cell] = symbol;
      game.data.board = board;
      game.data.moves = Number(game.data.moves || 0) + 1;
      const wins = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
      const winningLine = wins.find(line => line.every(index => board[index] === symbol));
      if (winningLine) {
        game.status = 'finished';
        game.completed_at = new Date().toISOString();
        game.winner_id = req.user.id;
        game.result = (symbol === 'X' ? 'X' : 'O') + ' wins!';
        activityText = '🏆 ' + game.title + ': ' + (symbol === 'X' ? 'X' : 'O') + ' wins!';
      } else if (board.every(Boolean)) {
        game.status = 'finished';
        game.completed_at = new Date().toISOString();
        game.result = 'It’s a draw!';
        activityText = '🤝 ' + game.title + ' ended in a draw.';
      } else {
        game.data.current_turn_id = otherId;
      }
    } else if (game.type === 'questions') {
      if (action === 'answer') {
        if (!value) return { error: 'Write an answer before submitting.', status: 400 };
        if (game.data.answers && game.data.answers[req.user.id]) return { error: 'You already answered this question.', status: 409 };
        game.data.answers = { ...(game.data.answers || {}), [req.user.id]: value };
      } else if (action === 'next_question') {
        const answers = game.data.answers || {};
        if (!answers[game.invited_by] || !answers[game.invited_to]) return { error: 'Both players need to answer before moving on.', status: 409 };
        if (game.data.question_picker_id !== req.user.id) return { error: 'The other player chooses the next question.', status: 409 };
        const index = Number(game.data.question_index || 0);
        if (index >= QUESTION_PROMPTS.length - 1) {
          game.status = 'finished';
          game.completed_at = new Date().toISOString();
          game.result = 'You completed all 21 questions!';
          activityText = '🏁 ' + game.title + ': both players completed all 21 questions!';
        } else {
          const prompts = game.questions_version === 'spicy' ? SPICY_QUESTION_PROMPTS : QUESTION_PROMPTS;
          game.data.question_index = index + 1;
          game.data.current_prompt = prompts[index + 1];
          game.data.answers = {};
          game.data.question_picker_id = game.data.question_picker_id === game.invited_by ? game.invited_to : game.invited_by;
        }
      } else {
        return { error: 'That action is not available in 21 Questions.', status: 400 };
      }
    } else if (game.type === 'never_have_i_ever') {
      if (action === 'answer') {
        if (!['I have', 'Never'].includes(value)) return { error: 'Choose I have or Never.', status: 400 };
        if (game.data.answers && game.data.answers[req.user.id]) return { error: 'You already answered this statement.', status: 409 };
        game.data.answers = { ...(game.data.answers || {}), [req.user.id]: value };
      } else if (action === 'next_statement') {
        const answers = game.data.answers || {};
        if (!answers[game.invited_by] || !answers[game.invited_to]) return { error: 'Both players need to answer before moving on.', status: 409 };
        const index = Number(game.data.statement_index || 0);
        if (index >= NEVER_PROMPTS.length - 1) {
          game.status = 'finished';
          game.completed_at = new Date().toISOString();
          game.result = 'You reached the end of Never Have I Ever!';
          activityText = '🏁 ' + game.title + ': you reached the end of the statements!';
        } else {
          game.data.statement_index = index + 1;
          game.data.current_prompt = NEVER_PROMPTS[index + 1];
          game.data.answers = {};
        }
      } else {
        return { error: 'That action is not available in Never Have I Ever.', status: 400 };
      }
    } else if (game.type === 'charades') {
      if (action !== 'guess' || !value) return { error: 'Enter your guess.', status: 400 };
      if (game.data.actor_id === req.user.id) return { error: 'The person acting cannot submit a guess.', status: 403 };
      const normalize = text => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const correct = normalize(value) === normalize(game.data.secret_word);
      if (!correct) {
        game.data.guess_attempts = Number(game.data.guess_attempts || 0) + 1;
        game.data.last_result = 'Not quite — try another guess.';
      } else {
        const actorId = game.data.actor_id;
        game.data.scores = { ...(game.data.scores || {}), [actorId]: Number((game.data.scores || {})[actorId] || 0) + 1 };
        game.data.last_result = 'Correct! ' + (game.data.secret_word || 'The word') + ' was guessed.';
        if (Number(game.data.round || 1) >= 6) {
          game.status = 'finished';
          game.completed_at = new Date().toISOString();
          const scores = game.data.scores;
          game.result = 'Charades complete! Scores: ' + scores[game.invited_by] + '–' + scores[game.invited_to] + '.';
          activityText = '🏁 ' + game.result;
        } else {
          game.data.round = Number(game.data.round || 1) + 1;
          game.data.actor_id = game.data.actor_id === game.invited_by ? game.invited_to : game.invited_by;
          game.data.secret_word = CHARADES_WORDS[Math.floor(Math.random() * CHARADES_WORDS.length)].trim();
          game.data.guess_attempts = 0;
        }
      }
    } else {
      return { error: 'This game type is not supported.', status: 400 };
    }

    if (game.status === 'finished' && !activityText) {
      activityText = '🏁 ' + game.title + ': ' + (game.result || 'Game finished.');
    }
    const saved = persistGameInTransaction(transaction, context.ref, conversation, game, req.user.id, activityText);
    return { game: saved.game, activityMessage: saved.activityMessage };
  });

  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.json({ ...gamePublicView(result.game, req.user.id), activityMessage: result.activityMessage || null });
});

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
  let cursorsReady = false;
  let seedingCursors = false;
  const lastDeliveredMessageByConversation = new Map();
  const pendingConversations = new Map();
  const drainingConversations = new Set();
  // Cache sender-name lookups for this stream so every message does not hit PostgreSQL.
  const senderNamePromises = new Map();
  const bufferedInitialChanges = new Map();

  const send = (event, payload) => {
    if (closed || res.destroyed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  send('connected', { connected: true });
  const stopMemberEvents = onMemberEvent(req.user.id, event => send(event, {}));

  const keepAlive = setInterval(() => {
    if (!closed && !res.destroyed) res.write(': keep-alive\n\n');
  }, 25000);

  const drainConversation = async conversationId => {
    while (!closed && pendingConversations.has(conversationId)) {
      const conversationData = pendingConversations.get(conversationId);
      pendingConversations.delete(conversationId);
      const messageRef = messageCollection(conversationId);

      // Drain in pages. The document cursor, rather than a timestamp boundary,
      // safely handles multiple messages written within the same millisecond.
      while (!closed) {
        let query = messageRef.orderBy('created_at', 'asc').limit(2000);
        const lastDelivered = lastDeliveredMessageByConversation.get(conversationId);
        if (lastDelivered) {
          query = messageRef.orderBy('created_at', 'asc').startAfter(lastDelivered).limit(2000);
        }
        const freshMessages = await query.get();
        if (freshMessages.empty) break;

        for (const messageDoc of freshMessages.docs) {
          if (closed) break;
          const rawMessage = messageDoc.data();
          const otherUserId = (conversationData.participants || []).find(id => id !== req.user.id) || null;
          let senderName = 'SEEN member';
          if (rawMessage.sender_id === req.user.id) {
            senderName = req.user.display_name || req.user.username || 'You';
          } else {
            const senderId = String(rawMessage.sender_id || '');
            if (!senderNamePromises.has(senderId)) {
              senderNamePromises.set(senderId, pool.query(
                'SELECT display_name,username FROM profiles WHERE user_id=$1',
                [rawMessage.sender_id]
              ).then(sender =>
                sender.rows[0]?.display_name || sender.rows[0]?.username || 'SEEN member'
              ));
            }
            senderName = await senderNamePromises.get(senderId);
          }

          const message = await presentChatMessage({
            ...rawMessage,
            conversation_id: conversationId,
            created_at: iso(rawMessage.created_at),
            edited_at: rawMessage.edited_at ? iso(rawMessage.edited_at) : null
          }, conversationId);
          send('message', {
            conversationId,
            senderId: rawMessage.sender_id,
            senderName,
            otherUserId: rawMessage.sender_id === req.user.id ? otherUserId : rawMessage.sender_id,
            unreadCount: Number((conversationData.unread_counts || {})[req.user.id] || 0),
            hiddenChat: (conversationData.archived_for || []).includes(req.user.id),
            message
          });
          lastDeliveredMessageByConversation.set(conversationId, messageDoc);
        }

        if (freshMessages.size < 2000) break;
      }
    }
  };

  const scheduleDrain = (conversationId, conversationData) => {
    pendingConversations.set(conversationId, conversationData);
    if (drainingConversations.has(conversationId)) return;
    drainingConversations.add(conversationId);
    void drainConversation(conversationId)
      .catch(error => {
        console.error('[SEEN_CHAT_STREAM] Could not forward a message update:', error?.message || error);
        send('stream-error', { error: 'A live chat update could not be delivered. The conversation history remains saved.' });
      })
      .finally(() => {
        drainingConversations.delete(conversationId);
        // A new Firestore snapshot may have arrived while the previous page was
        // being read. Start another drain so that no update is stranded in queue.
        if (!closed && pendingConversations.has(conversationId)) {
          scheduleDrain(conversationId, pendingConversations.get(conversationId));
        }
      });
  };

  const unsubscribe = chatCollection
    .where('participants', 'array-contains', req.user.id)
    .onSnapshot(snapshot => {
      // The live conversation snapshot already contains every unread counter.
      // Send their total directly instead of making the client reload all conversations.
      const unreadTotal = snapshot.docs.reduce((total, doc) => {
        // Hidden chats stay quiet, so they never light up the Messages badge.
        if ((doc.data().archived_for || []).includes(req.user.id)) return total;
        const count = Number((doc.data().unread_counts || {})[req.user.id] || 0);
        return total + (Number.isFinite(count) ? Math.max(0, count) : 0);
      }, 0);
      send('unread-count', { count: unreadTotal });

      if (!cursorsReady) {
        // Do not replay a member's entire message history when a tab reconnects.
        // Establish each thread's cursor at the latest message that existed at
        // this snapshot. Messages written after that conversation update remain
        // beyond the cursor and are forwarded after initialization.
        snapshot.docs.forEach(doc => {
          bufferedInitialChanges.set(doc.id, doc.data());
        });
        if (snapshot.metadata?.fromCache || seedingCursors) return;

        seedingCursors = true;
        const baseline = new Map(snapshot.docs.map(doc => [doc.id, millis(doc.data().updated_at)]));
        void Promise.all(snapshot.docs.map(async doc => {
          const updatedAt = doc.data().updated_at;
          let latestQuery = messageCollection(doc.id).orderBy('created_at', 'desc').limit(1);
          if (updatedAt) {
            latestQuery = messageCollection(doc.id)
              .where('created_at', '<=', updatedAt)
              .orderBy('created_at', 'desc')
              .limit(1);
          }
          const latest = await latestQuery.get();
          if (!latest.empty) lastDeliveredMessageByConversation.set(doc.id, latest.docs[0]);
          else lastDeliveredMessageByConversation.set(doc.id, null);
        })).then(() => {
          cursorsReady = true;
          send('ready', { connected: true });
          for (const [conversationId, data] of bufferedInitialChanges) {
            const before = baseline.get(conversationId) || 0;
            if (millis(data.updated_at) > before) scheduleDrain(conversationId, data);
          }
          bufferedInitialChanges.clear();
        }).catch(error => {
          console.error('[SEEN_CHAT_STREAM] Could not initialize message cursors:', error?.message || error);
          send('stream-error', { error: 'The live chat connection could not load its starting point.' });
          res.end();
        });
        return;
      }

      snapshot.docChanges().forEach(change => {
        if (change.type === 'removed') return;
        scheduleDrain(change.doc.id, change.doc.data());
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
    stopMemberEvents();
    unsubscribe();
  };
  res.on('close', cleanup);
  req.on('aborted', cleanup);
});

// Atomically resolve the member pair to one Firestore thread and return its
// history in the same request. The mobile WebView no longer has to chain
// create/list -> fetch-history requests during chat startup.
router.post('/open', async (req,res) => {
  const parsed=z.object({
    otherUserId:z.string().uuid().optional(),
    conversationId:z.string().uuid().optional()
  }).strict().safeParse(req.body);
  if(!parsed.success || (!parsed.data.otherUserId && !parsed.data.conversationId)) {
    return res.status(400).json({error:'Choose a valid conversation or message partner.'});
  }

  let ref=null;
  let conversationData=null;
  let other=parsed.data.otherUserId || null;

  // An existing, authenticated thread is the safest source of participant
  // identity. This also repairs older iOS/WebView links that lost the name/id
  // query parameters but retained the conversation ID.
  if(parsed.data.conversationId) {
    ref=chatCollection.doc(parsed.data.conversationId);
    const requestedSnapshot=await ref.get();
    if(!requestedSnapshot.exists) return res.status(404).json({error:'Conversation not found.'});
    conversationData=requestedSnapshot.data() || {};
    const participants=Array.isArray(conversationData.participants) ? conversationData.participants : [];
    if(!participants.includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
    const conversationOther=participants.find(id=>id!==req.user.id);
    if(!conversationOther) return res.status(409).json({error:'This conversation has no other member.'});
    // Never trust a stale URL id over the participants stored on a thread the
    // current user is already authorized to open.
    other=conversationOther;
  }

  if(!other) return res.status(400).json({error:'Choose a valid conversation partner.'});
  if(other===req.user.id) return res.status(400).json({error:'You cannot message yourself.'});

  const exists=await pool.query(
    'SELECT id,account_type,email_verified_at FROM users WHERE id=$1 AND is_active=TRUE',
    [other]
  );
  if(!exists.rowCount) return res.status(404).json({error:'Member not found.'});

  if(exists.rows[0].account_type==='registered') {
    const current=await pool.query(
      'SELECT account_type,email_verified_at FROM users WHERE id=$1 AND is_active=TRUE',
      [req.user.id]
    );
    if(!current.rowCount || current.rows[0].account_type!=='registered' ||
       !current.rows[0].email_verified_at || !exists.rows[0].email_verified_at) {
      return res.status(403).json({error:'Only verified SEEN members can open a member conversation.'});
    }
    const mutualMatch=await pool.query(
      `SELECT id FROM matches
        WHERE status='accepted'
          AND ((initiator_id=$1 AND recipient_id=$2) OR (initiator_id=$2 AND recipient_id=$1))
        ORDER BY created_at DESC LIMIT 1`,
      [req.user.id,other]
    );
    if(!mutualMatch.rowCount) {
      const firstMoveAccess=await pool.query(
        `SELECT 1 FROM first_move_requests
          WHERE status='accepted'
            AND ((sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1))
            AND ($3::uuid IS NULL OR conversation_id=$3)
          LIMIT 1`,
        [req.user.id,other,parsed.data.conversationId||null]
      );
      if(!firstMoveAccess.rowCount) {
        return res.status(403).json({error:'You can message this member after a mutual like or an accepted First Move.'});
      }
    }
  }

  const participants=[req.user.id,other].sort();
  let created=false;
  if(!ref) {
    const existing=await chatCollection.where('participants','==',participants).limit(1).get();
    if(!existing.empty) {
      ref=existing.docs[0].ref;
      conversationData=existing.docs[0].data();
    }
  }

  const now=new Date();
  if(!ref) {
    ref=chatCollection.doc(newId());
    conversationData={
      id:ref.id,participants,created_at:now,updated_at:now,
      unread_counts:{[participants[0]]:0,[participants[1]]:0},hidden_for:[]
    };
    try {
      await ref.set(conversationData);
      created=true;
    } catch(error) {
      logFirestoreFailure('open_conversation_create_failed',error,{uid:req.user.id,conversationId:ref.id});
      throw error;
    }
  }

  try {
    const [snap,partnerResult,photoUrl]=await Promise.all([
      messageCollection(ref.id).orderBy('created_at','asc').limit(2000).get(),
      pool.query(
        `SELECT u.id,u.account_type,p.username,p.display_name,p.bio,${AGE_SQL} AS age,p.location,p.avatar_url
           FROM users u LEFT JOIN profiles p ON p.user_id=u.id
          WHERE u.id=$1 AND u.is_active=TRUE`,
        [other]
      ),
      firstProfilePhotoUrl(other,null),
      // Only write when this member had actually hidden the thread.
      !created && (conversationData?.hidden_for || []).includes(req.user.id)
        ? ref.update({hidden_for:FieldValue.arrayRemove(req.user.id)})
        : null
    ]);
    // /open is the app's primary chat-reentry path. Re-sign every stored
    // photo and voice object here as well as in GET /messages, so reopening
    // a thread never falls back to an expired URL from an earlier session.
    const messages=await Promise.all(snap.docs.map(d=>presentChatMessage({
      ...d.data(),
      conversation_id:ref.id,
      created_at:iso(d.data().created_at),
      edited_at:d.data().edited_at?iso(d.data().edited_at):null
    },ref.id)));
    const partner=partnerResult.rows[0] || {};
    const pairBlocks=await blocksWith(req.user.id,[other]);
    const avatarUrl=pairBlocks.byThem.size ? null : (photoUrl || partner.avatar_url || null);
    const otherUser={
      id:other,
      accountType:partner.account_type || null,
      username:partner.username || '',
      displayName:partner.display_name || partner.username || 'SEEN member',
      bio:pairBlocks.byThem.size ? '' : (partner.bio || ''),
      age:partner.age == null ? null : Number(partner.age),
      location:partner.location || '',
      avatarUrl:avatarUrl || ''
    };
    chatLog('open_conversation_success',{
      uid:req.user.id,conversationId:ref.id,participants,messageCount:messages.length
    });
    return res.status(created?201:200).json({
      conversation:{
        id:ref.id,
        user_one_id:participants[0],
        user_two_id:participants[1],
        other_user_id:other,
        is_hidden:Boolean(conversationData && (conversationData.archived_for||[]).includes(req.user.id)),
        blocked_by_me:pairBlocks.byMe.size>0,
        other_user:otherUser
      },
      messages
    });
  } catch(error) {
    logFirestoreFailure('open_conversation_history_failed',error,{uid:req.user.id,conversationId:ref.id});
    throw error;
  }
});

router.get('/conversations', async (req,res) => {
  chatLog('list_conversations_start', {uid:req.user.id});
  const snap=await chatCollection.where('participants','array-contains',req.user.id).get();
  chatLog('list_conversations_success', {uid:req.user.id,messageCount:snap.size});
  const visibleDocs=snap.docs.filter(doc=>!(doc.data().hidden_for || []).includes(req.user.id));
  const otherIdOf=data=>(data.participants||[]).find(id=>id!==req.user.id);
  const otherIds=[...new Set(visibleDocs.map(doc=>otherIdOf(doc.data())).filter(Boolean))];
  // Load every contact in one query, alongside the latest messages, instead of
  // making several database round trips for each conversation.
  const [profileResult,latestSnapshots]=await Promise.all([
    otherIds.length ? pool.query(
      `SELECT p.user_id,p.username,p.display_name,p.avatar_url,photo.object_key
         FROM profiles p
         LEFT JOIN LATERAL (
           SELECT object_key FROM profile_photos
            WHERE user_id=p.user_id ORDER BY position ASC LIMIT 1
         ) photo ON TRUE
        WHERE p.user_id=ANY($1::uuid[])`,
      [otherIds]
    ) : {rows:[]},
    Promise.all(visibleDocs.map(doc=>messageCollection(doc.id).orderBy('created_at','desc').limit(1).get()))
  ]);
  let avatarLinks=new Map();
  try { avatarLinks=await photoLinks(mediaS3,profileResult.rows.map(row=>row.object_key)); }
  catch(error) { console.warn('[SEEN_CHAT_AVATAR] Could not sign member profile photos:',error?.message||error); }
  const pairBlocks=otherIds.length ? await blocksWith(req.user.id,otherIds) : {byMe:new Set(),byThem:new Set()};
  const profilesById=new Map(profileResult.rows.map(row=>[row.user_id,row]));
  const conversations=(await Promise.all(visibleDocs.map(async (doc,index)=>{
    const data=doc.data();
    const otherId=otherIdOf(data);
    const profile=profilesById.get(otherId);
    // The other member deleted their account, so there is nobody to show.
    if(!profile) {
      // Clear leftovers so a hidden thread cannot keep the unread badge lit.
      if(Number((data.unread_counts||{})[req.user.id]||0)) {
        void doc.ref.update({[`unread_counts.${req.user.id}`]:0}).catch(()=>undefined);
      }
      return null;
    }
    const latest=latestSnapshots[index];
    const m=latest.empty?null:latest.docs[0].data();
    const avatarUrl=pairBlocks.byThem.has(otherId)?null:(avatarLinks.get(profile.object_key)?.small||profile.avatar_url||null);
    return {id:doc.id,updated_at:iso(data.updated_at),other_user_id:otherId,
      username:profile?.username||'',display_name:profile?.display_name||'',
      avatar_url:avatarUrl,latest_message:m?.body||null,latest_message_at:m?iso(m.created_at):null,
      unread_count:Number((data.unread_counts||{})[req.user.id]||0),
      is_hidden:(data.archived_for||[]).includes(req.user.id),
      blocked_by_me:pairBlocks.byMe.has(otherId)};
  }))).filter(Boolean);
  conversations.sort((a,b)=>new Date(b.updated_at)-new Date(a.updated_at));
  chatLog('list_conversations_visible', {
    uid:req.user.id,
    storedConversationCount:snap.size,
    visibleConversationCount:conversations.length,
    hiddenConversationCount:snap.size-conversations.length
  });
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
      const firstMoveAccess=await pool.query(
        `SELECT 1 FROM first_move_requests
          WHERE status='accepted'
            AND ((sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1))
            AND ($3::uuid IS NULL OR conversation_id=$3)
          LIMIT 1`,
        [req.user.id,other,parsed.data.conversationId||null]
      );
      if(!firstMoveAccess.rowCount) {
        return res.status(403).json({error:'You can message this member after a mutual like or an accepted First Move.'});
      }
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
  chatLog('load_messages_start', {uid:req.user.id,conversationId:req.params.id});
  const parsed=z.string().uuid().safeParse(req.params.id);
  if(!parsed.success) return res.status(400).json({error:'Conversation ID is invalid.'});
  const ref=chatCollection.doc(parsed.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const snap=await messageCollection(parsed.data).orderBy('created_at','asc').limit(2000).get();
  const messages=await Promise.all(snap.docs.map(async d=>presentChatMessage({...d.data(),conversation_id:parsed.data,created_at:iso(d.data().created_at),edited_at:d.data().edited_at?iso(d.data().edited_at):null},parsed.data)));
  chatLog('load_messages_success', {uid:req.user.id,conversationId:parsed.data,messageCount:messages.length});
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

// Hide moves a chat to the member's own Hidden chats list. Unlike delete
// (`hidden_for`), it stays there when new messages arrive.
router.post('/conversations/:id/archive', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  const body=z.object({hidden:z.boolean()}).strict().safeParse(req.body);
  if(!params.success||!body.success) return res.status(400).json({error:'Choose a conversation to hide or unhide.'});
  const ref=chatCollection.doc(params.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  await ref.update({archived_for:body.data.hidden?FieldValue.arrayUnion(req.user.id):FieldValue.arrayRemove(req.user.id)});
  return res.json({success:true,hidden:body.data.hidden});
});

router.delete('/conversations/:id', hideConversationForUser);
// POST alias works consistently with the app's same-origin mobile web views.
router.post('/conversations/:id/delete', hideConversationForUser);

router.post('/conversations/:id/media/upload-url', async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  const parsed=z.object({
    mimeType:z.string().min(1).max(100),
    mediaType:z.enum(['photo','voice']),
    sizeBytes:z.number().int().positive()
  }).strict().safeParse(req.body);
  if(!params.success||!parsed.success) return res.status(400).json({error:'Conversation and upload details are required.'});
  const ref=chatCollection.doc(params.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) {
    return res.status(404).json({error:'Conversation not found.'});
  }
  const allowed=chatMediaTypes[parsed.data.mimeType];
  if(!allowed||allowed.mediaType!==parsed.data.mediaType) return res.status(415).json({error:'That chat attachment type is not supported.'});
  try {
    const upload=await createChatMediaUpload(req,params.data,parsed.data.mimeType,parsed.data.mediaType,parsed.data.sizeBytes);
    return res.status(201).json(upload);
  } catch(error) {
    if(error.status) return res.status(error.status).json({error:error.message});
    throw error;
  }
});

router.post('/conversations/:id/media/upload', express.raw({
  type: Object.keys(chatMediaTypes),
  limit: '11mb'
}), async (req,res) => {
  const params=z.string().uuid().safeParse(req.params.id);
  if(!params.success) return res.status(400).json({error:'Conversation ID is invalid.'});
  const ref=chatCollection.doc(params.data), conversation=await ref.get();
  if(!conversation.exists||!(conversation.data().participants||[]).includes(req.user.id)) {
    return res.status(404).json({error:'Conversation not found.'});
  }
  const mimeType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
  const allowed=chatMediaTypes[mimeType];
  if(!allowed) return res.status(415).json({error:'That chat attachment type is not supported.'});
  if(!Buffer.isBuffer(req.body)||!req.body.length) return res.status(400).json({error:'Choose a photo or voice memo before uploading.'});
  try {
    const upload=await createChatMediaUpload(req,params.data,mimeType,allowed.mediaType,req.body.length,req.body);
    return res.status(201).json(upload);
  } catch(error) {
    if(error.status) return res.status(error.status).json({error:error.message});
    throw error;
  }
});

router.post('/conversations/:id/messages', async (req,res) => {
  chatLog('message_send_received', {uid:req.user.id,conversationId:req.params.id});
  const params=z.string().uuid().safeParse(req.params.id);
  const payload=z.object({
    body:z.string().trim().max(10000).optional(),
    type:z.enum(['photo','voice']).optional(),
    media:z.object({
      objectKey:z.string().min(1).max(500),
      mediaType:z.enum(['photo','voice']),
      mimeType:z.string().min(1).max(100),
      sizeBytes:z.number().int().positive()
    }).strict().optional()
  }).strict().safeParse(req.body);
  if(!params.success||!payload.success) return res.status(400).json({error:'Conversation ID and message details are required.'});
  const ref=chatCollection.doc(params.data), doc=await ref.get();
  if(!doc.exists||!(doc.data().participants||[]).includes(req.user.id)) return res.status(404).json({error:'Conversation not found.'});
  const recipientId=(doc.data().participants||[]).find(id=>id!==req.user.id);
  if(recipientId && await refuseIfBlocked(res,req.user.id,recipientId)) return undefined;
  const media=payload.data.media || null;
  if(media) {
    if(payload.data.type!==media.mediaType) return res.status(400).json({error:'The chat attachment type is invalid.'});
    const allowed=chatMediaTypes[media.mimeType];
    const expectedPrefix=`members/${req.user.id}/chat/${params.data}/`;
    const limit=media.mediaType==='photo'?config.S3_MAX_PHOTO_BYTES:config.S3_MAX_AUDIO_BYTES;
    if(!allowed||allowed.mediaType!==media.mediaType||!media.objectKey.startsWith(expectedPrefix)||
       !media.objectKey.endsWith('.'+allowed.extension)||media.sizeBytes>limit||
       (media.mediaType==='voice'&&media.sizeBytes<512)) {
      return res.status(400).json({error:'The chat attachment could not be validated.'});
    }
    if(!mediaS3) return res.status(503).json({error:'Chat media storage is not configured yet.'});
    const stored=await mediaS3.send(new HeadObjectCommand({Bucket:config.S3_BUCKET,Key:media.objectKey}));
    if(Number(stored.ContentLength)!==media.sizeBytes||stored.ContentType!==media.mimeType) {
      return res.status(400).json({error:'The uploaded chat attachment could not be verified.'});
    }
  } else if(!payload.data.body) {
    return res.status(400).json({error:'Write a message before sending.'});
  }

  const now=new Date(Math.max(Date.now(),millis(doc.data().updated_at)+1));
  const message={
    id:newId(),
    conversation_id:params.data,
    sender_id:req.user.id,
    body:media?(media.mediaType==='photo'?'📷 Photo':'🎙️ Voice message'):payload.data.body,
    ...(media?{type:media.mediaType,media}:{}),
    created_at:now
  };
  const batch=ref.firestore.batch();
  batch.set(messageCollection(params.data).doc(message.id),message);
  batch.update(ref,{updated_at:new Date(now.getTime()+1),[`unread_counts.${recipientId}`]:FieldValue.increment(1),hidden_for:FieldValue.arrayRemove(req.user.id,recipientId)});
  try { await batch.commit(); chatLog('message_save_success', {uid:req.user.id,conversationId:params.data,messageCount:1}); }
  catch(error) { logFirestoreFailure('message_save_failed',error,{uid:req.user.id,conversationId:params.data}); throw error; }
  if(!media && payload.data.body && recipientId) {
    try { await rewardFirstMoveReply(params.data,req.user.id); }
    catch(error) { console.error('[SEEN_FIRST_MOVE_REWARD] Could not award reply bonus:',error?.message||error); }
  }
  const responseMessage=await presentChatMessage({...message,created_at:now.toISOString()});
  return res.status(201).json({message:responseMessage});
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
