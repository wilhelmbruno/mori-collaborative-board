/**
 * Public extension API.
 *
 * Customer branches should import from this module (and `./registry` if they
 * need to read aggregated plugins), not from core internals. The API is
 * intentionally small so upstream changes to the editor are unlikely to break
 * extensions.
 */

import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import type { Board, Element, Point } from '../model/board';

/** Bumped when the extension surface changes in a breaking way. */
export const EXTENSION_API_VERSION = 1;

/** A menu item added below the built-in app menu entries. */
export interface MenuItemExtension {
  /** Unique across all extensions. */
  id: string;
  label: string;
  /** Optional icon, e.g. a lucide-react component element. */
  icon?: ReactNode;
  /** Display-only hint such as `⌘K`; it does not register a keybinding. */
  shortcut?: string;
  onSelect: () => void;
}

/** Pointer event in board coordinates, with the raw modifiers preserved. */
export interface ToolPointerEvent {
  /** Pointer position in board coordinates (already camera-corrected). */
  point: Point;
  /** Pointer position in client/screen coordinates. */
  screen: Point;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  button: number;
}

/** Small, stable surface a custom tool can use to read/change the board. */
export interface ToolContext {
  /** Current board snapshot. Treat it as read-only. */
  getBoard(): Board;
  /** Generate a fresh element id. */
  newId(): string;
  /** Add or replace an element locally, persist it, and broadcast it. */
  upsert(element: Element): void;
  /** Delete an element locally, persist it, and broadcast it. */
  remove(id: string): void;
  /** Switch the active tool (for example back to `"select"`). */
  setTool(tool: string): void;
  /** Schedule a canvas redraw after changing internal preview state. */
  requestRender(): void;
  /**
   * Open the inline label editor for an existing shape or connector, e.g. right
   * after creating it so the user can type immediately.
   */
  editLabel(id: string): void;
  /**
   * Theme-correct fill color: light fills are dimmed on the dark canvas exactly
   * like Mori paints them. Use it in `drawShape`/`drawOverlay`.
   */
  themeFill(color: string): string;
  /** Theme-correct stroke/text color (dark ink is lightened on the dark canvas). */
  themeStroke(color: string): string;
}

/**
 * A tool contributed by an extension. The canvas owns pointer capture and
 * delegates gestures to these hooks while the tool is active.
 */
export interface ToolExtension {
  /** Unique id; must not collide with a built-in tool id. */
  id: string;
  label: string;
  /** Single-key shortcut, like the built-in tools. */
  key: string;
  icon: LucideIcon;
  /** CSS cursor while active; defaults to `crosshair`. */
  cursor?: string;
  onPointerDown?(context: ToolContext, event: ToolPointerEvent): void;
  onPointerMove?(context: ToolContext, event: ToolPointerEvent): void;
  onPointerUp?(context: ToolContext, event: ToolPointerEvent): void;
  /**
   * Draw an overlay in board coordinates. The 2D context is already
   * translated by the viewport; do not call `requestRender` from here.
   */
  drawOverlay?(ctx: CanvasRenderingContext2D, context: ToolContext): void;
}

/** Palette replacement (same-purpose colors, not additions). */
export interface PaletteOverride {
  /** Outline swatch colors, e.g. `#e03131`. */
  outline?: string[];
  /** Fill swatch colors (ideally light, for readable black text). */
  fill?: string[];
}

/** The object a plugin module exports as its default. */
export interface MoriExtension {
  /** Unique extension id; also used to sort plugins deterministically. */
  id: string;
  menuItems?: MenuItemExtension[];
  tools?: ToolExtension[];
  palette?: PaletteOverride;
  /**
   * Paint the body (fill and outline) of a rectangle or ellipse this extension
   * owns. Return `true` to replace Mori's default body; the label, selection and
   * handles are still drawn by Mori.
   *
   * Ownership is declared by the element itself: set
   * `element.meta.extension` to this extension's `id` when you create it. That
   * marker is persisted verbatim by the server, so the element keeps its custom
   * look after reloads, undo/redo and copy/paste.
   */
  drawShape?(
    ctx: CanvasRenderingContext2D,
    element: Element,
    context: ToolContext,
  ): boolean;
}

/** Identity helper that gives plugin files type-checking and autocomplete. */
export function defineExtension(extension: MoriExtension): MoriExtension {
  return extension;
}
