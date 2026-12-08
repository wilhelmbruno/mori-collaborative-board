/**
 * Dev/test identity propagation.
 *
 * In dev auth mode the server accepts a test identity via the `as` query
 * parameter (or `X-Mori-Test-User` header). The client forwards a page-level
 * `?as=` parameter to its API calls and WebSocket URL so a single tab has a
 * stable identity — useful for manual multi-user testing and Playwright.
 *
 * In production (OIDC mode) the server ignores this parameter.
 */
export function testUser(): string | null {
  return new URLSearchParams(window.location.search).get('as');
}

/** Append the current test identity (if any) to a URL. */
export function withIdentity(url: string): string {
  const user = testUser();
  if (!user) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}as=${encodeURIComponent(user)}`;
}
