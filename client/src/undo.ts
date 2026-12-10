/**
 * Undo history for local edits.
 *
 * Each entry is the **reverse patch** of one user action, built when the action
 * commits (a checkpoint taken before the action is compared with the board
 * after it):
 *
 * - `restore` — elements as they were before the action, re-upserted on undo;
 * - `created` — ids the action added, deleted on undo;
 * - `order` — the z-order the user saw before the action, so restored elements
 *   land back in place (the server appends ids it has not seen).
 *
 * Entries keep references to element snapshots (elements are treated as
 * immutable and replaced rather than mutated), so the history is cheap: one id
 * list plus the elements that actually changed per action. There is no cap —
 * the stack grows for the life of the page.
 *
 * The history is per client and per session. Remote collaborator edits are
 * never undone: undo replays this user's own inverse edits through the normal
 * authoritative edit path, so peers see it like any other edit. If a peer
 * changes the same element in the meantime, the undo wins (last writer).
 */

import type { Board, Element } from './model/board';
import type { Edit } from './protocol';

/** The element array before an action (elements are immutable). */
export type BoardSnapshot = Element[];

export interface UndoEntry {
  /** Elements to put back, as they were before the action. */
  restore: Element[];
  /** Ids the action introduced (deleted again by undo). */
  created: string[];
  /** Z-order before the action, by id. */
  order: string[];
}

/** A snapshot of the board's element array, cheap because elements are shared. */
export function snapshotBoard(board: Board): BoardSnapshot {
  return board.elements.slice();
}

export function boardUnchanged(snapshot: BoardSnapshot, board: Board): boolean {
  const elements = board.elements;
  if (elements.length !== snapshot.length) return false;
  for (let index = 0; index < elements.length; index += 1) {
    if (elements[index] !== snapshot[index]) return false;
  }
  return true;
}

/** Build the reverse patch for an action, or `null` when nothing changed. */
export function buildUndoEntry(
  before: BoardSnapshot,
  board: Board,
): UndoEntry | null {
  const beforeIds = new Set(before.map((element) => element.id));
  const afterIds = new Map(board.elements.map((element) => [element.id, element]));

  const restore: Element[] = [];
  for (const element of before) {
    if (afterIds.get(element.id) !== element) restore.push(element);
  }
  const created = board.elements
    .filter((element) => !beforeIds.has(element.id))
    .map((element) => element.id);
  const order = before.map((element) => element.id);

  const orderChanged =
    order.length !== board.elements.length ||
    board.elements.some((element, index) => element.id !== order[index]);
  if (restore.length === 0 && created.length === 0 && !orderChanged) return null;
  return { restore, created, order };
}

export interface UndoPlan {
  /** Edits to send through the authoritative path (no-ops omitted). */
  edits: Edit[];
  /** Z-order to apply locally, or `null` when the order is already right. */
  order: string[] | null;
}

/** Translate an entry into edits against the board as it is right now. */
export function planUndo(current: Board, entry: UndoEntry): UndoPlan {
  const byId = new Map(current.elements.map((element) => [element.id, element]));
  const edits: Edit[] = [];

  for (const id of entry.created) {
    if (byId.has(id)) edits.push({ op: 'delete_element', id });
  }

  const restoreIds = new Set(entry.restore.map((element) => element.id));
  for (const element of entry.restore) {
    const now = byId.get(element.id);
    if (!now || !deepEqual(now, element)) {
      edits.push({ op: 'upsert_element', element });
    }
  }

  // Restrict the stored order to ids that exist now or come back with this
  // undo; anything else was deleted by somebody else in the meantime.
  const wanted = entry.order.filter((id) => byId.has(id) || restoreIds.has(id));
  const wantedIds = new Set(wanted);
  const listedNow = current.elements
    .filter((element) => wantedIds.has(element.id))
    .map((element) => element.id);
  const sameOrder =
    listedNow.length === wanted.length &&
    listedNow.every((id, index) => id === wanted[index]);
  if (sameOrder) return { edits, order: null };

  edits.push({ op: 'set_order', ids: wanted });
  return { edits, order: wanted };
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    left === null ||
    right === null
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) =>
      Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key]),
  );
}
