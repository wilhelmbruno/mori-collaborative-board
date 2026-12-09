/** Deterministic, comfortably saturated color derived from a user id. */
export function userColor(id: string): string {
  let hash = 2166136261; // FNV-1a
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `hsl(${(hash >>> 0) % 360} 65% 45%)`;
}
