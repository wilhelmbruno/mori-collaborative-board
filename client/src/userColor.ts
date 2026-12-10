export type UserColorTheme = 'light' | 'dark';

/**
 * Deterministic, comfortably saturated color derived from a user id.
 *
 * The same hue needs to be lighter on a dark canvas (and dark app chrome), so
 * callers pass the appearance they are painting on. Defaults to light for
 * backwards compatibility with stored expectations.
 */
export function userColor(id: string, theme: UserColorTheme = 'light'): string {
  let hash = 2166136261; // FNV-1a
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const hue = (hash >>> 0) % 360;
  return theme === 'dark' ? `hsl(${hue} 70% 62%)` : `hsl(${hue} 65% 45%)`;
}

/** Text color that stays legible on top of `userColor` in a given appearance. */
export function userColorText(theme: UserColorTheme = 'light'): string {
  return theme === 'dark' ? '#18181b' : '#ffffff';
}
