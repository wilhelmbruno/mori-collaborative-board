/**
 * Browser-side wire protocol codec. Mirrors `server/src/protocol.rs`.
 *
 * Each WebSocket binary message is one frame: an 8-byte big-endian header
 * (version u16, msg_type u8, length u32, flags u8) followed by a JSON payload.
 */

export const PROTOCOL_VERSION = 1;

export const Msg = {
  HELLO: 1,
  WELCOME: 2,
  EDIT: 4,
  APPLY: 5,
  PING: 6,
  PONG: 7,
  ERROR: 8,
  PRESENCE: 9,
  CURSOR: 10,
} as const;

const HEADER_LEN = 8;

export interface Frame {
  version: number;
  msgType: number;
  flags: number;
  payload: Uint8Array;
}

/** Encode a frame with a JSON payload. */
export function encodeFrame(msgType: number, payload: unknown): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(payload ?? {}));
  const buffer = new ArrayBuffer(HEADER_LEN + json.length);
  const view = new DataView(buffer);
  view.setUint16(0, PROTOCOL_VERSION);
  view.setUint8(2, msgType);
  view.setUint32(3, json.length);
  view.setUint8(7, 0);
  new Uint8Array(buffer, HEADER_LEN).set(json);
  return buffer;
}

/** Decode a frame from wire bytes. */
export function decodeFrame(data: ArrayBuffer): Frame {
  const view = new DataView(data);
  const version = view.getUint16(0);
  const msgType = view.getUint8(2);
  const length = view.getUint32(3);
  const flags = view.getUint8(7);
  const payload = new Uint8Array(data, HEADER_LEN, length);
  return { version, msgType, flags, payload };
}

/** Parse a frame's JSON payload. */
export function parsePayload<T>(frame: Frame): T {
  return JSON.parse(new TextDecoder().decode(frame.payload)) as T;
}

/** An edit applied to a board (client → server, and echoed server → client). */
export type Edit =
  | { op: 'upsert_element'; element: import('./model/board').Element }
  | { op: 'delete_element'; id: string }
  /** Several edits applied atomically: one revision and one APPLY. */
  | { op: 'batch'; edits: Edit[] }
  | { op: 'reorder'; ids: string[]; position: 'front' | 'back' }
  /**
   * Order the listed elements as given. Elements keep the slots they already
   * occupy, so ids absent from the list (e.g. added by a peer) stay put.
   */
  | { op: 'set_order'; ids: string[] }
  | { op: 'set_group'; ids: string[]; groupId: string | null };

/** Server → client: an authoritative edit with its sequence number. */
export interface Apply {
  seq: number;
  edit: Edit;
  /** Who produced the edit: a browser session or an agent (API token). */
  origin?: 'user' | 'agent';
}

/** One live connection on a board (a user may have several tabs). */
export interface Participant {
  connectionId: string;
  userId: string;
  displayName: string;
  /** `agent` for connections authenticated with an API token. */
  kind?: 'user' | 'agent';
}

/** Server → client: the full roster of connections currently on the board. */
export interface Presence {
  participants: Participant[];
}

/** Client → server: an ephemeral pointer position in board coordinates. */
export interface CursorUpdate {
  x: number;
  y: number;
  selection?: string[];
}

/** Server → client: a peer's cursor, enriched with identity. */
export interface CursorPresence {
  connectionId: string;
  userId: string;
  displayName: string;
  x: number;
  y: number;
  selection: string[];
}
