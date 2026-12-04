/**
 * Returns true on touch-primary devices (phones / tablets) where programmatic
 * autoFocus or .focus() would unexpectedly pop up the soft keyboard.
 * Note: Windows laptops with touchscreens report `navigator.maxTouchPoints > 0`
 * while their primary pointer is fine (mouse/trackpad), so we require `(pointer: coarse)`
 * or a mobile/tablet UA rather than checking `maxTouchPoints` alone.
 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
    return true;
  }
  const hasCoarsePrimary = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const hasFinePrimary = window.matchMedia?.('(pointer: fine)').matches ?? false;
  return hasCoarsePrimary && !hasFinePrimary;
}
