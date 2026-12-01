/**
 * Returns true on touch-first devices (phones / tablets) where programmatic
 * autoFocus or .focus() would unexpectedly pop up the soft keyboard.
 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    navigator.maxTouchPoints > 0 ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  );
}
