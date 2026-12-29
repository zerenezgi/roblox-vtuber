/**
 * Returns true on narrow viewports or touch-primary devices (phones/tablets)
 * so we can apply lightweight performance limits and camera constraints
 * without affecting desktop (> 768px) quality.
 */
export function isMobileDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return (
    window.matchMedia('(max-width: 768px)').matches ||
    window.matchMedia('(pointer: coarse)').matches
  );
}
