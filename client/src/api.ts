/** REST bootstrap endpoints. See `server/src/app.rs`. */

import type { Board } from './model/board';
import { withIdentity } from './devIdentity';

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export interface Me {
  id: string;
  displayName: string;
  authMode: 'dev' | 'oidc';
}

export interface InviteLink {
  url: string;
  token: string;
  expiresAt: string;
}

export interface AcceptedInvite {
  boardId: string;
  role: string;
}

export interface ApiTokenSummary {
  id: string;
  name: string;
  prefix: string;
  boardId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface CreatedApiToken extends ApiTokenSummary {
  token: string;
}

/** Thrown when the request was rejected as unauthenticated (HTTP 401). */
export class UnauthorizedError extends Error {
  constructor() {
    super('unauthenticated');
    this.name = 'UnauthorizedError';
  }
}

/**
 * In OIDC mode an expired/absent session should send the user through the
 * provider login rather than surfacing an error. In dev mode the server never
 * returns 401, so this is a no-op there.
 */
function redirectToLogin(): void {
  if (window.location.pathname.startsWith('/auth/')) return;
  const returnTo = `${window.location.pathname}${window.location.search}`;
  window.location.assign(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
}

async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(withIdentity(path), init);
  if (res.status === 401) {
    redirectToLogin();
    throw new UnauthorizedError();
  }
  return res;
}

export async function getMe(): Promise<Me> {
  const res = await apiFetch('/api/me');
  if (!res.ok) throw new Error(`getMe failed: ${res.status}`);
  return (await res.json()) as Me;
}

export async function listBoards(): Promise<BoardSummary[]> {
  const res = await apiFetch('/api/boards');
  if (!res.ok) throw new Error(`listBoards failed: ${res.status}`);
  return (await res.json()) as BoardSummary[];
}

export async function createBoard(title = 'Untitled'): Promise<Board> {
  const res = await apiFetch('/api/boards', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error(`createBoard failed: ${res.status}`);
  return (await res.json()) as Board;
}

/** Rename a board the current user owns. */
export async function renameBoard(id: string, title: string): Promise<Board> {
  const res = await apiFetch(`/api/boards/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error(await errorMessage(res, 'Could not rename the drawing'));
  return (await res.json()) as Board;
}

export async function getBoard(id: string): Promise<Board> {
  const res = await apiFetch(`/api/boards/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`getBoard failed: ${res.status}`);
  return (await res.json()) as Board;
}

/** Delete a board the current user owns. */
export async function deleteBoard(id: string): Promise<void> {
  const res = await apiFetch(`/api/boards/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 204) {
    throw new Error(await errorMessage(res, 'Could not delete the drawing'));
  }
}

/** Create a fresh invite link for a board the current user owns. */
export async function createInvite(boardId: string): Promise<InviteLink> {
  const res = await apiFetch(`/api/boards/${encodeURIComponent(boardId)}/invites`, {
    method: 'POST',
  });
  if (!res.ok) throw new Error(await errorMessage(res, 'Could not create an invite link'));
  return (await res.json()) as InviteLink;
}

/** Revoke all previously minted invite links for a board. */
export async function revokeInvites(boardId: string): Promise<void> {
  const res = await apiFetch(`/api/boards/${encodeURIComponent(boardId)}/invites`, {
    method: 'DELETE',
  });
  if (!res.ok && res.status !== 204) {
    throw new Error(await errorMessage(res, 'Could not reset the invite link'));
  }
}

/** Accept an invitation as the current user. */
export async function acceptInvite(token: string): Promise<AcceptedInvite> {
  const res = await apiFetch('/api/invites/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error(await errorMessage(res, 'This invite link is not valid'));
  return (await res.json()) as AcceptedInvite;
}

async function errorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.text().catch(() => '')).trim();
  return body || `${fallback} (${res.status})`;
}

export async function listTokens(): Promise<ApiTokenSummary[]> {
  const res = await apiFetch('/api/tokens');
  if (!res.ok) throw new Error(await errorMessage(res, 'Could not load API tokens'));
  return (await res.json()) as ApiTokenSummary[];
}

export async function createToken(input: {
  name?: string;
  boardId?: string;
  expiresInDays?: number;
}): Promise<CreatedApiToken> {
  const res = await apiFetch('/api/tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(await errorMessage(res, 'Could not create an API token'));
  return (await res.json()) as CreatedApiToken;
}

export async function revokeToken(id: string): Promise<void> {
  const res = await apiFetch(`/api/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 204) {
    throw new Error(await errorMessage(res, 'Could not revoke the token'));
  }
}

/** Return the first existing board, creating one if the user has none. */
export async function firstOrCreateBoard(): Promise<Board> {
  const boards = await listBoards();
  const existing = boards[0];
  if (existing) {
    const res = await apiFetch(`/api/boards/${existing.id}`);
    if (!res.ok) throw new Error(`getBoard failed: ${res.status}`);
    return (await res.json()) as Board;
  }
  return createBoard();
}
