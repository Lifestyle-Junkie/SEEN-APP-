import { Capacitor } from '@capacitor/core';
import { Haptics, ImpactStyle } from '@capacitor/haptics';

function fireLightNavigationHaptic() {
  // Safari/PWA cannot invoke the iPhone Taptic Engine; native builds can.
  if (!Capacitor.isNativePlatform()) return;

  // The official Capacitor Haptics plugin maps LIGHT to Apple's light impact.
  void Haptics.impact({ style: ImpactStyle.Light }).catch((error) => {
    // A haptic failure must never block normal navigation.
    console.debug('SEEN navigation haptic unavailable:', error);
  });
}

document.addEventListener('click', (event) => {
  if (!event.isTrusted || !event.target || typeof event.target.closest !== 'function') return;

  const navItem = event.target.closest('.nav-bar a, .nav-bar button');
  if (!navItem || navItem.disabled || navItem.getAttribute('aria-disabled') === 'true') return;

  fireLightNavigationHaptic();
}, true);
