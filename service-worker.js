'use strict';

const DATABASE_NAME = 'seen-share-bridge';
const STORE_NAME = 'incoming';
const MAX_SHARED_BYTES = 12 * 1024 * 1024;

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

self.addEventListener('fetch',event => {
  const url = new URL(event.request.url);
  const isSeenShare = event.request.method === 'POST'
    && url.pathname.endsWith('/seen-ai.html')
    && url.searchParams.has('share');
  if (!isSeenShare) return;

  event.respondWith((async () => {
    try {
      const formData = await event.request.formData();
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
});
