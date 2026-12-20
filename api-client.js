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
    if (!isConfigured()) {
      throw new Error('The SEEN API URL has not been connected yet. Deploy the backend on Railway and add its public URL to api-config.js.');
    }

    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

    const token = getToken();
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
      throw new Error(payload.error || 'The request could not be completed.');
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
  }

  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  function getUser() {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); }
    catch { return null; }
  }

  window.SEEN_API = Object.freeze({
    isConfigured,
    request,
    getToken,
    getUser,
    saveSession,
    clearSession,
    register: data => request('/api/auth/register', { method: 'POST', body: JSON.stringify(data) }),
    login: data => request('/api/auth/login', { method: 'POST', body: JSON.stringify(data) }),
    me: () => request('/api/auth/me'),
    logout: () => request('/api/auth/logout', { method: 'POST' }),
    getProfiles: params => request('/api/profiles' + (params ? '?' + new URLSearchParams(params) : '')),
    getProfile: id => request('/api/profiles/' + encodeURIComponent(id)),
    getProfileViews: () => request('/api/profiles/me/views'),
    revealProfileViewer: viewId => request('/api/profiles/me/views/' + encodeURIComponent(viewId) + '/reveal', { method: 'POST' }),
    getReviews: id => request('/api/profiles/' + encodeURIComponent(id) + '/reviews'),
    createReview: data => request('/api/reviews', { method: 'POST', body: JSON.stringify(data) }),
    getWallet: () => request('/api/points/wallet'),
    seenAIRespond: data => request('/api/ai/respond', { method: 'POST', body: JSON.stringify(data) }),
    claimPoints: kind => request('/api/points/claim', { method: 'POST', body: JSON.stringify({kind}) }),
    recordDiscoveryAction: data => request('/api/points/actions', { method: 'POST', body: JSON.stringify(data) }),
    rewind: () => request('/api/points/rewind', { method: 'POST' }),
    startFrontAndCenter: durationMinutes => request('/api/points/boost', { method: 'POST', body: JSON.stringify({durationMinutes}) }),
    startPointGame: () => request('/api/points/games/start', { method: 'POST' }),
    completePointGame: data => request('/api/points/games/complete', { method: 'POST', body: JSON.stringify(data) }),
    updateMyProfile: data => request('/api/profiles/me', { method: 'PATCH', body: JSON.stringify(data) })
  });
})();
