/**
 * Imperative DOM overlay for remote collaborator cursors.
 *
 * Cursor updates arrive up to ~20 Hz per peer, so we avoid re-rendering the
 * canvas (or React) for them: each connection owns one absolutely-positioned
 * element whose transform is updated in place. Cursors are stored in board
 * coordinates and mapped through the canvas camera (pan offset + zoom) so they
 * land where the peer is pointing while the pointer icon and label stay a
 * constant screen size.
 */

import type { Viewport } from './viewport';
import type { CursorPresence } from './protocol';
import type { CanvasTheme } from './theme/colors';
import { userColor, userColorText } from './userColor';

const TTL_MS = 8000;
const FADE_MS = 2000;

interface Entry {
  el: HTMLDivElement;
  path: SVGPathElement;
  label: HTMLDivElement;
  userId: string;
  /** Last-known board-space cursor position. */
  x: number;
  y: number;
  lastSeen: number;
}

export class RemoteCursors {
  private readonly container: HTMLDivElement;
  private readonly world: HTMLDivElement;
  private readonly entries = new Map<string, Entry>();
  private appearance: CanvasTheme;
  private viewport: Viewport = { x: 0, y: 0, zoom: 1 };

  constructor(appearance: CanvasTheme = 'light') {
    this.appearance = appearance;
    this.container = document.createElement('div');
    this.container.className = 'pointer-events-none fixed inset-0 z-20 overflow-hidden';
    this.container.setAttribute('aria-hidden', 'true');

    // Screen-space layer holding every cursor; positioned per-entry below.
    this.world = document.createElement('div');
    this.world.className = 'absolute left-0 top-0 will-change-transform';
    this.container.appendChild(this.world);

    document.body.appendChild(this.container);
    window.setInterval(() => this.prune(), 1000);
  }

  /** Apply the canvas camera (pan offset + zoom) to every cursor at once. */
  setViewport(viewport: Viewport): void {
    this.viewport = { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
    for (const entry of this.entries.values()) this.position(entry);
  }

  /** Repaint existing cursors when the canvas appearance changes. */
  setAppearance(appearance: CanvasTheme): void {
    if (appearance === this.appearance) return;
    this.appearance = appearance;
    for (const entry of this.entries.values()) {
      paint(entry.path, entry.label, entry.userId, appearance);
    }
  }

  /** Show or update a peer's cursor. */
  set(cursor: CursorPresence): void {
    let entry = this.entries.get(cursor.connectionId);
    if (!entry) {
      const created = createCursorElement(cursor, this.appearance);
      this.world.appendChild(created.el);
      entry = {
        el: created.el,
        path: created.path,
        label: created.label,
        userId: cursor.userId,
        x: 0,
        y: 0,
        lastSeen: 0,
      };
      this.entries.set(cursor.connectionId, entry);
    }
    entry.lastSeen = performance.now();
    entry.x = cursor.x;
    entry.y = cursor.y;
    entry.el.style.opacity = '1';
    this.position(entry);
  }

  /** Place an entry at its board position in screen space (constant size). */
  private position(entry: Entry): void {
    const { x, y, zoom } = this.viewport;
    entry.el.style.transform = `translate(${entry.x * zoom + x}px, ${entry.y * zoom + y}px)`;
  }

  /** Drop cursors for connections that left the presence roster. */
  retain(connectionIds: Set<string>): void {
    for (const [id, entry] of this.entries) {
      if (!connectionIds.has(id)) {
        entry.el.remove();
        this.entries.delete(id);
      }
    }
  }

  private prune(): void {
    const now = performance.now();
    for (const [id, entry] of this.entries) {
      const age = now - entry.lastSeen;
      if (age > TTL_MS) {
        entry.el.remove();
        this.entries.delete(id);
      } else if (age > TTL_MS - FADE_MS) {
        entry.el.style.opacity = String(Math.max(0, (TTL_MS - age) / FADE_MS));
      }
    }
  }
}

function createCursorElement(
  cursor: CursorPresence,
  appearance: CanvasTheme,
): { el: HTMLDivElement; path: SVGPathElement; label: HTMLDivElement } {
  const el = document.createElement('div');
  el.className = 'absolute left-0 top-0 will-change-transform';
  el.dataset.testid = 'remote-cursor';
  el.dataset.displayName = cursor.displayName;
  el.dataset.connectionId = cursor.connectionId;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '22');
  svg.setAttribute('viewBox', '0 0 22 22');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M2 2 L2 19 L7 14.5 L10.5 21.5 L13.5 20 L10 13 L16 12.5 Z');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  const label = document.createElement('div');
  label.className =
    'absolute left-[14px] top-[14px] whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-semibold shadow-sm';
  label.textContent = cursor.displayName;

  el.append(svg, label);

  // The icon and its label share the user's color; both are themed at once so
  // they stay visible on the light and dark canvas.
  paint(path, label, cursor.userId, appearance);
  return { el, path, label };
}

function paint(
  path: SVGPathElement,
  label: HTMLDivElement,
  userId: string,
  appearance: CanvasTheme,
): void {
  const color = userColor(userId, appearance);
  path.setAttribute('fill', color);
  path.setAttribute(
    'stroke',
    appearance === 'dark' ? 'rgba(24,24,27,0.9)' : 'rgba(255,255,255,0.95)',
  );
  label.style.backgroundColor = color;
  label.style.color = userColorText(appearance);
}
