(function () {
  'use strict';

  function lightNavHaptic() {
    // Native builds can use Capacitor's light impact when the Haptics plugin is installed.
    try {
      var capacitorHaptics = window.Capacitor &&
        window.Capacitor.Plugins &&
        window.Capacitor.Plugins.Haptics;

      if (capacitorHaptics && typeof capacitorHaptics.impact === 'function') {
        var result = capacitorHaptics.impact({ style: 'LIGHT' });
        if (result && typeof result.catch === 'function') result.catch(function () {});
        return;
      }
    } catch (error) {
      // Fall through to browser vibration on supported devices.
    }

    // A brief, single tap. Browsers without Vibration API support simply skip it.
    try {
      if (typeof navigator.vibrate === 'function') navigator.vibrate(8);
    } catch (error) {
      // Haptics are optional and must never interfere with navigation.
    }
  }

  document.addEventListener('click', function (event) {
    if (!event.isTrusted || !event.target || !event.target.closest) return;
    var navItem = event.target.closest('.nav-bar a, .nav-bar button');
    if (!navItem || navItem.disabled || navItem.getAttribute('aria-disabled') === 'true') return;
    lightNavHaptic();
  }, true);
})();