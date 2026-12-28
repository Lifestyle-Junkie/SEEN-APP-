(function () {
  'use strict';

  const TOKEN_KEY = 'seen_api_token';
  const USER_KEY = 'seen_api_user';


  (function installSeenTouchFastPath() {
    if (document.getElementById('seen-touch-fast-path')) return;
    const style = document.createElement('style');
    style.id = 'seen-touch-fast-path';
    style.textContent = 'button,a,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]{touch-action:manipulation;-webkit-tap-highlight-color:transparent}';
    (document.head || document.documentElement).appendChild(style);
  })();

  function baseUrl() {
    return String(window.SEEN_API_BASE_URL || '').trim().replace(/\/+$/, '');
  }

  function isConfigured() {
    return /^https:\/\//i.test(baseUrl()) && !/YOUR-SERVICE|example\.com/i.test(baseUrl());
  }
  (function preconnectSeenApi() {
    try {
      const origin = new URL(baseUrl()).origin;
      if (!/^https:\/\//i.test(origin) || document.querySelector('link[rel="preconnect"][href="' + origin + '"]')) return;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      link.crossOrigin = 'anonymous';
      (document.head || document.documentElement).appendChild(link);
    } catch (error) {
      // The API connection hint is optional and must never block page startup.
    }
  })();


  async function performRequest(path, options = {}) {
    const skipAuth = options.skipAuth === true;
    if (skipAuth) options = { ...options };
    delete options.skipAuth;
    if (!isConfigured()) {
      throw new Error('The SEEN API URL has not been connected yet. Deploy the backend on Railway and add its public URL to api-config.js.');
    }

    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

    const token = skipAuth ? '' : getToken();
    if (token) headers.set('Authorization', 'Bearer ' + token);

    let response;
    try {
      response = await fetch(baseUrl() + path, {
        ...options,
        headers,
        credentials: 'omit'
      });
    } catch (error) {
      throw new Error('SEEN could not reach the server. Check the API URL and try again.');
    }

    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await response.json()
      : { error: 'The server returned an unexpected response.' };

    if (!response.ok) {
      if (response.status === 401 && token) clearSession();
      const error = new Error(payload.error || 'The request could not be completed.');
      error.status = response.status;
      error.apiPath = path;
      throw error;
    }
    return payload;
  }


  // Share an identical in-flight GET instead of sending duplicate requests
  // when multiple page widgets ask for the same data during startup.
  const inFlightGetRequests = new Map();
  function request(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    if (method !== 'GET' || options.signal) return performRequest(path, options);
    const token = options.skipAuth === true ? '' : getToken();
    const key = baseUrl() + '|' + path + '|' + token;
    const existing = inFlightGetRequests.get(key);
    if (existing) return existing;
    let pending;
    pending = performRequest(path, options).finally(() => {
      if (inFlightGetRequests.get(key) === pending) inFlightGetRequests.delete(key);
    });
    inFlightGetRequests.set(key, pending);
    return pending;
  }

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; }
    catch { return ''; }
  }

  function saveSession(token, user) {
    if (!token) throw new Error('The server did not return a session token.');
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user || {}));
    // Notify same-tab pages so the shared live chat stream can authenticate immediately.
    window.dispatchEvent(new Event('seen:session-updated'));
    // A registered sign-in must never inherit an old browser-only guest wallet.
    clearLegacyGuestState();
  }

  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    window.dispatchEvent(new Event('seen:session-updated'));
  }

  function getUser() {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); }
    catch { return null; }
  }


  const GUEST_KEY = 'seen_guest_test_wallet_v1';
  const GUEST_ID_KEY = 'seen_guest_test_id';

  function clearLegacyGuestState() {
    try {
      localStorage.removeItem(GUEST_ID_KEY);
      localStorage.removeItem(GUEST_KEY);
    } catch {}
  }

  // Guest access is disabled by the SEEN API. Treat any old guest marker as stale
  // so registered accounts always read and update their authenticated Railway wallet.
  clearLegacyGuestState();
  function isGuestMode() {
    return false;
  }
  function guestId() {
    let id = localStorage.getItem(GUEST_ID_KEY);
    if (!id) { id = crypto.randomUUID(); localStorage.setItem(GUEST_ID_KEY, id); }
    return id;
  }
  function guestWallet() {
    let wallet = JSON.parse(localStorage.getItem(GUEST_KEY) || 'null');
    if (!wallet || wallet.guestId !== guestId()) {
      wallet = { guestId: guestId(), balance: 0, lifetimeEarned: 0, transactions: [], rewards: { dailyCheckin: false }, activeBoost: null, testGrantUsed: false, gamesToday: 0, lastGameDay: '' };
      localStorage.setItem(GUEST_KEY, JSON.stringify(wallet));
    }
    return wallet;
  }
  function saveGuestWallet(wallet) { localStorage.setItem(GUEST_KEY, JSON.stringify(wallet)); return wallet; }
  function guestTx(wallet, amount, category, description) {
    wallet.balance += amount;
    if (amount > 0) wallet.lifetimeEarned += amount;
    wallet.transactions.unshift({ id: crypto.randomUUID(), amount, category, description, createdAt: new Date().toISOString() });
    wallet.transactions = wallet.transactions.slice(0,30);
    saveGuestWallet(wallet);
    return wallet;
  }
  function guestGetWallet() {
    const w = guestWallet();
    return { wallet: { balance:w.balance, lifetimeEarned:w.lifetimeEarned, transactions:w.transactions, rewards:w.rewards, activeBoost:w.activeBoost, membership:{plan:'guest-test',active:false}, swipes:{used:0,limit:25,remaining:25,unlimited:false}, guestMode:true, testGrantUsed:w.testGrantUsed } };
  }
  function guestGrantTestPoints() {
    const w=guestWallet();
    // Recover a stale/partial demo grant record instead of leaving the guest at 0.
    const hasGrantTransaction=w.transactions.some(tx=>tx.category==='guest_test_credit');
    if(w.testGrantUsed && hasGrantTransaction) return {awarded:0,balance:w.balance,alreadyGranted:true};
    w.testGrantUsed=true;
    guestTx(w,1000,'guest_test_credit','Guest testing grant · 1,000 points');
    return {awarded:1000,balance:w.balance,recovered:true};
  }
  function guestClaimPoints(kind) {
    const w=guestWallet();
    if(kind!=='daily') throw new Error('This guest test currently supports the daily points claim.');
    const today=new Date().toISOString().slice(0,10);
    if(w.rewards.dailyCheckinDate===today) throw new Error('Daily check-in already claimed today.');
    w.rewards.dailyCheckinDate=today; w.rewards.dailyCheckin=true;
    guestTx(w,10,'daily_checkin','Guest test daily check-in');
    return {awarded:10,balance:w.balance};
  }
  function guestStartGame() {
    const w=guestWallet(), today=new Date().toISOString().slice(0,10);
    if(w.lastGameDay!==today){w.lastGameDay=today;w.gamesToday=0;}
    if(w.gamesToday>=2) throw new Error('Guest test limit: two quiz plays per day.');
    w.gamesToday++;
    const questions=[
      {id:'planet',prompt:'Which planet is the largest in our solar system?',options:[{id:'a',text:'Mars'},{id:'b',text:'Jupiter'},{id:'c',text:'Venus'}],answerId:'b'},
      {id:'ocean',prompt:'Which ocean is the largest?',options:[{id:'a',text:'Pacific Ocean'},{id:'b',text:'Atlantic Ocean'},{id:'c',text:'Indian Ocean'}],answerId:'a'},
      {id:'color',prompt:'Which two colors make green when mixed?',options:[{id:'a',text:'Red and blue'},{id:'b',text:'Yellow and blue'},{id:'c',text:'Red and yellow'}],answerId:'b'},
      {id:'days',prompt:'How many days are in a leap year?',options:[{id:'a',text:'365'},{id:'b',text:'366'},{id:'c',text:'364'}],answerId:'b'},
      {id:'hexagon',prompt:'How many sides does a hexagon have?',options:[{id:'a',text:'Five'},{id:'b',text:'Seven'},{id:'c',text:'Six'}],answerId:'c'},
      {id:'light',prompt:'What is the closest star to Earth?',options:[{id:'a',text:'The Sun'},{id:'b',text:'Sirius'},{id:'c',text:'Polaris'}],answerId:'a'}
    ];
    const picked=questions.sort(()=>Math.random()-.5).slice(0,3).map(q=>({...q,options:q.options.sort(()=>Math.random()-.5)}));
    saveGuestWallet(w); return {sessionId:'guest-'+crypto.randomUUID(),questions:picked.map(({answerId,...q})=>q),_answers:picked.map(q=>({questionId:q.id,answerId:q.answerId}))};
  }
  let guestGameAnswers=null;
  function guestCompleteGame(data) {
    if(!guestGameAnswers) throw new Error('Start a guest quiz before submitting answers.');
    const score=guestGameAnswers.reduce((n,q)=>n+(data.answers.find(a=>a.questionId===q.questionId)?.optionId===q.answerId?1:0),0);
    guestGameAnswers=null; const w=guestWallet(); guestTx(w,5,'mini_game','Guest test Quick Quiz completed');
    return {score,total:3,pointsAwarded:5,balance:w.balance};
  }
  function guestBoost(durationMinutes) {
    const costs={30:125,60:225,180:550,360:950,720:1650,1440:2700};
    const w=guestWallet(), cost=costs[durationMinutes];
    if(!cost) throw new Error('Choose a supported boost duration.');
    if(w.activeBoost && new Date(w.activeBoost.endsAt)>new Date()) throw new Error('A guest test boost is already active.');
    if(w.balance<cost) throw new Error('Not enough guest test points.');
    guestTx(w,-cost,'front_and_center_boost','Guest test Front & Center boost');
    w.activeBoost={id:'guest-boost',durationMinutes,pointsSpent:cost,startsAt:new Date().toISOString(),endsAt:new Date(Date.now()+durationMinutes*60000).toISOString()};
    saveGuestWallet(w); return {boost:w.activeBoost,balance:w.balance};
  }

  window.SEEN_API = Object.freeze({
    isGuestMode,
    getGuestId: guestId,
    grantGuestTestPoints: guestGrantTestPoints,
    isConfigured,
    request,
    getToken,
    getUser,
    saveSession,
    clearSession,
    createGuestAccount: () => request('/api/auth/guest', { method: 'POST', body: JSON.stringify({ guestId: guestId() }) }),
    register: data => request('/api/auth/register', { method: 'POST', body: JSON.stringify(data) }),
    login: data => request('/api/auth/login', { method: 'POST', body: JSON.stringify(data) }),
    verifyEmailCode: data => request('/api/auth/verify-code', { method: 'POST', body: JSON.stringify(data), skipAuth: true }),
    resendEmailCode: data => request('/api/auth/resend-code', { method: 'POST', body: JSON.stringify(data), skipAuth: true }),
    me: () => request('/api/auth/me'),
    getAgreementStatus: () => request('/api/auth/agreement-status'),
    acceptAgreement: data => request('/api/auth/accept-agreement', { method: 'POST', body: JSON.stringify(data) }),
    logout: () => request('/api/auth/logout', { method: 'POST' }),
    terminateAccount: () => request('/api/auth/account', { method: 'DELETE' }),
    getProfiles: params => request('/api/profiles' + (params ? '?' + new URLSearchParams(params) : '')),
    getProfileBoosts: userIds => {
      const ids = (Array.isArray(userIds) ? userIds : []).filter(Boolean).map(String).slice(0,100);
      return ids.length
        ? request('/api/profiles/boosts?ids=' + encodeURIComponent(ids.join(',')))
        : Promise.resolve({boosts:[]});
    },
    getMyProfile: () => request('/api/profiles/me'),
    getMyProfilePhotos: () => request('/api/profiles/me/photos'),
    uploadProfilePhoto: blob => request('/api/profiles/me/photos/upload',{method:'POST',headers:{'Content-Type':blob.type},body:blob}),
    saveProfilePhotos: photos => request('/api/profiles/me/photos',{method:'POST',body:JSON.stringify({photos})}),
    getMatches: () => request('/api/matches'),
    getMeetingCheck: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/meeting-checks'),
    createMeetingCheck: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/meeting-checks',{method:'POST'}),
    confirmMeeting: (matchId, confirmed) => request('/api/matches/' + encodeURIComponent(matchId) + '/meeting-confirmation',{method:'POST',body:JSON.stringify({confirmed})}),
    getMatchReviewStatus: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/reviews/status'),
    getPresence: userIds => {
      const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String);
      return request('/api/presence?userIds=' + encodeURIComponent(ids.join(',')));
    },
    heartbeatPresence: () => request('/api/presence/heartbeat', { method: 'POST' }),
    markPresenceOffline: () => request('/api/presence/offline', { method: 'POST', keepalive: true }),
    acceptMatch: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/accept',{method:'POST'}),
    rejectMatch: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/reject',{method:'POST'}),
    getProfile: id => request('/api/profiles/' + encodeURIComponent(id)),
    getProfileViews: () => request('/api/profiles/me/views'),
    revealProfileViewer: viewId => request('/api/profiles/me/views/' + encodeURIComponent(viewId) + '/reveal', { method: 'POST' }),
    getReviews: id => request('/api/profiles/' + encodeURIComponent(id) + '/reviews'),
    createReviewMediaUploadUrl: data => request('/api/reviews/media/upload-url', { method: 'POST', body: JSON.stringify(data) }),
    uploadReviewMedia: async (blob,mimeType,mediaType) => {
      const signed = await request('/api/reviews/media/upload-url', {
        method: 'POST',
        body: JSON.stringify({ mimeType, mediaType, sizeBytes: blob.size })
      });
      if (!signed || !signed.uploadUrl || !signed.objectKey) {
        throw new Error('SEEN could not prepare secure review media storage.');
      }
      try {
        const uploaded = await fetch(signed.uploadUrl, {
          method: 'PUT',
          headers: signed.requiredHeaders || { 'Content-Type': mimeType },
          body: blob
        });
        if (uploaded.ok) {
          return { objectKey: signed.objectKey, mediaType, mimeType, sizeBytes: blob.size };
        }
        console.warn('Direct review-media upload returned HTTP ' + uploaded.status + '; retrying through the SEEN API.');
      } catch (error) {
        // Some native WebViews or bucket CORS configurations block cross-origin
        // PUT responses. Retry through the authenticated API so reviews still post.
        console.warn('Direct review-media upload was blocked; retrying through the SEEN API.', error.message);
      }
      return request('/api/reviews/media/upload', {
        method: 'POST',
        headers: { 'Content-Type': mimeType },
        body: blob
      });
    },
    createReview: data => request('/api/reviews', { method: 'POST', body: JSON.stringify(data) }),
    getWallet: () => isGuestMode() ? Promise.resolve(guestGetWallet()) : request('/api/points/wallet'),
    claimDailyLoginReward: () => request('/api/points/login-rewards/claim', { method: 'POST' }),
    chargeLocalAI: async (action, requestId) => {
      const costs={analyze:25,regenerate:10,change_style:5,refine:10};
      const cost=costs[action];
      if(!cost) throw new Error('Invalid SEEN AI action.');
      if(isGuestMode()){
        const w=guestWallet();
        if(w.balance<cost) throw new Error('Not enough guest demo points for this AI action.');
        guestTx(w,-cost,'seen_ai_demo','SEEN AI local inference · '+cost+' points');
        return {cost,balance:w.balance};
      }
      return request('/api/points/ai-debit',{method:'POST',body:JSON.stringify({action,requestId})});
    },
    startAIJob: data => request('/api/ai/jobs', { method: 'POST', body: JSON.stringify(data) }),
    getAIJob: jobId => request('/api/ai/jobs/' + encodeURIComponent(jobId)),
    seenAIRespond: async data => {
      // Guest demo uses the live Railway AI endpoint with a local demo wallet.
      // Only deduct demo points after the server successfully returns generated replies.
      const guest = isGuestMode();
      const wallet = guest ? guestGetWallet().wallet : null;
      const cost = data && data.action === 'refine' ? 10 : data && data.action === 'regenerate' ? 10 : 25;
      if (guest && wallet.balance < cost) throw new Error('Not enough guest demo points for this AI action.');
      // Guest demo credits live in the browser wallet; omit any cached guest auth token
      // so the API treats this as a demo request instead of checking a zero-balance server wallet.
      const result = await request('/api/ai/respond', { method: 'POST', body: JSON.stringify(data), skipAuth: guest });
      if (guest) {
        const w = guestWallet();
        guestTx(w, -cost, 'seen_ai_demo', 'SEEN AI guest demo · ' + cost + ' points');
        result.balance = w.balance;
        result.cost = cost;
      }
      return result;
    },
    claimPoints: kind => isGuestMode() ? Promise.resolve(guestClaimPoints(kind)) : request('/api/points/claim', { method: 'POST', body: JSON.stringify({kind}) }),
    recordDiscoveryAction: data => request('/api/points/actions', { method: 'POST', body: JSON.stringify(data) }),
    rewind: () => request('/api/points/rewind', { method: 'POST' }),
    startFrontAndCenter: durationMinutes => isGuestMode() ? Promise.resolve(guestBoost(durationMinutes)) : request('/api/points/boost', { method: 'POST', body: JSON.stringify({durationMinutes}) }),
    startPointGame: () => isGuestMode() ? Promise.resolve(guestStartGame()).then(game => { guestGameAnswers=game._answers; delete game._answers; return game; }) : request('/api/points/games/start', { method: 'POST' }),
    completePointGame: data => isGuestMode() ? Promise.resolve(guestCompleteGame(data)) : request('/api/points/games/complete', { method: 'POST', body: JSON.stringify(data) }),
    getChatConversations: () => request('/api/chat/conversations'),
    createChatConversation: otherUserId => request('/api/chat/conversations', { method: 'POST', body: JSON.stringify({otherUserId}) }),
    openChatConversation: (otherUserId, conversationId) => request('/api/chat/open', { method: 'POST', body: JSON.stringify({ ...(otherUserId ? {otherUserId} : {}), ...(conversationId ? {conversationId} : {}) }) }),
    getChatMessages: conversationId => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/messages'),
    markChatRead: conversationId => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/read', { method: 'POST' }),
    deleteChatConversation: conversationId => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/delete', { method: 'POST' }),
    getChatGame: conversationId => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/game'),
    inviteChatGame: (conversationId, type, version) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/game/invite', { method: 'POST', body: JSON.stringify({type, ...(version ? {version} : {})}) }),
    respondToChatGame: (conversationId, gameId, response) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/game/respond', { method: 'POST', body: JSON.stringify({gameId, response}) }),
    actOnChatGame: (conversationId, gameId, action, data = {}) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/game/action', { method: 'POST', body: JSON.stringify({gameId, action, ...data}) }),
    subscribeToChatEvents: (onEvent, onError) => {
      let stopped = false;
      let activeController = null;
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const parseBlock = block => {
        let eventName = 'message';
        const data = [];
        block.split(/\r?\n/).forEach(line => {
          if (!line || line.startsWith(':')) return;
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        });
        if (!data.length) return;
        try { onEvent && onEvent({ type: eventName, data: JSON.parse(data.join('\n')) }); }
        catch (error) { console.warn('Could not parse a SEEN live chat event:', error); }
      };
      const connect = async () => {
        while (!stopped) {
          const token = getToken();
          if (!token || !isConfigured()) { await sleep(1500); continue; }
          activeController = new AbortController();
          try {
            const response = await fetch(baseUrl() + '/api/chat/events', {
              method: 'GET',
              headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' },
              cache: 'no-store',
              credentials: 'omit',
              signal: activeController.signal
            });
            if (!response.ok || !response.body) throw new Error('SEEN live chat connection could not be opened.');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (!stopped) {
              const part = await reader.read();
              if (part.done) break;
              buffer += decoder.decode(part.value, { stream: true });
              let boundary;
              while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
                const block = buffer.slice(0, boundary);
                const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
                buffer = buffer.slice(boundary + separator.length);
                parseBlock(block);
              }
            }
          } catch (error) {
            if (!stopped && error.name !== 'AbortError') {
              if (typeof onError === 'function') onError(error);
              else console.warn('SEEN live chat stream disconnected:', error.message);
            }
          } finally {
            activeController = null;
          }
          if (!stopped) await sleep(1800);
        }
      };
      void connect();
      return () => { stopped = true; activeController?.abort(); };
    },
    uploadChatMedia: async (conversationId, blob, mediaType) => {
      const mimeType = String(blob && blob.type || '').split(';')[0].trim().toLowerCase();
      if (!mimeType || !['photo','voice'].includes(mediaType)) {
        throw new Error('Choose a supported photo or voice memo before uploading.');
      }
      const base = '/api/chat/conversations/' + encodeURIComponent(conversationId);
      const signed = await request(base + '/media/upload-url', {
        method: 'POST',
        body: JSON.stringify({ mimeType, mediaType, sizeBytes: blob.size })
      });
      if (!signed || !signed.uploadUrl || !signed.objectKey) {
        throw new Error('SEEN could not prepare secure chat media storage.');
      }
      try {
        const uploaded = await fetch(signed.uploadUrl, {
          method: 'PUT',
          headers: signed.requiredHeaders || { 'Content-Type': mimeType },
          body: blob
        });
        if (uploaded.ok) {
          return { objectKey: signed.objectKey, mediaType, mimeType, sizeBytes: blob.size };
        }
        console.warn('Direct chat-media upload returned HTTP ' + uploaded.status + '; retrying through the SEEN API.');
      } catch (error) {
        // iOS WebViews or bucket CORS may block the storage response; the API fallback
        // stores the same bytes through the authenticated SEEN server.
        console.warn('Direct chat-media upload was blocked; retrying through the SEEN API.', error.message);
      }
      return request(base + '/media/upload', {
        method: 'POST',
        headers: { 'Content-Type': mimeType },
        body: blob
      });
    },
    sendChatMediaMessage: (conversationId, media) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/messages', {
      method: 'POST',
      body: JSON.stringify({ type: media.mediaType, media })
    }),
    sendChatMessage: (conversationId, body) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/messages', { method: 'POST', body: JSON.stringify({body}) }),
    sendDemoChatReply: (conversationId, body) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/demo-reply', { method: 'POST', body: JSON.stringify({body}) }),
    sendDemoChatExchange: (conversationId, body, reply) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/demo-exchange', { method: 'POST', body: JSON.stringify({body, reply}) }),
    updateMyProfile: data => request('/api/profiles/me', { method: 'PATCH', body: JSON.stringify(data) })
  });

/**
 * A once-per-day in-app reminder for the Daily Login Rewards track.
 * The same item also remains in Notifications until the daily reward is claimed.
 */
(function initSeenDailyLoginReminder() {
  let checking = false;

  function ensureDailyRewardToast() {
    if (document.getElementById('seen-daily-login-toast')) return;
    const style = document.createElement('style');
    style.id = 'seen-daily-login-toast-styles';
    style.textContent = `
      #seen-daily-login-toast{position:fixed;left:14px;right:14px;bottom:calc(94px + env(safe-area-inset-bottom,0px));z-index:12001;display:flex;align-items:center;gap:12px;padding:14px 15px;border:1px solid rgba(196,181,253,.5);border-radius:17px;background:rgba(17,15,25,.98);box-shadow:0 12px 36px rgba(0,0,0,.48),0 0 22px rgba(124,58,237,.22);color:#fff;text-align:left;font:inherit;cursor:pointer;backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);animation:seenDailyToastIn .22s ease-out}
      #seen-daily-login-toast[hidden]{display:none!important}
      #seen-daily-login-toast .seen-daily-copy{display:flex;flex-direction:column;min-width:0;flex:1;gap:3px}
      #seen-daily-login-toast .seen-daily-title{font-size:12px;font-weight:900;color:#d8ccff}
      #seen-daily-login-toast .seen-daily-message{font-size:11px;color:#f3f0fa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #seen-daily-login-toast .seen-daily-arrow{font-size:22px;color:#c4b5fd;line-height:1}
      @keyframes seenDailyToastIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
      @media(prefers-reduced-motion:reduce){#seen-daily-login-toast{animation:none}}
    `;
    document.head.appendChild(style);
    const toast = document.createElement('button');
    toast.type = 'button';
    toast.id = 'seen-daily-login-toast';
    toast.hidden = true;
    toast.innerHTML = '<span class="seen-daily-copy"><span class="seen-daily-title">Your daily SEEN reward is ready</span><span class="seen-daily-message"></span></span><span class="seen-daily-arrow" aria-hidden="true">›</span>';
    toast.addEventListener('click',() => {
      window.location.href = 'store.html?tab=redeem-points#daily-login-rewards';
    });
    document.body.appendChild(toast);
  }

  async function checkDailyLoginReward() {
    if (checking || !window.SEEN_API || !SEEN_API.getToken() || !SEEN_API.isConfigured()) return;
    checking = true;
    try {
      const response = await SEEN_API.getWallet();
      const daily = response && response.wallet && response.wallet.dailyLogin;
      if (!daily || daily.claimedToday || !daily.claimableDay) return;
      const dateKey = String(daily.today || new Date().toISOString().slice(0,10));
      const storageKey = 'seen_daily_login_reminder_shown:' + dateKey;
      if (localStorage.getItem(storageKey) === '1') return;
      ensureDailyRewardToast();
      const toast = document.getElementById('seen-daily-login-toast');
      const reward = (daily.rewards || []).find(item => Number(item.day) === Number(daily.claimableDay));
      toast.querySelector('.seen-daily-message').textContent =
        'Day ' + daily.claimableDay + ' is ready — ' + (reward ? reward.title : 'claim your free daily award') + '. Tap to claim.';
      toast.hidden = false;
      localStorage.setItem(storageKey,'1');
      window.setTimeout(() => { if (toast.isConnected) toast.hidden = true; },8000);
    } catch (error) {
      // Keep the shared shell quiet if the wallet is temporarily unavailable.
      if (error.status !== 401) console.warn('Could not check the daily SEEN reward reminder:',error.message);
    } finally {
      checking = false;
    }
  }

  window.addEventListener('seen:session-updated',checkDailyLoginReward);
  window.addEventListener('focus',checkDailyLoginReward);
  document.addEventListener('visibilitychange',() => { if (!document.hidden) checkDailyLoginReward(); });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded',() => window.setTimeout(checkDailyLoginReward,4500),{once:true});
  } else {
    window.setTimeout(checkDailyLoginReward,4500);
  }
})();

/**
 * Shared live messaging runtime. Every SEEN page loads api-client.js, so a
 * single authenticated stream powers unread badges and in-app message toasts.
 */
(function initSeenMessagingRuntime() {
  let stopStream = null;
  let refreshing = false;
  let refreshAgain = false;

  function setUnreadBadge(count) {
    const badge = document.getElementById('message-request-badge');
    const button = document.getElementById('home-messages-button');
    if (!badge) return;
    const total = Math.max(0, Number(count) || 0);
    badge.textContent = total > 9 ? '9+' : String(total);
    badge.hidden = total === 0;
    button?.setAttribute('aria-label', total
      ? (total === 1 ? 'Messages, 1 unread message' : 'Messages, ' + total + ' unread messages')
      : 'Messages');
  }

  async function refreshUnreadCount() {
    if (refreshing) { refreshAgain = true; return; }
    if (!window.SEEN_API || !SEEN_API.getToken()) {
      setUnreadBadge(0);
      return;
    }
    refreshing = true;
    try {
      const result = await SEEN_API.getChatConversations();
      const total = (Array.isArray(result.conversations) ? result.conversations : [])
        .reduce((sum, conversation) => sum + Math.max(0, Number(conversation.unread_count) || 0), 0);
      setUnreadBadge(total);
    } catch (error) {
      console.warn('Could not refresh SEEN unread message count:', error.message);
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        void refreshUnreadCount();
      }
    }
  }

  function ensureToastStyles() {
    if (document.getElementById('seen-live-message-styles')) return;
    const style = document.createElement('style');
    style.id = 'seen-live-message-styles';
    style.textContent = `
      #seen-live-message-toast{position:fixed;left:14px;right:14px;bottom:calc(94px + env(safe-area-inset-bottom,0px));z-index:12000;display:flex;align-items:center;gap:12px;padding:13px 15px;border:1px solid rgba(196,181,253,.45);border-radius:17px;background:rgba(17,15,25,.97);box-shadow:0 12px 36px rgba(0,0,0,.48),0 0 22px rgba(124,58,237,.2);color:#fff;text-align:left;font:inherit;cursor:pointer;backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);animation:seenToastIn .2s ease-out}
      #seen-live-message-toast[hidden]{display:none!important}
      #seen-live-message-toast .seen-toast-copy{display:flex;flex-direction:column;min-width:0;flex:1;gap:3px}
      #seen-live-message-toast .seen-toast-title{font-size:12px;font-weight:800;letter-spacing:.02em;color:#d8ccff}
      #seen-live-message-toast .seen-toast-preview{font-size:12px;color:#f3f0fa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #seen-live-message-toast .seen-toast-arrow{font-size:20px;color:#c4b5fd;line-height:1}
      @keyframes seenToastIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
      @media(prefers-reduced-motion:reduce){#seen-live-message-toast{animation:none}}
    `;
    document.head.appendChild(style);
  }

  let toastTimer = null;
  function showMessageToast(detail) {
    if (!detail || !detail.senderId || !detail.conversationId) return;
    const user = SEEN_API.getUser();
    if (user?.id && String(user.id) === String(detail.senderId)) return;
    const currentConversation = new URLSearchParams(window.location.search).get('conversationId');
    const isCurrentChat = /Texting\.html$/i.test(window.location.pathname) &&
      String(currentConversation || '') === String(detail.conversationId);
    if (isCurrentChat) return;

    ensureToastStyles();
    let toast = document.getElementById('seen-live-message-toast');
    if (!toast) {
      toast = document.createElement('button');
      toast.type = 'button';
      toast.id = 'seen-live-message-toast';
      toast.hidden = true;
      toast.innerHTML = '<span class="seen-toast-copy"><span class="seen-toast-title"></span><span class="seen-toast-preview"></span></span><span class="seen-toast-arrow" aria-hidden="true">›</span>';
      document.body.appendChild(toast);
    }
    const name = String(detail.senderName || 'New message').trim() || 'New message';
    const preview = String(detail.message?.body || 'Sent you a message').trim();
    toast.querySelector('.seen-toast-title').textContent = name;
    toast.querySelector('.seen-toast-preview').textContent = preview;
    toast.setAttribute('aria-label', 'New message from ' + name + '. Open conversation.');
    toast.onclick = () => {
      const id = detail.senderId;
      const contactName = detail.senderName || 'SEEN member';
      window.location.href = 'Texting.html?id=' + encodeURIComponent(id) +
        '&name=' + encodeURIComponent(contactName) +
        '&conversationId=' + encodeURIComponent(detail.conversationId);
    };
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 5500);
  }

  function stop() {
    if (stopStream) stopStream();
    stopStream = null;
  }

  function start() {
    if (!window.SEEN_API || !SEEN_API.getToken()) {
      stop();
      setUnreadBadge(0);
      return;
    }
    if (stopStream) return;
    refreshUnreadCount();
    stopStream = SEEN_API.subscribeToChatEvents(event => {
      if (!event || !event.data) return;
      if (event.type === 'unread-count') {
        setUnreadBadge(event.data.count);
        return;
      }
      if (event.type !== 'message') return;
      window.dispatchEvent(new CustomEvent('seen:chat-message', { detail: event.data }));
      showMessageToast(event.data);
    }, error => console.warn('SEEN live chat stream will reconnect:', error.message));
  }

  function restart() {
    stop();
    start();
  }

  window.addEventListener('seen:session-updated', restart);
  window.addEventListener('seen:unread-count-changed', refreshUnreadCount);
  window.addEventListener('storage', event => {
    if (event.key === 'seen_api_token' || event.key === 'seen_api_user' || event.key === null) restart();
  });
  window.addEventListener('focus', refreshUnreadCount);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshUnreadCount();
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();

})();


/**
 * One shared heartbeat across every SEEN page that includes api-client.js.
 * A member is considered online while a foreground page has checked in
 * within the backend's 75-second presence window.
 */
(function initSeenPresenceRuntime() {
  let heartbeatTimer = null;
  let heartbeatInFlight = false;

  async function sendHeartbeat() {
    if (document.hidden || heartbeatInFlight || !window.SEEN_API ||
        !SEEN_API.isConfigured() || !SEEN_API.getToken()) return;
    heartbeatInFlight = true;
    try {
      await SEEN_API.heartbeatPresence();
    } catch (error) {
      // A missed heartbeat naturally ages into Offline; don't interrupt the app.
      if (error.status !== 401) console.warn('SEEN presence heartbeat missed:', error.message);
    } finally {
      heartbeatInFlight = false;
    }
  }

  function restartHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (!window.SEEN_API || !SEEN_API.isConfigured() || !SEEN_API.getToken()) return;
    if (!document.hidden) void sendHeartbeat();
    heartbeatTimer = window.setInterval(() => {
      if (!document.hidden) void sendHeartbeat();
    }, 45000);
  }

  window.addEventListener('seen:session-updated', restartHeartbeat);
  window.addEventListener('storage', event => {
    if (event.key === 'seen_api_token' || event.key === null) restartHeartbeat();
  });
  window.addEventListener('focus', () => { void sendHeartbeat(); });
  async function markOffline() {
    if (!window.SEEN_API || !SEEN_API.isConfigured() || !SEEN_API.getToken()) return;
    try { await SEEN_API.markPresenceOffline(); }
    catch (error) { if (error.status !== 401) console.warn('SEEN offline signal missed:', error.message); }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void markOffline();
    else void sendHeartbeat();
  });
  window.addEventListener('pagehide', () => { void markOffline(); });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restartHeartbeat, { once: true });
  } else {
    restartHeartbeat();
  }
})();


/**
 * Premium molten-metal Spotlight border.
 * One small WebGL canvas is attached to each active card; the existing
 * card-sheen pseudo-elements remain untouched and continue to animate.
 */
(function initSeenMoltenSpotlightBorders() {
  const PREVIEW_SELECTOR = '.seen-boost-card-frame.is-spotlight';
  const DISCOVER_EXPLORE_SELECTOR = [
    '#main-card.is-front-and-center',
    '.card-item.is-front-and-center',
    '.profile-feed-item.is-front-and-center'
  ].join(',');
  const SELECTOR = [PREVIEW_SELECTOR,DISCOVER_EXPLORE_SELECTOR].join(',');
  const MAX_CONTEXTS = 4;
  const BLEED = 110;
  const renderers = new Map();
  let animationFrame = 0;
  let startedAt = 0;
  let mutationObserver = null;
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const style = document.createElement('style');
  style.id = 'seen-molten-spotlight-style';
  style.textContent = `
    .seen-molten-target{position:relative!important;isolation:isolate}
    .seen-molten-border{position:absolute!important;left:-${BLEED}px!important;top:-${BLEED}px!important;width:calc(100% + ${BLEED * 2}px)!important;height:calc(100% + ${BLEED * 2}px)!important;display:block!important;pointer-events:none!important;z-index:80!important;overflow:visible!important;background:transparent!important;border:0!important;padding:0!important;margin:0!important}
    .seen-molten-fallback{outline:2px solid rgba(255,135,32,.92)!important;outline-offset:-2px!important;box-shadow:0 0 0 1px rgba(255,226,162,.32),0 0 12px rgba(255,143,31,.72),0 0 26px rgba(255,55,7,.3)!important}
    @media(prefers-reduced-motion:reduce){.seen-molten-fallback{box-shadow:0 0 0 1px rgba(255,226,162,.38),0 0 12px rgba(255,143,31,.35)!important}}
  `;
  (document.head || document.documentElement).appendChild(style);

  const vertexSource = `
    attribute vec2 p;
    void main(){gl_Position=vec4(p,0.0,1.0);}
  `;
  const previewFragmentSource = `
    precision highp float;
    uniform vec2 u_resolution;
    uniform vec2 u_halfSize;
    uniform float u_radius;
    uniform float u_dpr;
    uniform float u_time;

    float hash(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
                 mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
    }
    float fbm(vec2 p) {
      float v = 0.0, a = 0.5;
      for (int i = 0; i < 4; i++) {
        v += a * noise(p);
        p = mat2(1.6, 1.2, -1.2, 1.6) * p;
        a *= 0.5;
      }
      return v;
    }
    float sdRoundBox(vec2 p, vec2 b, float radius) {
      vec2 q = abs(p) - (b - vec2(radius));
      return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
    }

    void main() {
      vec2 p = gl_FragCoord.xy / u_dpr - u_resolution * 0.5;
      vec2 q = p * 0.018;
      vec2 w = vec2(fbm(q + vec2(u_time * 0.5, -u_time * 0.9)),
                    fbm(q + vec2(5.2, -u_time * 1.2))) - 0.47;
      float radius = min(u_radius, min(u_halfSize.x, u_halfSize.y));
      float d = sdRoundBox(p + w * 30.0, u_halfSize, radius);
      float a = atan(p.y / max(u_halfSize.y, 1.0), p.x / max(u_halfSize.x, 1.0));

      // Big surging body.
      float surge = pow(0.5 + 0.5 * sin(a * 3.0 - u_time * 2.6), 3.0);
      float width = 7.0 + 10.0 * fbm(p * 0.03 + u_time) + 14.0 * surge;
      float body = 1.0 - smoothstep(width * 0.3, width, abs(d));
      float n = noise(p * 0.06 + w * 7.0 - vec2(0.0, u_time * 1.8));
      float glint = pow(1.0 - abs(n * 2.0 - 1.0), 6.0);
      float foam = smoothstep(0.45, 0.8, fbm(p * 0.09 - vec2(0.0, u_time * 3.0)))
                 * exp(-abs(d - width * 0.8) * 0.2);

      vec3 col = mix(vec3(0.5, 0.02, 0.0), vec3(1.0, 0.35, 0.0), fbm(q * 2.0 - u_time * 0.4)) * body;
      col += vec3(1.0, 0.85, 0.4) * glint * body;
      col += vec3(1.0, 0.8, 0.35) * foam * (0.35 + surge);

      // Three streams twisting around the rounded frame.
      for (int i = 0; i < 3; i++) {
        float fi = float(i);
        float offset = sin(a * (4.0 + fi) + u_time * (2.0 + fi) + fi * 2.1) * (13.0 + fi * 5.0);
        float line = abs(d - offset - 3.0);
        float pulse = 0.25 + 0.75 * pow(0.5 + 0.5 * sin(a * 2.0 - u_time * (3.0 + fi) + fi * 2.0), 2.0);
        col += vec3(1.0, 0.45, 0.05) * (exp(-line * 0.9) + 0.25 * exp(-line * 0.2)) * pulse * 0.7;
      }

      // Spray flung outward.
      float out_d = sdRoundBox(p, u_halfSize, radius);
      vec2 g = p - normalize(p) * u_time * 45.0;
      vec2 id = floor(g / 22.0);
      float r = hash(id);
      vec2 c = (id + 0.2 + 0.6 * vec2(hash(id + 3.1), hash(id + 7.7))) * 22.0;
      float spray = smoothstep(2.8, 0.6, length(g - c)) * step(0.72, r)
                  * smoothstep(6.0, 24.0, out_d) * exp(-max(out_d, 0.0) * 0.03);
      col += vec3(1.0, 0.7, 0.25) * spray * (0.6 + surge);

      // Caustic light rippling inside the card.
      float inside = smoothstep(0.0, -30.0, d);
      float c1 = noise(p * 0.03 + w * 4.0 + u_time * 0.5);
      float c2 = noise(p * 0.04 - w * 4.0 - u_time * 0.6);
      float caustic = pow(1.0 - abs(c1 - c2), 14.0);
      col += vec3(0.55, 0.14, 0.0) * inside * (0.12 + caustic * 0.4);

      col += vec3(0.9, 0.2, 0.0) * exp(-abs(d) * 0.04) * 0.3;

      // Rising flames.
      float fl = fbm(vec2(p.x * 0.035, p.y * 0.022 - u_time * 2.4) + w * 2.0);
      float below = sdRoundBox(p - vec2(0.0, 12.0 + 60.0 * fl * fl), u_halfSize, radius);
      col += vec3(1.0, 0.4, 0.03) * exp(-max(abs(below) - 2.0, 0.0) * 0.1)
             * smoothstep(0.36, 0.74, fl) * smoothstep(-14.0, 3.0, d);

      // Molten fire drops falling from the bottom edge.
      float col_id = floor(p.x / 34.0);
      for (int k = 0; k < 2; k++) {
        float h = hash(vec2(col_id, 4.0 + float(k) * 9.0));
        float phase = fract(u_time * (0.45 + h * 0.4) + h * 7.0);
        vec2 at = vec2((col_id + 0.5) * 34.0 + (h - 0.5) * 14.0,
                       -u_halfSize.y - 8.0 - phase * phase * 95.0);
        vec2 rel = p - at;
        rel.y *= rel.y > 0.0 ? 0.35 : 1.0;
        float len = length(rel);
        float on = step(abs(at.x), u_halfSize.x - 6.0) * (1.0 - phase * phase);
        col += (vec3(1.0, 0.8, 0.3) * smoothstep(4.5, 1.5, len)
              + vec3(1.0, 0.25, 0.0) * exp(-len * 0.25) * 0.7) * on;
      }

      vec2 edge = u_resolution * 0.5 - abs(p);
      col *= smoothstep(0.0, 40.0, min(edge.x, edge.y));
      col = min(col, 1.0);
      float alpha = max(col.r, max(col.g, col.b));
      // The existing canvas renderer uses premultiplied-alpha blending.
      gl_FragColor = vec4(col * alpha, alpha);
    }`;
  const fragmentSource = `
    precision highp float;
    uniform vec2 u_resolution;
    uniform vec2 u_halfSize;
    uniform vec2 u_mid;
    uniform float u_radius;
    uniform float u_dpr;
    uniform float u_time;

    float hash(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
                 mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
    }
    float fbm(vec2 p) {
      float v = 0.0, a = 0.5;
      for (int i = 0; i < 4; i++) {
        v += a * noise(p);
        p = mat2(1.6, 1.2, -1.2, 1.6) * p;
        a *= 0.5;
      }
      return v;
    }
    float cardShape(vec2 p) {
      float radius = min(u_radius, min(u_halfSize.x, u_halfSize.y));
      vec2 q = abs(p) - u_halfSize + vec2(radius);
      return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
    }

    void main() {
      vec2 p = gl_FragCoord.xy / u_dpr - u_mid;
      float d = cardShape(p);
      float h = clamp((p.y + u_halfSize.y) / (u_halfSize.y * 2.0), 0.0, 1.0);

      // Wavy, rising flames: tallest and widest near the bottom.
      vec2 w = vec2(fbm(p * 0.018 + vec2(0.0, -u_time * 0.9)),
                    fbm(p * 0.018 + vec2(4.0, -u_time * 1.2))) - 0.47;
      vec2 s = p + w * vec2(70.0, 40.0);
      float n = fbm(vec2(s.x * 0.04, s.y * 0.016 - u_time * 2.0));
      float reach = mix(100.0, 28.0, h);
      float below = cardShape(vec2(s.x * (1.0 - 0.12 * (1.0 - h)), s.y - n * n * 120.0));
      float flame = exp(-max(below, 0.0) / (reach * 0.3))
                  * smoothstep(0.3, 0.72, n) * smoothstep(-8.0, 6.0, d);
      float wisp = pow(1.0 - abs(noise(vec2(s.x * 0.06, s.y * 0.022 - u_time * 2.6)) * 2.0 - 1.0), 5.0);
      float t = flame * (0.75 + wisp * 0.8);

      // Pool of fire under the card.
      t += exp(-abs(p.y + u_halfSize.y + 8.0) * 0.09)
         * exp(-abs(p.x) / (u_halfSize.x * 1.3)) * (0.4 + n) * 0.8;

      vec3 col = vec3(1.0, 0.28, 0.02) * smoothstep(0.0, 0.45, t);
      col = mix(col, vec3(1.0, 0.66, 0.1), smoothstep(0.4, 0.75, t));
      col = mix(col, vec3(1.0, 0.94, 0.66), smoothstep(0.75, 1.15, t));

      // Glowing card edge.
      float e = d + w.x * 9.0;
      col += vec3(1.0, 0.75, 0.3) * exp(-abs(e) * 0.45)
           + vec3(1.0, 0.35, 0.05) * exp(-abs(e) * 0.08) * 0.55;

      // Floating embers.
      for (int i = 0; i < 3; i++) {
        float fi = float(i), size = 34.0 + fi * 17.0;
        vec2 g = p + vec2(sin(p.y * 0.02 + u_time + fi) * 14.0, -u_time * (30.0 + fi * 22.0));
        vec2 id = floor(g / size);
        float r = hash(id + fi * 13.0);
        vec2 o = g - (id + 0.2 + 0.6 * vec2(hash(id + 3.1), hash(id + 7.7))) * size;
        float ember = (1.0 - smoothstep(0.2, 2.2, length(o * vec2(1.0, 0.45))))
             * step(0.78, r) * exp(-max(d, 0.0) * 0.012) * (1.0 - smoothstep(0.0, 12.0, d))
             * (0.6 + 0.4 * sin(u_time * 7.0 + r * 40.0));
        col += vec3(1.0, 0.55, 0.15) * ember;
      }

      col = min(col, 1.0);

      // The demo's purple card fill is intentionally omitted: SEEN's card
      // artwork is already rendered underneath this transparent fire overlay.
      float alpha = max(col.r, max(col.g, col.b));
      gl_FragColor = vec4(col * alpha, alpha);
    }`;


  function compileShader(gl,type,source){
    const shader=gl.createShader(type);
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS)){
      const error=gl.getShaderInfoLog(shader)||'Unknown shader compile error';
      gl.deleteShader(shader);
      throw new Error(error);
    }
    return shader;
  }

  function createRenderer(target){
    const canvas=document.createElement('canvas');
    canvas.className='seen-molten-border';
    canvas.setAttribute('aria-hidden','true');
    canvas.setAttribute('role','presentation');
    target.classList.add('seen-molten-target');
    target.appendChild(canvas);

    try{
      const gl=canvas.getContext('webgl',{
        alpha:true,premultipliedAlpha:true,antialias:false,
        depth:false,stencil:false,preserveDrawingBuffer:false,
        powerPreference:'low-power'
      });
      if(!gl) throw new Error('WebGL is unavailable on this device.');

      const vertex=compileShader(gl,gl.VERTEX_SHADER,vertexSource);
      const isActivationPreview=target.matches(PREVIEW_SELECTOR);
      const selectedFragmentSource=isActivationPreview?previewFragmentSource:fragmentSource;
      const fragment=compileShader(gl,gl.FRAGMENT_SHADER,selectedFragmentSource);
      const program=gl.createProgram();
      gl.attachShader(program,vertex);
      gl.attachShader(program,fragment);
      gl.linkProgram(program);
      if(!gl.getProgramParameter(program,gl.LINK_STATUS)){
        throw new Error(gl.getProgramInfoLog(program)||'Molten border shader failed to link.');
      }

      const buffer=gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
      gl.useProgram(program);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      const position=gl.getAttribLocation(program,'p');
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);

      const renderer={
        target,canvas,gl,program,buffer,position,
        uniforms:{
          resolution:gl.getUniformLocation(program,'u_resolution'),
          halfSize:gl.getUniformLocation(program,'u_halfSize'),
          mid:gl.getUniformLocation(program,'u_mid'),
          radius:gl.getUniformLocation(program,'u_radius'),
          dpr:gl.getUniformLocation(program,'u_dpr'),
          time:gl.getUniformLocation(program,'u_time')
        },
        width:0,height:0,dpr:1,cssWidth:0,cssHeight:0,radius:18,
        resizeObserver:null
      };
      resizeRenderer(renderer);
      if(typeof ResizeObserver!=='undefined'){
        renderer.resizeObserver=new ResizeObserver(()=>resizeRenderer(renderer));
        renderer.resizeObserver.observe(target);
      }
      target.classList.remove('seen-molten-fallback');
      return renderer;
    }catch(error){
      canvas.remove();
      target.classList.remove('seen-molten-target');
      target.classList.add('seen-molten-fallback');
      console.warn('SEEN molten Spotlight border fell back to CSS:',error.message);
      return null;
    }
  }

  function resizeRenderer(renderer){
    const rect=renderer.target.getBoundingClientRect();
    if(rect.width<2||rect.height<2) return;
    const dpr=Math.min(window.devicePixelRatio||1,1.5);
    const cssWidth=rect.width+BLEED*2;
    const cssHeight=rect.height+BLEED*2;
    const width=Math.max(1,Math.round(cssWidth*dpr));
    const height=Math.max(1,Math.round(cssHeight*dpr));
    if(width!==renderer.width||height!==renderer.height){
      renderer.canvas.width=width;
      renderer.canvas.height=height;
      renderer.width=width;
      renderer.height=height;
      renderer.gl.viewport(0,0,width,height);
    }
    renderer.dpr=dpr;
    renderer.cssWidth=cssWidth;
    renderer.cssHeight=cssHeight;
    const stage=renderer.target.matches('.seen-boost-card-frame')
      ? renderer.target.querySelector('.seen-boost-card-stage')
      : null;
    const radiusElement=stage||renderer.target;
    const computed=getComputedStyle(radiusElement);
    const radiusValue=parseFloat(computed.borderTopLeftRadius);
    renderer.radius=Number.isFinite(radiusValue)?radiusValue:(
      renderer.target.classList.contains('profile-feed-item')?0:20
    );
  }

  function drawRenderer(renderer,time){
    if(!renderer.target.isConnected||renderer.target.hidden) return;
    const gl=renderer.gl;
    gl.useProgram(renderer.program);
    gl.bindBuffer(gl.ARRAY_BUFFER,renderer.buffer);
    gl.enableVertexAttribArray(renderer.position);
    gl.vertexAttribPointer(renderer.position,2,gl.FLOAT,false,0,0);
    gl.viewport(0,0,renderer.width,renderer.height);
    gl.clearColor(0,0,0,0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const u=renderer.uniforms;
    gl.uniform2f(u.resolution,renderer.cssWidth,renderer.cssHeight);
    gl.uniform2f(u.halfSize,
      Math.max(1,renderer.cssWidth*0.5-BLEED),
      Math.max(1,renderer.cssHeight*0.5-BLEED)
    );
    gl.uniform2f(u.mid, BLEED + Math.max(1,renderer.cssWidth*0.5-BLEED), BLEED + Math.max(1,renderer.cssHeight*0.5-BLEED));
    gl.uniform1f(u.radius,renderer.radius);
    gl.uniform1f(u.dpr,renderer.dpr);
    gl.uniform1f(u.time,time);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
  }

  function removeRenderer(target,renderer){
    if(renderer.resizeObserver) renderer.resizeObserver.disconnect();
    try{
      const lose=renderer.gl.getExtension('WEBGL_lose_context');
      if(lose) lose.loseContext();
    }catch(error){}
    renderer.canvas.remove();
    target.classList.remove('seen-molten-target','seen-molten-fallback');
  }

  function isVisibleTarget(target){
    if(!target.isConnected||target.hidden) return false;
    const style=getComputedStyle(target);
    if(style.display==='none'||style.visibility==='hidden') return false;
    const rect=target.getBoundingClientRect();
    return rect.width>2&&rect.height>2&&rect.bottom>0&&rect.top<window.innerHeight&&
      rect.right>0&&rect.left<window.innerWidth;
  }

  function syncTargets(){
    const targets=Array.from(document.querySelectorAll(SELECTOR)).filter(isVisibleTarget);
    const visibleTargets=new Set(targets);
    const allowed=new Set(targets.slice(0,MAX_CONTEXTS));
    document.querySelectorAll('.seen-molten-fallback').forEach(target=>{
      if(!visibleTargets.has(target)) target.classList.remove('seen-molten-fallback');
    });
    for(const [target,renderer] of renderers){
      if(!allowed.has(target)||!target.isConnected){
        if(renderer) removeRenderer(target,renderer);
        else target.classList.remove('seen-molten-fallback');
        renderers.delete(target);
      }
    }
    targets.forEach(target=>{
      if(renderers.has(target)) return;
      if(renderers.size>=MAX_CONTEXTS){
        target.classList.add('seen-molten-fallback');
        return;
      }
      renderers.set(target,createRenderer(target));
    });
    if(renderers.size) startAnimation();
    else stopAnimation();
  }

  function animate(now){
    animationFrame=0;
    if(document.hidden) return;
    if(!startedAt) startedAt=now;
    const time=reducedMotion?0:(now-startedAt)/1000;
    for(const [target,renderer] of renderers){
      if(renderer) drawRenderer(renderer,time);
      if(!target.isConnected) syncTargets();
    }
    if(!reducedMotion&&renderers.size) animationFrame=requestAnimationFrame(animate);
  }

  function startAnimation(){
    if(animationFrame||document.hidden||reducedMotion) {
      if(reducedMotion){
        for(const renderer of renderers.values()) if(renderer) drawRenderer(renderer,0);
      }
      return;
    }
    if(!startedAt) startedAt=performance.now();
    animationFrame=requestAnimationFrame(animate);
  }

  function stopAnimation(){
    if(animationFrame) cancelAnimationFrame(animationFrame);
    animationFrame=0;
  }

  function refresh(){
    for(const renderer of renderers.values()) if(renderer) resizeRenderer(renderer);
    startAnimation();
  }

  let syncScheduled=false;
  function scheduleSync(){
    if(syncScheduled) return;
    syncScheduled=true;
    requestAnimationFrame(()=>{
      syncScheduled=false;
      syncTargets();
    });
  }

  function init(){
    syncTargets();
    mutationObserver=new MutationObserver(()=>syncTargets());
    mutationObserver.observe(document.documentElement,{
      subtree:true,childList:true,attributes:true,attributeFilter:['class','hidden','style']
    });
    window.addEventListener('resize',()=>{refresh();scheduleSync();},{passive:true});
    window.addEventListener('scroll',scheduleSync,{passive:true,capture:true});
    window.addEventListener('orientationchange',()=>window.setTimeout(()=>{refresh();scheduleSync();},120),{passive:true});
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden) stopAnimation();
      else {refresh();scheduleSync();startAnimation();}
    });
    window.addEventListener('pagehide',stopAnimation);
    window.addEventListener('pageshow',()=>{refresh();scheduleSync();startAnimation();});
  }

  if(document.readyState==='loading'){
    document.addEventListener('DOMContentLoaded',init,{once:true});
  }else{
    init();
  }
})();
