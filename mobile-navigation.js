(function () {
  'use strict';

  // Swipe between the five primary SEEN tabs without taking over profile cards.
  var TABS = ['discover.html', 'Explore.html', 'seen-ai.html', 'profile.html', 'store.html'];
  var LAST_TAB_KEY = 'seen_last_main_tab';
  var ENTER_KEY = 'seen_nav_enter_transition';
  var currentFile = decodeURIComponent(window.location.pathname.split('/').pop() || '').toLowerCase();
  var currentIndex = TABS.findIndex(function (file) { return file.toLowerCase() === currentFile; });

  function safeStorageGet(storage, key) {
    try { return storage.getItem(key); } catch (error) { return null; }
  }

  function safeStorageSet(storage, key, value) {
    try { storage.setItem(key, value); } catch (error) { /* Storage may be unavailable in private contexts. */ }
  }

  if (currentIndex >= 0) {
    safeStorageSet(window.localStorage, LAST_TAB_KEY, TABS[currentIndex]);
  } else {
    var lastTab = safeStorageGet(window.localStorage, LAST_TAB_KEY);
    var lastIndex = TABS.findIndex(function (file) { return file.toLowerCase() === String(lastTab || '').toLowerCase(); });
    currentIndex = lastIndex >= 0 ? lastIndex : 0;
  }

  function isTouchLayout() {
    if (window.matchMedia) {
      return window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 700px)').matches;
    }
    return window.innerWidth < 700;
  }

  function prefetchNeighborTabs() {
    if (currentIndex < 0 || !isTouchLayout() || !document.head) return;
    [currentIndex - 1, currentIndex + 1].forEach(function (index) {
      if (index < 0 || index >= TABS.length) return;
      var link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = TABS[index];
      document.head.appendChild(link);
    });
  }

  function lightHaptic() {
    // Native wrappers can provide a true light impact; mobile browsers use Vibration API when available.
    try {
      var haptics = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
      if (haptics && typeof haptics.impact === 'function') {
        var impact = haptics.impact({ style: 'LIGHT' });
        if (impact && typeof impact.catch === 'function') impact.catch(function () {});
        return;
      }
    } catch (error) { /* Fall through to browser vibration. */ }

    try {
      if (navigator.vibrate) navigator.vibrate(8);
    } catch (error) { /* Haptics are optional and unsupported on some phones/browsers. */ }
  }

  function motionAllowed() {
    return !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function animateIncomingPage() {
    var stored = safeStorageGet(window.sessionStorage, ENTER_KEY);
    if (!stored) return;
    try { window.sessionStorage.removeItem(ENTER_KEY); } catch (error) {}
    if (!motionAllowed() || !document.body || typeof document.body.animate !== 'function') return;

    var transition;
    try { transition = JSON.parse(stored); } catch (error) { return; }
    var offset = transition.from === 'right' ? 18 : -18;
    document.body.animate(
      [
        { transform: 'translate3d(' + offset + 'px,0,0)', opacity: 0.94 },
        { transform: 'translate3d(0,0,0)', opacity: 1 }
      ],
      { duration: 180, easing: 'cubic-bezier(.2,.75,.25,1)' }
    );
  }

  function goToTab(index) {
    if (index < 0 || index >= TABS.length || index === currentIndex) return false;

    var movingForward = index > currentIndex;
    lightHaptic();

    if (motionAllowed() && document.body && typeof document.body.animate === 'function') {
      document.body.animate(
        [
          { transform: 'translate3d(0,0,0)', opacity: 1 },
          { transform: 'translate3d(' + (movingForward ? -18 : 18) + 'px,0,0)', opacity: 0.94 }
        ],
        { duration: 125, easing: 'cubic-bezier(.4,0,.8,.3)', fill: 'forwards' }
      );
    }

    safeStorageSet(window.sessionStorage, ENTER_KEY, JSON.stringify({ from: movingForward ? 'right' : 'left' }));
    safeStorageSet(window.localStorage, LAST_TAB_KEY, TABS[index]);
    window.setTimeout(function () {
      window.location.href = TABS[index];
    }, motionAllowed() ? 125 : 0);
    return true;
  }

  function getTabIndexFromLink(item) {
    var destination = item.getAttribute('href');
    if (!destination) {
      var inlineHandler = item.getAttribute('onclick') || '';
      var match = inlineHandler.match(/(?:window\.)?location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i);
      if (match) destination = match[1];
    }
    if (!destination || destination.charAt(0) === '#') return -1;

    try {
      var file = decodeURIComponent(new URL(destination, window.location.href).pathname.split('/').pop() || '').toLowerCase();
      return TABS.findIndex(function (tab) { return tab.toLowerCase() === file; });
    } catch (error) {
      return -1;
    }
  }

  // Route tab-icon taps through the same subtle transition and haptic feedback.
  document.addEventListener('click', function (event) {
    if (!isTouchLayout()) return;
    var item = event.target && event.target.closest ? event.target.closest('.nav-bar a, .nav-bar button') : null;
    if (!item) return;
    var targetIndex = getTabIndexFromLink(item);
    if (targetIndex < 0 || targetIndex === currentIndex) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    goToTab(targetIndex);
  }, true);

  function shouldIgnoreSwipe(target) {
    if (!target || !target.closest) return true;
    if (target.closest(
      '.nav-bar, #main-card, .swipe-actions, .swipe-action, .profile-gallery, ' +
      '.profile-gallery-progress, .profile-feed-action, input, textarea, select, button, a, ' +
      'video, audio, canvas, [contenteditable="true"], [role="dialog"], [role="slider"], ' +
      '.modal, .lightbox, .profile-modal, .profile-sheet, [data-page-swipe-ignore]'
    )) return true;

    // Let nested horizontal carousels and scrollers keep their own gesture.
    var node = target;
    while (node && node !== document.body && node.nodeType === 1) {
      var style = window.getComputedStyle(node);
      var overflowX = style.overflowX;
      if ((overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') &&
          node.scrollWidth > node.clientWidth + 8) return true;
      node = node.parentElement;
    }
    return false;
  }

  if (!isTouchLayout() || currentIndex < 0 && currentFile !== 'messages.html' && currentFile !== 'notification.html') {
    // Desktop uses the existing navigation controls; swipe navigation is for phone-sized layouts.
  } else {
    var gesture = null;

    document.addEventListener('pointerdown', function (event) {
      if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
      if (!event.isPrimary || shouldIgnoreSwipe(event.target)) {
        gesture = null;
        return;
      }
      gesture = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        time: Date.now()
      };
    }, true);

    document.addEventListener('pointerup', function (event) {
      if (!gesture || event.pointerId !== gesture.id) return;
      var start = gesture;
      gesture = null;
      var dx = event.clientX - start.x;
      var dy = event.clientY - start.y;
      var elapsed = Date.now() - start.time;

      // A deliberate horizontal movement only: vertical scrolling remains native.
      if (elapsed > 750 || Math.abs(dx) < 78 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
      var nextIndex = currentIndex + (dx < 0 ? 1 : -1);
      goToTab(nextIndex);
    }, true);

    document.addEventListener('pointercancel', function () { gesture = null; }, true);
    window.addEventListener('blur', function () { gesture = null; });
  }

  prefetchNeighborTabs();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', animateIncomingPage, { once: true });
  } else {
    animateIncomingPage();
  }
})();