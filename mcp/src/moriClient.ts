/**
 * Native Mori client for the MCP adapter.
 *
 * REST for board reads/lists/creation; WebSocket for edits so they flow through
 * the same authoritative `EDIT`/`APPLY` path as human collaborators.
 */

import WebSocket, { type RawData } from 'ws';

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export type ElementRecord = Record<string, any>;

export interface Board {
  id: string;
  title: string;
  elements: ElementRecord[];
  groups?: unknown[];
  [key: string]: unknown;
}

export type Edit =
  | { op: 'upsert_element'; element: ElementRecord }
  | { op: 'delete_element'; id: string }
  | { op: 'batch'; edits: Edit[] }
  | { op: 'reorder'; ids: string[]; position: 'front' | 'back' }
  | { op: 'set_group'; ids: string[]; groupId: string | null };

const PROTOCOL_VERSION = 1;
const HEADER_LEN = 8;
const REQUEST_TIMEOUT_MS = 15_000;
const DEBUG = process.env.MORI_MCP_DEBUG === '1';

function debug(...args: unknown[]): void {
  if (DEBUG) console.error('mori-mcp:', ...args);
}

const Msg = {
  HELLO: 1,
  WELCOME: 2,
  EDIT: 4,
  APPLY: 5,
  PING: 6,
  PONG: 7,
  ERROR: 8,
} as const;

interface Frame {
  version: number;
  msgType: number;
  flags: number;
  payload: unknown;
}

interface Waiter {
  predicate: (frame: Frame) => boolean;
  resolve: (frame: Frame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function encodeFrame(msgType: number, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload ?? {}));
  const buffer = Buffer.alloc(HEADER_LEN + json.length);
  buffer.writeUInt16BE(PROTOCOL_VERSION, 0);
  buffer.writeUInt8(msgType, 2);
  buffer.writeUInt32BE(json.length, 3);
  buffer.writeUInt8(0, 7);
  json.copy(buffer, HEADER_LEN);
  return buffer;
}

function decodeFrame(data: RawData): Frame {
  const buffer = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  if (buffer.length < HEADER_LEN) throw new Error('short frame');
  const version = buffer.readUInt16BE(0);
  const msgType = buffer.readUInt8(2);
  const length = buffer.readUInt32BE(3);
  const flags = buffer.readUInt8(7);
  const payload = JSON.parse(buffer.subarray(HEADER_LEN, HEADER_LEN + length).toString('utf8'));
  return { version, msgType, flags, payload };
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Match the server's echoed APPLY to the edit we sent (key order-agnostic). */
function matchesEdit(actual: Edit, expected: Edit): boolean {
  if (actual.op !== expected.op) return false;
  switch (expected.op) {
    case 'upsert_element':
      return actual.op === 'upsert_element' && actual.element.id === expected.element.id;
    case 'delete_element':
      return actual.op === 'delete_element' && actual.id === expected.id;
    case 'batch':
      return (
        actual.op === 'batch' &&
        actual.edits.length === expected.edits.length &&
        expected.edits.every((inner, index) => matchesEdit(actual.edits[index]!, inner))
      );
    case 'reorder':
      return (
        actual.op === 'reorder' &&
        actual.position === expected.position &&
        sameIds(actual.ids, expected.ids)
      );
    case 'set_group':
      return (
        actual.op === 'set_group' &&
        actual.groupId === expected.groupId &&
        sameIds(actual.ids, expected.ids)
      );
  }
}

/** One persistent WebSocket per board, serializing edits and awaiting APPLY. */
class BoardSession {
  private ws: WebSocket | null = null;
  private ready: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private waiters: Waiter[] = [];

  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  edit(edit: Edit): Promise<void> {
    const run = this.queue.then(() => this.sendEdit(edit));
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
    this.ready = null;
    this.rejectWaiters(new Error('session closed'));
  }

  private sendEdit(edit: Edit): Promise<void> {
    debug('sending edit', edit.op);
    return this.connect().then(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = this.ws;
          if (!ws) {
            reject(new Error('Mori WebSocket is not connected'));
            return;
          }
          const applied = this.waitFor((frame) => {
            if (frame.msgType !== Msg.APPLY) return false;
            const apply = frame.payload as { edit?: Edit };
            return apply.edit ? matchesEdit(apply.edit, edit) : false;
          });
          applied.then(
            () => {
              debug('applied', edit.op);
              resolve();
            },
            reject,
          );
          ws.send(encodeFrame(Msg.EDIT, edit));
        }),
    );
  }

  private connect(): Promise<void> {
    if (this.ready) return this.ready;

    this.ready = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url, {
        headers: { authorization: `Bearer ${this.token}` },
      });
      this.ws = ws;

      const timer = setTimeout(() => {
        this.ready = null;
        reject(new Error('timed out connecting to Mori'));
        ws.terminate();
      }, REQUEST_TIMEOUT_MS);

      ws.once('open', () => {
        debug('websocket open');
        ws.send(encodeFrame(Msg.HELLO, { clientVersion: PROTOCOL_VERSION }));
      });

      ws.on('message', (data) => {
        let frame: Frame;
        try {
          frame = decodeFrame(data);
        } catch {
          return;
        }
        debug('frame', frame.msgType);
        if (frame.msgType === Msg.WELCOME) {
          clearTimeout(timer);
          resolve();
        }
        if (frame.msgType === Msg.PING) {
          try {
            ws.send(encodeFrame(Msg.PONG, {}));
          } catch {
            /* closing */
          }
        }
        this.dispatch(frame);
      });

      ws.once('error', (error) => {
        debug('websocket error', error.message);
        clearTimeout(timer);
        this.ready = null;
        reject(error);
      });

      ws.once('close', (code, reason) => {
        debug('websocket close', code, reason.toString());
        clearTimeout(timer);
        this.ws = null;
        this.ready = null;
        this.rejectWaiters(new Error('Mori WebSocket closed'));
      });
    });

    return this.ready;
  }

  private waitFor(predicate: (frame: Frame) => boolean): Promise<Frame> {
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.timer !== timer);
        reject(
          new Error(
            'timed out waiting for the server to apply the edit (is the element valid?)',
          ),
        );
      }, REQUEST_TIMEOUT_MS);
      this.waiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
    });
  }

  private dispatch(frame: Frame): void {
    // A server error aborts the edit in flight (rate limit, invalid batch, …)
    // instead of leaving the caller to time out.
    if (frame.msgType === Msg.ERROR) {
      const message = (frame.payload as { message?: string }).message ?? 'Mori server error';
      this.rejectWaiters(new Error(message));
      return;
    }
    const index = this.waiters.findIndex((waiter) => waiter.predicate(frame));
    if (index < 0) return;
    const [waiter] = this.waiters.splice(index, 1);
    waiter?.resolve(frame);
  }

  private rejectWaiters(error: Error): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }
}

export interface MoriClientOptions {
  baseUrl: string;
  token: string;
  defaultBoardId?: string;
}

export class MoriClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly defaultBoardId?: string;
  private currentBoardId?: string;
  private readonly sessions = new Map<string, BoardSession>();

  constructor(options: MoriClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.defaultBoardId = options.defaultBoardId;
    this.currentBoardId = options.defaultBoardId;
  }

  setCurrentBoard(boardId: string): void {
    this.currentBoardId = boardId;
  }

  resolveBoardId(explicit?: string): string {
    const boardId = explicit ?? this.currentBoardId ?? this.defaultBoardId;
    if (!boardId) {
      throw new Error(
        'No board selected. Pass boardId, set MORI_BOARD_ID, or call list_boards/use_board first.',
      );
    }
    return boardId;
  }

  async listBoards(): Promise<BoardSummary[]> {
    const boards = await this.request<BoardSummary[]>('GET', '/api/boards');
    if (!this.currentBoardId && boards.length === 1 && boards[0]) {
      this.currentBoardId = boards[0].id;
    }
    return boards;
  }

  async getBoard(boardId?: string): Promise<Board> {
    const id = this.resolveBoardId(boardId);
    return this.request<Board>('GET', `/api/boards/${encodeURIComponent(id)}`);
  }

  async createBoard(title: string): Promise<Board> {
    const board = await this.request<Board>('POST', '/api/boards', { title });
    this.currentBoardId = board.id;
    return board;
  }

  async edit(boardId: string, edit: Edit): Promise<void> {
    return this.session(boardId).edit(edit);
  }

  /** Apply several edits atomically (one frame, one revision, one undo step). */
  async batch(boardId: string, edits: Edit[]): Promise<void> {
    if (edits.length === 0) return;
    return this.session(boardId).edit({ op: 'batch', edits });
  }

  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }

  private session(boardId: string): BoardSession {
    let session = this.sessions.get(boardId);
    if (!session) {
      const url = new URL('/ws', this.baseUrl);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('board', boardId);
      session = new BoardSession(url.toString(), this.token);
      this.sessions.set(boardId, session);
    }
    return session;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';

    const response = await fetch(new URL(path, this.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim();
      throw new Error(`${method} ${path} failed: ${response.status}${detail ? ` — ${detail}` : ''}`);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}
