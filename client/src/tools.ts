/** Drawing tools and keyboard-driven tool switching. */

export type Tool =
  | 'select'
  | 'hand'
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'text'
  | 'eraser';

export interface ToolDef {
  id: Tool;
  label: string;
  /** Single-key shortcut (Excalidraw-style). */
  key: string;
}

export const TOOLS: ToolDef[] = [
  { id: 'select', label: 'Select', key: 'v' },
  { id: 'hand', label: 'Hand', key: 'h' },
  { id: 'rectangle', label: 'Rectangle', key: 'r' },
  { id: 'ellipse', label: 'Ellipse', key: 'o' },
  { id: 'line', label: 'Line', key: 'l' },
  { id: 'arrow', label: 'Arrow', key: 'a' },
  { id: 'text', label: 'Text', key: 't' },
  { id: 'eraser', label: 'Eraser', key: 'e' },
];

/** Holds the active tool and switches it via keyboard shortcuts. */
export class ToolController {
  private tool: Tool = 'rectangle';
  private readonly listeners = new Set<(tool: Tool) => void>();

  constructor() {
    window.addEventListener('keydown', this.onKey);
  }

  get current(): Tool {
    return this.tool;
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
    const def = TOOLS.find((t) => t.key === key);
    if (def) {
      event.preventDefault();
      this.set(def.id);
    }
  };
}
