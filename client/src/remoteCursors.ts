/**
 * Imperative DOM overlay for remote collaborator cursors.
 *
 * Cursor updates arrive up to ~20 Hz per peer, so we avoid re-rendering the
 * canvas (or React) for them: each connection owns one absolutely-positioned
 * element whose transform is updated in place. Cursors are stored in board
 * coordinates; a world wrapper applies the local camera offset.
 */

import type { Point } from './model/board';
import type { CursorPresence } from './protocol';
import { userColor } from './userColor';

const TTL_MS = 8000;
const FADE_MS = 2000;

interface Entry {
  el: HTMLDivElement;
  lastSeen: number;
}

export class RemoteCursors {
  private readonly container: HTMLDivElement;
  private readonly world: HTMLDivElement;
  private readonly entries = new Map<string, Entry>();

  constructor() {
    this.container = document.createElement('div');
    this.container.className = 'pointer-events-none fixed inset-0 z-20 overflow-hidden';
    this.container.setAttribute('aria-hidden', 'true');

    // Board-space layer; the hand tool changes its translation.
    this.world = document.createElement('div');
    this.world.className = 'absolute left-0 top-0 will-change-transform';
    this.container.appendChild(this.world);

    document.body.appendChild(this.container);
    window.setInterval(() => this.prune(), 1000);
  }

  /** Apply the canvas camera offset to every cursor at once. */
  setOffset(offset: Point): void {
    this.world.style.transform = `translate(${offset.x}px, ${offset.y}px)`;
  }

  /** Show or update a peer's cursor. */
  set(cursor: CursorPresence): void {
    let entry = this.entries.get(cursor.connectionId);
    if (!entry) {
      const el = createCursorElement(cursor);
      this.world.appendChild(el);
      entry = { el, lastSeen: 0 };
      this.entries.set(cursor.connectionId, entry);
    }
    entry.lastSeen = performance.now();
    entry.el.style.transform = `translate(${cursor.x}px, ${cursor.y}px)`;
    entry.el.style.opacity = '1';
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

function createCursorElement(cursor: CursorPresence): HTMLDivElement {
  const color = userColor(cursor.userId);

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
  path.setAttribute('fill', color);
  path.setAttribute('stroke', 'rgba(255,255,255,0.95)');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  const label = document.createElement('div');
  label.className =
    'absolute left-[14px] top-[14px] whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-semibold text-white shadow-sm';
  label.style.backgroundColor = color;
  label.textContent = cursor.displayName;

  el.append(svg, label);
  return el;
}
