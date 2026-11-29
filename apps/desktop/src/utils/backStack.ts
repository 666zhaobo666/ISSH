/**
 * Lightweight LIFO stack for Android hardware/gesture back-button handlers.
 * Any modal or full-screen overlay pushes its close handler on mount/open
 * and pops it on unmount/close — no scattered window globals needed.
 */
type BackHandler = () => boolean;

const handlers: BackHandler[] = [];

export function pushBackHandler(handler: BackHandler): () => void {
  handlers.push(handler);
  return () => {
    const idx = handlers.lastIndexOf(handler);
    if (idx >= 0) handlers.splice(idx, 1);
  };
}

export function dispatchBackStack(): boolean {
  for (let i = handlers.length - 1; i >= 0; i--) {
    if (handlers[i]()) return true;
  }
  return false;
}
