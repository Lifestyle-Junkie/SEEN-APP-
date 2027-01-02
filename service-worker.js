'use strict';

const DATABASE_NAME = 'seen-share-bridge';
const STORE_NAME = 'incoming';
const MAX_SHARED_BYTES = 12 * 1024 * 1024;

const APP_SHELL_CACHE = 'seen-shell-20270102-saved-profiles-chat-panel-v3';
const APP_SHELL_PAGES = [
  './index.html',
  './discover.html',
  './Explore.html',
  './blind-chat.html',
  './profile.html',
  './messages.html',
  './Texting.html',
  './store.html',
  './notification.html',
  './agreement.html',
  './about-you.html',
  './settings.html',
  './saved.html',
  './blocked.html',
  './add-photos.html',
  './seen-ai.html'
];

const APP_SHELL_IMAGES = ['./default-avatar.svg', './Girlwithhat.webp', './Lightskin.webp', './gamergirl.webp'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_SHELL_CACHE);
    await Promise.all([...APP_SHELL_PAGES, ...APP_SHELL_IMAGES].map(async path => {
      try {
        const request = new Request(new URL(path, self.registration.scope).href, { cache: 'reload' });
        const response = await fetch(request);
        if (response && response.ok && response.type !== 'opaque') {
          await cache.put(request, response.clone());
        }
      } catch (error) {
        // A single optional page must not prevent the app shell from installing.
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith('seen-shell-') && name !== APP_SHELL_CACHE)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});


function openShareDatabase() {
  return new Promise((resolve,reject) => {
    const request = indexedDB.open(DATABASE_NAME,1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open share storage.'));
  });
}

async function saveSharedScreenshot(file) {
  const database = await openShareDatabase();
  return new Promise((resolve,reject) => {
    const transaction = database.transaction(STORE_NAME,'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    store.clear();
    store.put({file,createdAt:Date.now(),name:String(file.name || 'shared-screenshot')},'latest');
    transaction.oncomplete = () => { database.close(); resolve(); };
    transaction.onerror = () => { database.close(); reject(transaction.error); };
    transaction.onabort = () => { database.close(); reject(transaction.error || new Error('Share storage failed.')); };
  });
}

const VENDOR_CACHE = 'seen-vendor-v1';
const VENDOR_HOSTS = new Set([
  'cdn.tailwindcss.com','cdnjs.cloudflare.com','fonts.googleapis.com','fonts.gstatic.com'
]);
const VENDOR_REFRESH_MS = 24 * 60 * 60 * 1000;
const vendorRefreshedAt = new Map();

async function vendorResponse(event) {
  const request = event.request;
  let cache;
  let cached;
  try {
    cache = await caches.open(VENDOR_CACHE);
    cached = await cache.match(request);
  } catch (error) {
    return fetch(request);
  }
  const download = async () => {
    const response = await fetch(request);
    if (response && (response.ok || response.type === 'opaque')) {
      vendorRefreshedAt.set(request.url,Date.now());
      event.waitUntil(cache.put(request,response.clone()).catch(() => undefined));
    }
    return response;
  };
  if (!cached) return download();
  if (Date.now() - (vendorRefreshedAt.get(request.url) || 0) > VENDOR_REFRESH_MS) {
    event.waitUntil(download().catch(() => undefined));
  }
  return cached;
}

// Photos never change once uploaded, but their signed links do. Saving them by
// path means each one is downloaded once and then opens instantly.
const PHOTO_CACHE = 'seen-photos-v1';
const PHOTO_PATH = /\/members\/[0-9a-f-]{36}\/.+\.(?:jpe?g|png|webp)$/i;
const MAX_SAVED_PHOTOS = 300;
let photosAllowCopy = true;

async function photoResponse(event) {
  const request = event.request;
  const url = new URL(request.url);
  const key = url.origin + url.pathname;
  const cache = await caches.open(PHOTO_CACHE).catch(() => null);
  const saved = cache && await cache.match(key).catch(() => null);
  if (saved) return saved;
  if (!cache || !photosAllowCopy) return fetch(request);
  try {
    const response = await fetch(request.url, { mode: 'cors', credentials: 'omit' });
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil((async () => {
        await cache.put(key, copy);
        const keys = await cache.keys();
        await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_SAVED_PHOTOS)).map(item => cache.delete(item)));
      })().catch(() => undefined));
    }
    return response;
  } catch (error) {
    // The photo storage does not allow copies here, so load photos the normal way.
    photosAllowCopy = false;
    return fetch(request);
  }
}

self.addEventListener('fetch',event => {
  const request = event.request;
  const url = new URL(request.url);
  const isSeenShare = request.method === 'POST'
    && url.pathname.endsWith('/seen-ai.html')
    && url.searchParams.has('share');

  // Preserve the existing iOS share-sheet screenshot handoff.
  if (isSeenShare) {
    event.respondWith((async () => {
      try {
        const formData = await request.formData();
        const files = formData.getAll('screenshots');
        const screenshot = files.find(file =>
          file && typeof file.size === 'number' &&
          file.size > 0 && file.size <= MAX_SHARED_BYTES &&
          ['image/png','image/jpeg','image/webp'].includes(file.type)
        );
        if (!screenshot) {
          return Response.redirect(new URL('seen-ai.html?shareError=1',self.registration.scope).href,303);
        }
        await saveSharedScreenshot(screenshot);
        return Response.redirect(new URL('seen-ai.html?shared=1',self.registration.scope).href,303);
      } catch (error) {
        return Response.redirect(new URL('seen-ai.html?shareError=1',self.registration.scope).href,303);
      }
    })());
    return;
  }

  // Keep the third-party page files (styling script, fonts, icons, jQuery) on the
  // device so pages do not wait for them, and refresh them in the background.
  if (request.method === 'GET' && VENDOR_HOSTS.has(url.hostname)) {
    event.respondWith(vendorResponse(event));
    return;
  }

  if (request.method === 'GET' && request.destination === 'image' && url.origin !== self.location.origin && PHOTO_PATH.test(url.pathname)) {
    event.respondWith(photoResponse(event));
    return;
  }
  if (request.method === 'GET' && url.origin === self.location.origin && /\.(?:webp|svg)$/.test(url.pathname)) {
    event.respondWith(caches.open(APP_SHELL_CACHE).then(cache => cache.match(url.origin + url.pathname))
      .then(saved => saved || fetch(request), () => fetch(request)));
    return;
  }

  // The app's own scripts carry the release in their address, so a saved copy is
  // always the right one and opening a page never waits for them.
  if (request.method === 'GET' && url.origin === self.location.origin && url.pathname.endsWith('.js') && url.searchParams.has('v')) {
    event.respondWith((async () => {
      const cache = await caches.open(APP_SHELL_CACHE).catch(() => null);
      const saved = cache && await cache.match(request);
      if (saved) return saved;
      const response = await fetch(request);
      if (cache && response.ok) event.waitUntil(cache.put(request, response.clone()).catch(() => undefined));
      return response;
    })());
    return;
  }

  // Pre-cached HTML makes in-app tab changes feel immediate in the installed
  // web app. The same URL is refreshed in the background so the next visit
  // receives the latest deployed markup and scripts.
  if (request.method !== 'GET' || url.origin !== self.location.origin || request.mode !== 'navigate') return;

  event.respondWith((async () => {
    const cache = await caches.open(APP_SHELL_CACHE);
    const cacheKey = new Request(url.origin + url.pathname);
    const cached = await cache.match(cacheKey);
    // `no-cache` asks the website for changes instead of trusting a 10-minute-old copy.
    const refresh = fetch(request, { cache: 'no-cache' }).then(async response => {
      if (response && response.ok && response.type !== 'opaque') {
        await cache.put(cacheKey, response.clone());
      }
      return response;
    });

    if (cached) {
      event.waitUntil(refresh.then(() => undefined).catch(() => undefined));
      return cached;
    }
    return refresh;
  })().catch(async () => {
    const cached = await caches.match(new Request(url.origin + url.pathname));
    return cached || Response.error();
  }));
});
