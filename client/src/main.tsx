import './index.css';
import '@fontsource/patrick-hand/latin-400.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import type { Board, Element } from './model/board';
import { UnauthorizedError, firstOrCreateBoard, getMe } from './api';
import { withIdentity } from './devIdentity';
import { BoardCanvas, type CreateIntent } from './canvas';
import { DRAWING_FONT } from './fonts';
import { ToolController } from './tools';
import { PresenceController } from './presence';
import { UiRoot } from './ui/UiRoot';
import { openColorMenu } from './ui/bridge';
import {
  Msg,
  encodeFrame,
  decodeFrame,
  parsePayload,
  type Apply,
  type Edit,
  type Presence,
} from './protocol';

interface Welcome {
  serverVersion: number;
  board: Board;
}

const DEFAULT_STROKE = { color: '#1e1e1e', width: 2, opacity: 1 };
const DEFAULT_FILL = { color: 'transparent', opacity: 1 };

/** Download the board as a JSON file. */
function exportBoard(board: Board): void {
  const blob = new Blob([JSON.stringify(board, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${(board.title || 'mori-board').replace(/[^a-z0-9_-]+/gi, '-')}.mori.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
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
      return {
        id,
        type: 'line',
        points: [intent.from, intent.to],
        stroke: { ...DEFAULT_STROKE },
        startArrowhead: 'none',
        endArrowhead: intent.arrow ? 'solid' : 'none',
      };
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

async function main(): Promise<void> {
  let me;
  try {
    me = await getMe();
  } catch (err) {
    // A 401 already kicked off the redirect to the provider login.
    if (err instanceof UnauthorizedError) return;
    throw err;
  }

  const board = await firstOrCreateBoard();

  let socket: WebSocket | null = null;
  const send = (edit: Edit): void => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(encodeFrame(Msg.EDIT, edit));
    }
  };

  const canvas = new BoardCanvas({
    onCreate: (intent) => {
      const element = buildElement(intent);
      if (!element) return;
      canvas.upsert(element); // optimistic local application
      send({ op: 'upsert_element', element });
    },
    onDelete: (ids) => {
      for (const id of ids) {
        canvas.remove(id);
        send({ op: 'delete_element', id });
      }
    },
    onUpdate: (elements) => {
      // The canvas already applied the move/resize locally; persist each element.
      for (const element of elements) send({ op: 'upsert_element', element });
    },
    onGroup: (ids, groupId) => {
      send({ op: 'set_group', ids, groupId });
    },
    onReorder: (ids, position) => {
      send({ op: 'reorder', ids, position });
    },
    onContextMenu: ({ x, y, ids }) => {
      void openColorMenu({ x, y }).then((choice) => {
        if (!choice) return;
        const changed = canvas.applyColor(ids, choice.target, choice.color);
        for (const element of changed) send({ op: 'upsert_element', element });
      });
    },
  });

  // React owns the UI chrome (toolbar, dialogs); the canvas stays imperative.
  const tools = new ToolController();
  tools.subscribe((tool) => canvas.setTool(tool));

  const presence = new PresenceController();

  // Redraw once the drawing webfont is available so text isn't rendered in a
  // fallback face on first paint.
  void document.fonts
    .load(`20px "${DRAWING_FONT}"`)
    .then(() => canvas.refresh())
    .catch(() => undefined);
  void document.fonts.ready.then(() => canvas.refresh());

  createRoot(document.getElementById('app')!).render(
    <StrictMode>
      <UiRoot
        controller={tools}
        presence={presence}
        me={me}
        onExport={() => exportBoard(canvas.getBoard())}
      />
    </StrictMode>,
  );

  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(withIdentity(`${scheme}://${location.host}/ws?board=${board.id}`));
  socket.binaryType = 'arraybuffer';

  socket.onopen = () => {
    socket!.send(encodeFrame(Msg.HELLO, { clientVersion: 1 }));
  };

  socket.onmessage = (event) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const frame = decodeFrame(event.data);
    switch (frame.msgType) {
      case Msg.WELCOME: {
        const welcome = parsePayload<Welcome>(frame);
        canvas.setBoard(welcome.board);
        break;
      }
      case Msg.APPLY: {
        const apply = parsePayload<Apply>(frame);
        switch (apply.edit.op) {
          case 'upsert_element':
            canvas.upsert(apply.edit.element);
            break;
          case 'delete_element':
            canvas.remove(apply.edit.id);
            break;
          case 'reorder':
            canvas.reorder(apply.edit.ids, apply.edit.position);
            break;
          case 'set_group':
            canvas.setGroup(apply.edit.ids, apply.edit.groupId);
            break;
        }
        break;
      }
      case Msg.PING: {
        socket!.send(encodeFrame(Msg.PONG, {}));
        break;
      }
      case Msg.PRESENCE: {
        const roster = parsePayload<Presence>(frame);
        presence.set(roster.participants);
        break;
      }
    }
  };

  socket.onclose = () => {
    // If the socket dropped because the session expired, `getMe` returns 401 and
    // the API layer redirects to the provider login. Network failures are
    // ignored here; reconnection/backoff is a follow-up.
    void getMe().catch(() => undefined);
  };
}

void main();
