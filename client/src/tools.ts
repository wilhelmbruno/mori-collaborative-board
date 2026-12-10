/** Drawing tools and keyboard-driven tool switching. */

import {
  ArrowUpRight,
  Circle,
  Eraser,
  Hand,
  Minus,
  MousePointer2,
  Square,
  Type,
  type LucideIcon,
} from 'lucide-react';

import { toolExtensions } from './extensions/registry';

/** Tools implemented by the core canvas. */
export type BuiltInTool =
  | 'select'
  | 'hand'
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'text'
  | 'eraser';

/** A tool id: built-in or supplied by an extension. */
export type Tool = string;

export interface ToolDef {
  id: Tool;
  label: string;
  /** Single-key shortcut (Excalidraw-style). */
  key: string;
  icon: LucideIcon;
}

export const BUILTIN_TOOLS: ToolDef[] = [
  { id: 'select', label: 'Select', key: 'v', icon: MousePointer2 },
  { id: 'hand', label: 'Hand', key: 'h', icon: Hand },
  { id: 'rectangle', label: 'Rectangle', key: 'r', icon: Square },
  { id: 'ellipse', label: 'Ellipse', key: 'o', icon: Circle },
  { id: 'line', label: 'Line', key: 'l', icon: Minus },
  { id: 'arrow', label: 'Arrow', key: 'a', icon: ArrowUpRight },
  { id: 'text', label: 'Text', key: 't', icon: Type },
  { id: 'eraser', label: 'Eraser', key: 'e', icon: Eraser },
];

export function isBuiltInTool(tool: string): tool is BuiltInTool {
  return BUILTIN_TOOLS.some((definition) => definition.id === tool);
}

/**
 * Built-in tools plus extension tools. Built-ins win if an extension reuses an
 * id; duplicate extension ids are ignored after the first one.
 */
export function allTools(): ToolDef[] {
  const ids = new Set(BUILTIN_TOOLS.map((definition) => definition.id));
  const tools = [...BUILTIN_TOOLS];
  for (const extension of toolExtensions) {
    if (ids.has(extension.id)) continue;
    ids.add(extension.id);
    tools.push(extension);
  }
  return tools;
}

/** Holds the active tool and switches it via keyboard shortcuts. */
export class ToolController {
  private tool: Tool = 'rectangle';
  private readonly available: ToolDef[];
  private readonly listeners = new Set<(tool: Tool) => void>();

  constructor(tools: ToolDef[]) {
    this.available = tools;
    window.addEventListener('keydown', this.onKey);
  }

  get current(): Tool {
    return this.tool;
  }

  /** Tools shown in the toolbar and matched against shortcuts. */
  get tools(): readonly ToolDef[] {
    return this.available;
  }

  set(tool: Tool): void {
    if (tool === this.tool) return;
    this.tool = tool;
    for (const listener of this.listeners) listener(tool);
  }

  /** Subscribe to changes; invoked immediately with the current tool. */
  subscribe(listener: (tool: Tool) => void): () => void {
    this.listeners.add(listener);
    listener(this.tool);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private onKey = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Do not hijack typing in form fields (e.g. the text dialog).
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }
    if (event.key === 'Escape') {
      this.set('select');
      return;
    }
    const key = event.key.toLowerCase();
    const def = this.available.find((tool) => tool.key === key);
    if (def) {
      event.preventDefault();
      this.set(def.id);
    }
  };
}
