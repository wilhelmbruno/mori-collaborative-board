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
  window.location.assign('/auth/login');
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
