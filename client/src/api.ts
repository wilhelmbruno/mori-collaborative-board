/** REST bootstrap endpoints. See `server/src/app.rs`. */

import type { Board } from './model/board';
import { withIdentity } from './devIdentity';

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export async function listBoards(): Promise<BoardSummary[]> {
  const res = await fetch(withIdentity('/api/boards'));
  if (!res.ok) throw new Error(`listBoards failed: ${res.status}`);
  return (await res.json()) as BoardSummary[];
}

export async function createBoard(title = 'Untitled'): Promise<Board> {
  const res = await fetch(withIdentity('/api/boards'), {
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
    const res = await fetch(withIdentity(`/api/boards/${existing.id}`));
    if (!res.ok) throw new Error(`getBoard failed: ${res.status}`);
    return (await res.json()) as Board;
  }
  return createBoard();
}
