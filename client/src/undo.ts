/**
 * Undo/redo history for local edits.
 *
 * Each entry holds a **pair of patches** describing one user action: `undo`
 * restores the state before it, `redo` restores the state after it. Both are
 * built when the action commits, by comparing a checkpoint taken before it with
 * the board after it:
 *
 * - `restore` — elements as they were in that state, re-upserted to get there;
 * - `remove` — ids that did not exist in that state, deleted to get there;
 * - `order` — the z-order of that state, so restored elements land back in place
 *   (the server appends ids it has not seen).
 *
 * Entries keep references to element snapshots (elements are treated as
 * immutable and replaced rather than mutated), so the history is cheap: two id
 * lists plus the elements that actually changed per action. There is no cap —
 * the history grows for the life of the page.
 *
 * The history is per client and per session. Remote collaborator edits are
 * never undone: undo/redo replay this user's own edits through the normal
 * authoritative edit path, so peers see them like any other edit. If a peer
 * changes the same element in the meantime, the replay wins (last writer).
 */

import type { Board, Element } from './model/board';
import type { Edit } from './protocol';

/** The element array before an action (elements are immutable). */
export type BoardSnapshot = Element[];

/** A state to move the board to: what to put back, what to remove, and the order. */
export interface Patch {
  /** Elements to upsert, as they were in the target state. */
  restore: Element[];
  /** Ids to delete (they did not exist in the target state). */
  remove: string[];
  /** Z-order in the target state, by id. */
  order: string[];
}

export interface UndoEntry {
  /** Move the board back to the state before the action. */
  undo: Patch;
  /** Move the board forward to the state after the action. */
  redo: Patch;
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

/** Build the undo/redo pair for an action, or `null` when it changed nothing. */
export function buildUndoEntry(before: BoardSnapshot, board: Board): UndoEntry | null {
  const after = board.elements;
  const beforeById = new Map(before.map((element) => [element.id, element]));
  const afterById = new Map(after.map((element) => [element.id, element]));

  const undo: Patch = {
    restore: before.filter((element) => afterById.get(element.id) !== element),
    remove: after.filter((element) => !beforeById.has(element.id)).map((element) => element.id),
    order: before.map((element) => element.id),
  };
  const redo: Patch = {
    restore: after.filter((element) => beforeById.get(element.id) !== element),
    remove: before.filter((element) => !afterById.has(element.id)).map((element) => element.id),
    order: after.map((element) => element.id),
  };

  const orderChanged =
    undo.order.length !== redo.order.length ||
    undo.order.some((id, index) => id !== redo.order[index]);
  const contentChanged =
    undo.restore.length > 0 || undo.remove.length > 0 || redo.restore.length > 0 || redo.remove.length > 0;
  if (!contentChanged && !orderChanged) return null;
  return { undo, redo };
}

export interface StepPlan {
  /** Edits to send through the authoritative path (no-ops omitted). */
  edits: Edit[];
  /** Z-order to apply locally, or `null` when the order is already right. */
  order: string[] | null;
}

/** Translate a patch into edits against the board as it is right now. */
export function planPatch(current: Board, patch: Patch): StepPlan {
  const byId = new Map(current.elements.map((element) => [element.id, element]));
  const edits: Edit[] = [];

  for (const id of patch.remove) {
    if (byId.has(id)) edits.push({ op: 'delete_element', id });
  }

  const restoreIds = new Set(patch.restore.map((element) => element.id));
  for (const element of patch.restore) {
    const now = byId.get(element.id);
    if (!now || !deepEqual(now, element)) {
      edits.push({ op: 'upsert_element', element });
    }
  }

  // Restrict the stored order to ids that exist now or come back with this
  // step; anything else was deleted by somebody else in the meantime.
  const wanted = patch.order.filter((id) => byId.has(id) || restoreIds.has(id));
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

export function deepEqual(left: unknown, right: unknown): boolean {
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
