import './index.css';
import '@fontsource/comic-relief/latin-400.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import type { Board, Element, Line, Point } from './model/board';
import {
  UnauthorizedError,
  acceptInvite,
  createBoard,
  firstOrCreateBoard,
  getBoard,
  getMe,
  renameBoard,
} from './api';
import { testUser, withIdentity } from './devIdentity';
import { BoardCanvas, type CreateIntent } from './canvas';
import { exportBoard } from './export';
import { DRAWING_FONT, resolveDrawingFont } from './fonts';
import { ToolController, allTools } from './tools';
import { PresenceController } from './presence';
import { ConnectionController } from './connection';
import { RemoteCursors } from './remoteCursors';
import { ThemeController } from './theme/controller';
import {
  buildUndoEntry,
  deepEqual,
  planPatch,
  snapshotBoard,
  type Patch,
  type UndoEntry,
} from './undo';
import { UiRoot } from './ui/UiRoot';
import { openColorMenu } from './ui/bridge';
import {
  Msg,
  encodeFrame,
  decodeFrame,
  parsePayload,
  type Apply,
  type CursorPresence,
  type Edit,
  type Presence,
} from './protocol';

interface Welcome {
  serverVersion: number;
  connectionId: string;
  board: Board;
}

/** Cursor updates are coalesced to roughly 20 Hz. */
const CURSOR_INTERVAL_MS = 50;

const DEFAULT_STROKE = { color: '#1e1e1e', width: 2, opacity: 1 };
const DEFAULT_FILL = { color: 'transparent', opacity: 1 };

/**
 * Drop fields the server serializes with default values or `null` so a local
 * optimistic edit compares equal to its canonical APPLY echo.
 */
function normalizeEcho(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeEcho);
  if (value === null || typeof value !== 'object') return value;
  const normalized: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === null || raw === undefined) continue;
    if (key === 'rotation' && raw === 0) continue;
    if ((key === 'startArrowhead' || key === 'endArrowhead') && raw === 'none') continue;
    if (key === 'fontSize' && raw === 20) continue;
    if (key === 'fontWeight' && raw === 'normal') continue;
    if (key === 'horizontalAlign' && raw === 'left') continue;
    if (key === 'verticalAlign' && raw === 'top') continue;
    if (key === 'smooth' && raw === true) continue;
    normalized[key] = normalizeEcho(raw);
  }
  return normalized;
}

const APP_NAME = 'Mori';

/** Normalize a drawing title, defaulting to "Untitled" when empty. */
function normalizeTitle(title: string | undefined): string {
  const trimmed = (title ?? '').trim();
  return trimmed || 'Untitled';
}

/** Browser tab title, e.g. "Mori - Untitled". */
function browserTitle(title: string): string {
  return `${APP_NAME} - ${normalizeTitle(title)}`;
}

/** Turn a finished tool gesture into an element (or null if nothing). */
function buildElement(intent: CreateIntent): Element | null {
  const id = crypto.randomUUID();
  switch (intent.kind) {
    case 'box': {
      const { rect, shape } = intent;
      const base = {
        id,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        stroke: { ...DEFAULT_STROKE },
        fill: { ...DEFAULT_FILL },
      };
      return shape === 'rectangle' ? { type: 'rectangle', ...base } : { type: 'ellipse', ...base };
    }
    case 'line': {
      const line: Line = {
        id,
        type: 'line',
        points: [intent.from, intent.to],
        stroke: { ...DEFAULT_STROKE },
        startArrowhead: 'none',
        endArrowhead: intent.arrow ? 'solid' : 'none',
      };
      // Drawing from or onto an element attaches that end (auto anchor).
      if (intent.startBinding) line.startBinding = intent.startBinding;
      if (intent.endBinding) line.endBinding = intent.endBinding;
      return line;
    }
    case 'text': {
      return {
        id,
        type: 'text',
        x: intent.at.x,
        y: intent.at.y,
        text: intent.text,
        fontFamily: DRAWING_FONT,
        fontSize: 20,
        horizontalAlign: 'left',
        verticalAlign: 'top',
      };
    }
  }
}

/** Extract an invite token from `/invite/<token>` or `?invite=<token>`. */
function inviteTokenFromLocation(): string | null {
  const match = window.location.pathname.match(/^\/invite\/(.+?)\/?$/);
  const token = match?.[1];
  if (token) return decodeURIComponent(token);
  return new URLSearchParams(window.location.search).get('invite');
}

/** Preserve the dev/test identity (`?as=`) across navigations. */
function boardLink(boardId: string): string {
  const params = new URLSearchParams({ board: boardId });
  const as = testUser();
  if (as) params.set('as', as);
  return `/?${params.toString()}`;
}

function homeLink(): string {
  const as = testUser();
  return as ? `/?as=${encodeURIComponent(as)}` : '/';
}

/** Render a small standalone error screen for an unusable invite link. */
function showInviteError(message: string): void {
  createRoot(document.getElementById('app')!).render(
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-sm rounded-lg border bg-card p-6 text-center shadow-sm">
        <h1 className="text-lg font-semibold">Invite link problem</h1>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        <a
          href={homeLink()}
          className="mt-4 inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
        >
          Go to my boards
        </a>
      </div>
    </div>,
  );
}

/** Open `?board=<id>` when present, else the user's first (or a new) board. */
async function loadBoard(): Promise<Board> {
  const boardId = new URLSearchParams(window.location.search).get('board');
  if (boardId) {
    try {
      return await getBoard(boardId);
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      // Invalid/inaccessible board id: fall through to the usual board.
    }
  }
  return firstOrCreateBoard();
}

async function main(): Promise<void> {
  const theme = new ThemeController();
  let me;
  try {
    me = await getMe();
  } catch (err) {
    // A 401 already kicked off the redirect to the provider login.
    if (err instanceof UnauthorizedError) return;
    throw err;
  }

  // An invite deep link is accepted before opening any board; the user is then
  // redirected to the shared board.
  const inviteToken = inviteTokenFromLocation();
  if (inviteToken) {
    try {
      const accepted = await acceptInvite(inviteToken);
      window.location.replace(boardLink(accepted.boardId));
      return;
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      showInviteError(
        err instanceof Error ? err.message : 'This invite link is invalid or has expired.',
      );
      return;
    }
  }

  const board = await loadBoard();
  let boardTitle = normalizeTitle(board.title);
  document.title = browserTitle(boardTitle);

  let socket: WebSocket | null = null;
  let welcomed = false;
  let reconnectAttempt = 0;
  let reconnectTimer: number | null = null;
  let selfConnectionId: string | null = null;
  const outbox: Edit[] = [];
  const MAX_OUTBOX = 1000;
  // Edits sent on the open socket whose APPLY echo has not arrived yet. The
  // local board already reflects them, so their echoes are acknowledgements:
  // re-applying an old echo can roll back newer local state (for example an
  // undo/redo that ran before the echo landed).
  const pendingOwnEdits: Edit[] = [];

  // Agent edits that landed after this user's last action, newest last. Cmd+Z
  // walks these back first (reverse chronological), then the local history.
  const agentUndo: UndoEntry[] = [];
  const agentRedo: UndoEntry[] = [];

  // Authoritative edits that arrived while a gesture or inline edit owned the
  // board. Applying them mid-action would make the undo patches describe
  // half-finished geometry, so they wait until the canvas settles.
  const pendingApplies: Apply[] = [];

  // Set once the queue helpers exist: the canvas may settle from its own
  // constructor (tool initialisation), before those bindings are initialised.
  let onBoardSettled: (() => void) | null = null;

  const send = (edit: Edit): void => {
    if (welcomed && socket && socket.readyState === WebSocket.OPEN) {
      socket.send(encodeFrame(Msg.EDIT, edit));
      pendingOwnEdits.push(edit);
      return;
    }
    // Keep edits made before WELCOME (including while the socket is still
    // opening) or while disconnected; they are replayed after WELCOME.
    outbox.push(edit);
    if (outbox.length > MAX_OUTBOX) outbox.shift();
  };

  const flushOutbox = (): void => {
    const ws = socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    while (outbox.length > 0) {
      const edit = outbox.shift();
      if (!edit) break;
      ws.send(encodeFrame(Msg.EDIT, edit));
      pendingOwnEdits.push(edit);
    }
  };

  /** Drop the matching pending local edit when its own APPLY echo arrives. */
  const consumeOwnEcho = (edit: Edit): boolean => {
    const incoming = normalizeEcho(edit);
    const index = pendingOwnEdits.findIndex((pending) =>
      deepEqual(normalizeEcho(pending), incoming),
    );
    if (index < 0) return false;
    pendingOwnEdits.splice(index, 1);
    return true;
  };
  let lastCursorSent = 0;
  let cursorTimer: number | null = null;
  let pendingCursor: Point | null = null;

  const flushCursor = (): void => {
    cursorTimer = null;
    const point = pendingCursor;
    pendingCursor = null;
    if (!point) return;
    lastCursorSent = performance.now();
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(encodeFrame(Msg.CURSOR, { x: point.x, y: point.y, selection: [] }));
    }
  };

  /** Throttle + coalesce ephemeral cursor updates (trailing edge included). */
  const sendCursor = (point: Point): void => {
    const now = performance.now();
    const elapsed = now - lastCursorSent;
    if (elapsed >= CURSOR_INTERVAL_MS) {
      lastCursorSent = now;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(encodeFrame(Msg.CURSOR, { x: point.x, y: point.y, selection: [] }));
      }
      return;
    }
    pendingCursor = point;
    if (cursorTimer === null) {
      cursorTimer = window.setTimeout(flushCursor, CURSOR_INTERVAL_MS - elapsed);
    }
  };

  /**
   * Replay an undo/redo patch locally and through the authoritative edit path,
   * so the server stays the source of truth and peers converge.
   */
  const applyStep = (patch: Patch): void => {
    const plan = planPatch(canvas.getBoard(), patch);
    canvas.applyPatch(patch, plan.order);
    // Restoring a shape moves the connectors attached to it.
    const reflowed = canvas.reflowConnectors();
    for (const edit of plan.edits) send(edit);
    for (const element of reflowed) send({ op: 'upsert_element', element });
  };

  // The camera zoom is mirrored into React state (for the toolbar percentage);
  // `renderUi` re-renders the chrome when it changes.
  let zoom = 1;
  let renderUi: (() => void) | null = null;

  const canvas = new BoardCanvas({
    onCreate: (intent) => {
      const element = buildElement(intent);
      if (!element) return;
      canvas.checkpoint();
      canvas.upsert(element); // optimistic local application
      send({ op: 'upsert_element', element });
      canvas.commitCheckpoint();
    },
    onDelete: (ids) => {
      if (ids.length === 0) return;
      canvas.checkpoint();
      for (const id of ids) {
        canvas.remove(id);
        send({ op: 'delete_element', id });
      }
      // Connectors attached to what just disappeared are detached; persist that.
      for (const element of canvas.reflowConnectors()) {
        send({ op: 'upsert_element', element });
      }
      canvas.commitCheckpoint();
    },
    onUpdate: (elements) => {
      // The canvas already applied the move/resize locally; persist each element.
      for (const element of elements) send({ op: 'upsert_element', element });
    },
    onUndo: () => {
      // Prefer undoing what the agent did after this user's last action.
      const agentStep = agentUndo.pop();
      if (agentStep) {
        agentRedo.push(agentStep);
        applyStep(agentStep.undo);
        return;
      }
      const entry = canvas.takeUndo();
      if (!entry) return;
      applyStep(entry.undo);
    },
    onRedo: () => {
      // Redo the local history first, then any agent steps undone above it.
      const entry = canvas.takeRedo();
      if (entry) {
        applyStep(entry.redo);
        return;
      }
      const agentStep = agentRedo.pop();
      if (!agentStep) return;
      agentUndo.push(agentStep);
      applyStep(agentStep.redo);
    },
    onLocalCommit: () => {
      // A new local action sits on top of any agent edits: they are no longer
      // the newest thing on the board, so Cmd+Z should not reach past it.
      agentUndo.length = 0;
      agentRedo.length = 0;
    },
    onSettled: () => {
      onBoardSettled?.();
    },
    onCursorMove: sendCursor,
    onGroup: (ids, groupId) => {
      send({ op: 'set_group', ids, groupId });
    },
    onReorder: (ids, position) => {
      send({ op: 'reorder', ids, position });
    },
    onContextMenu: ({ x, y, ids }) => {
      void openColorMenu({ x, y }).then((choice) => {
        if (!choice) return;
        canvas.checkpoint();
        const changed = canvas.applyColor(ids, choice.target, choice.color);
        canvas.commitCheckpoint();
        for (const element of changed) send({ op: 'upsert_element', element });
      });
    },
    onToolChange: (tool) => tools.set(tool),
    onViewportChange: (viewport) => {
      cursors.setViewport(viewport);
      if (viewport.zoom !== zoom) {
        zoom = viewport.zoom;
        renderUi?.();
      }
    },
  });

  const applyEdit = (edit: Edit, reflow = true): void => {
    switch (edit.op) {
      case 'upsert_element':
        canvas.upsert(edit.element);
        // The sender persisted its own reflowed connectors; recompute locally so
        // this view heals even if that edit never arrived (e.g. agent edits).
        if (reflow) canvas.reflowConnectors();
        break;
      case 'delete_element':
        canvas.remove(edit.id);
        if (reflow) canvas.reflowConnectors();
        break;
      case 'batch':
        // One logical edit: apply in order so an agent call looks like a single
        // change to the local undo history, and reflow once at the end.
        for (const inner of edit.edits) applyEdit(inner, false);
        if (reflow) canvas.reflowConnectors();
        break;
      case 'reorder':
        canvas.reorder(edit.ids, edit.position);
        break;
      case 'set_order':
        canvas.setOrder(edit.ids);
        break;
      case 'set_group':
        canvas.setGroup(edit.ids, edit.groupId);
        break;
    }
  };

  const applyIncoming = (apply: Apply): void => {
    if (apply.origin !== 'agent') {
      applyEdit(apply.edit);
      return;
    }
    // Record the reverse patch so Cmd+Z can take agent edits back.
    const before = snapshotBoard(canvas.getBoard());
    applyEdit(apply.edit);
    const entry = buildUndoEntry(before, canvas.getBoard());
    if (entry) {
      agentUndo.push(entry);
      agentRedo.length = 0;
    }
  };

  /**
   * Apply editors' queued edits once no gesture or inline editor owns the board,
   * in arrival order. Until then the canvas has no stable state to diff against.
   */
  const flushPendingApplies = (): void => {
    if (canvas.isBusy()) return;
    while (pendingApplies.length > 0) {
      const next = pendingApplies.shift();
      if (next) applyIncoming(next);
    }
  };
  onBoardSettled = flushPendingApplies;

  // React owns the UI chrome (toolbar, dialogs); the canvas stays imperative.
  const tools = new ToolController(allTools());
  tools.subscribe((tool) => canvas.setTool(tool));

  const presence = new PresenceController();
  const cursors = new RemoteCursors(theme.canvas);
  const connection = new ConnectionController();

  canvas.setCanvasTheme(theme.canvas);
  theme.subscribe(() => {
    canvas.setCanvasTheme(theme.canvas);
    cursors.setAppearance(theme.canvas);
  });

  // Redraw once the drawing webfont is available so text isn't rendered in a
  // fallback face on first paint. Resolve through the customer font override so
  // a rebranded board font is loaded too.
  void document.fonts
    .load(`20px ${resolveDrawingFont(undefined)}`)
    .then(() => canvas.refresh())
    .catch(() => undefined);
  void document.fonts.ready.then(() => canvas.refresh());

  /** Leave a deleted board: open another one, or create a fresh one. */
  const leaveToAnotherBoard = (): void => {
    void (async () => {
      try {
        const next = await firstOrCreateBoard();
        window.location.assign(boardLink(next.id));
      } catch {
        window.location.assign(homeLink());
      }
    })();
  };

  const root = createRoot(document.getElementById('app')!);
  renderUi = () => {
    root.render(
      <StrictMode>
        <UiRoot
          controller={tools}
          presence={presence}
          connection={connection}
          theme={theme}
          boardId={board.id}
          me={me}
          getTitle={() => boardTitle}
          onNewDrawing={async (title) => {
            const created = await createBoard(title);
            window.location.assign(boardLink(created.id));
          }}
          onRenameDrawing={async (title) => {
            const updated = await renameBoard(board.id, title);
            boardTitle = normalizeTitle(updated.title);
            document.title = browserTitle(boardTitle);
          }}
          onOpenBoard={(id) => window.location.assign(boardLink(id))}
          onBoardDeleted={leaveToAnotherBoard}
          zoom={zoom}
          onZoomIn={() => canvas.zoomBy(1.25)}
          onZoomOut={() => canvas.zoomBy(0.8)}
          onResetZoom={() => canvas.resetZoom()}
          onFitView={() => canvas.fitToContent()}
          onExport={async (format) => {
            await exportBoard(canvas, format);
          }}
          initialGridVisible={canvas.isGridEnabled()}
          onToggleGrid={(enabled) => {
            canvas.setGridEnabled(enabled);
            try {
              localStorage.setItem('mori.grid', enabled ? '1' : '0');
            } catch {
              /* storage may be unavailable (private mode) */
            }
          }}
        />
      </StrictMode>,
    );
  };
  renderUi();

  const scheduleReconnect = (): void => {
    if (reconnectTimer !== null) return;
    connection.set('reconnecting');
    const base = Math.min(30_000, 1000 * 2 ** reconnectAttempt);
    reconnectAttempt += 1;
    const delay = base + Math.floor(Math.random() * 500);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectSocket();
    }, delay);
  };

  const connectSocket = (): void => {
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    connection.set(reconnectAttempt === 0 ? 'connecting' : 'reconnecting');
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(withIdentity(`${scheme}://${location.host}/ws?board=${board.id}`));
    socket = ws;
    welcomed = false;
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      ws.send(encodeFrame(Msg.HELLO, { clientVersion: 1 }));
    };

    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const frame = decodeFrame(event.data);
      switch (frame.msgType) {
        case Msg.WELCOME: {
          const welcome = parsePayload<Welcome>(frame);
          selfConnectionId = welcome.connectionId;
          welcomed = true;
          // A fresh snapshot invalidates both histories (canvas.setBoard clears
          // its own); queued edits are already reflected in it.
          agentUndo.length = 0;
          agentRedo.length = 0;
          pendingApplies.length = 0;
          pendingOwnEdits.length = 0;
          // The title comes from the REST bootstrap; a room's welcome snapshot can
          // lag behind a rename, so do not let it clobber the tab title.
          canvas.setBoard(welcome.board);
          // Keep queued offline edits visible while they replay to the server.
          for (const edit of outbox) applyEdit(edit);
          reconnectAttempt = 0;
          connection.set('connected');
          flushOutbox();
          break;
        }
        case Msg.APPLY: {
          const apply = parsePayload<Apply>(frame);
          // Our own echoed edits are already applied optimistically; ignore the
          // acknowledgement so a delayed echo cannot overwrite newer local state.
          if (apply.origin !== 'agent' && consumeOwnEcho(apply.edit)) break;
          // While a gesture or inline edit is in flight the board is mid-action:
          // wait for it to settle so the recorded patches describe real states.
          pendingApplies.push(apply);
          flushPendingApplies();
          break;
        }
        case Msg.PING: {
          ws.send(encodeFrame(Msg.PONG, {}));
          break;
        }
        case Msg.PRESENCE: {
          const roster = parsePayload<Presence>(frame);
          presence.set(roster.participants);
          cursors.retain(
            new Set(roster.participants.map((participant) => participant.connectionId)),
          );
          break;
        }
        case Msg.CURSOR: {
          const cursor = parsePayload<CursorPresence>(frame);
          // The room broadcast reaches every subscriber, including the sender.
          if (cursor.connectionId !== selfConnectionId) cursors.set(cursor);
          break;
        }
      }
    };

    ws.onclose = (event) => {
      if (socket === ws) {
        socket = null;
        welcomed = false;
      }
      // The board was deleted server-side: do not reconnect to a missing board.
      // Leave immediately (the DELETE response may still be in flight).
      if (event.reason === 'board deleted') {
        leaveToAnotherBoard();
        return;
      }
      connection.set('reconnecting');
      // A 401 means the session is gone and the API layer is redirecting to login.
      void getMe().then(
        () => scheduleReconnect(),
        (err) => {
          if (err instanceof UnauthorizedError) return;
          scheduleReconnect();
        },
      );
    };
  };

  connectSocket();
}

void main();
