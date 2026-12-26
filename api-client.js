(function () {
  'use strict';

  const TOKEN_KEY = 'seen_api_token';
  const USER_KEY = 'seen_api_user';

  function baseUrl() {
    return String(window.SEEN_API_BASE_URL || '').trim().replace(/\/+$/, '');
  }

  function isConfigured() {
    return /^https:\/\//i.test(baseUrl()) && !/YOUR-SERVICE|example\.com/i.test(baseUrl());
  }

  async function request(path, options = {}) {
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

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; }
    catch { return ''; }
  }

  function saveSession(token, user) {
    if (!token) throw new Error('The server did not return a session token.');
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user || {}));
    // A registered sign-in must never inherit an old browser-only guest wallet.
    clearLegacyGuestState();
  }

  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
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
    getMyProfile: () => request('/api/profiles/me'),
    getMyProfilePhotos: () => request('/api/profiles/me/photos'),
    uploadProfilePhoto: blob => request('/api/profiles/me/photos/upload',{method:'POST',headers:{'Content-Type':blob.type},body:blob}),
    saveProfilePhotos: photos => request('/api/profiles/me/photos',{method:'POST',body:JSON.stringify({photos})}),
    getMatches: () => request('/api/matches'),
    getMeetingCheck: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/meeting-checks'),
    createMeetingCheck: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/meeting-checks',{method:'POST'}),
    confirmMeeting: (matchId, confirmed) => request('/api/matches/' + encodeURIComponent(matchId) + '/meeting-confirmation',{method:'POST',body:JSON.stringify({confirmed})}),
    acceptMatch: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/accept',{method:'POST'}),
    rejectMatch: matchId => request('/api/matches/' + encodeURIComponent(matchId) + '/reject',{method:'POST'}),
    getProfile: id => request('/api/profiles/' + encodeURIComponent(id)),
    getProfileViews: () => request('/api/profiles/me/views'),
    revealProfileViewer: viewId => request('/api/profiles/me/views/' + encodeURIComponent(viewId) + '/reveal', { method: 'POST' }),
    getReviews: id => request('/api/profiles/' + encodeURIComponent(id) + '/reviews'),
    createReviewMediaUploadUrl: data => request('/api/reviews/media/upload-url', { method: 'POST', body: JSON.stringify(data) }),
    uploadReviewMedia: (blob,mimeType) => request('/api/reviews/media/upload', { method: 'POST', headers: { 'Content-Type': mimeType }, body: blob }),
    createReview: data => request('/api/reviews', { method: 'POST', body: JSON.stringify(data) }),
    getWallet: () => isGuestMode() ? Promise.resolve(guestGetWallet()) : request('/api/points/wallet'),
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
    getChatMessages: conversationId => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/messages'),
    sendChatMessage: (conversationId, body) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/messages', { method: 'POST', body: JSON.stringify({body}) }),
    sendDemoChatReply: (conversationId, body) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/demo-reply', { method: 'POST', body: JSON.stringify({body}) }),
    sendDemoChatExchange: (conversationId, body, reply) => request('/api/chat/conversations/' + encodeURIComponent(conversationId) + '/demo-exchange', { method: 'POST', body: JSON.stringify({body, reply}) }),
    updateMyProfile: data => request('/api/profiles/me', { method: 'PATCH', body: JSON.stringify(data) })
  });
})();
