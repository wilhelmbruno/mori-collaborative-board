import type { ReactNode } from 'react';

import type { ToolDef } from '@/tools';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';

interface ShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Tools in the toolbar, so extension tools appear here too. */
  tools: readonly ToolDef[];
}

/** `Cmd` on Apple platforms, `Ctrl` elsewhere. */
function modifierKey(): string {
  return /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl';
}

/** `Option` on Apple platforms, `Alt` elsewhere. */
function altKey(): string {
  return /Mac|iPhone|iPad/.test(navigator.platform) ? 'Option' : 'Alt';
}

export function ShortcutsDialog({ open, onOpenChange, tools }: ShortcutsDialogProps) {
  const mod = modifierKey();
  const alt = altKey();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85vh] flex-col sm:max-w-[760px]"
        data-testid="shortcuts-dialog"
      >
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Single keys work while the board has focus. Text fields keep their own shortcuts.
          </DialogDescription>
        </DialogHeader>

        <div
          className="flex flex-1 flex-col gap-4 overflow-y-auto pr-1 sm:flex-row sm:gap-8"
          role="region"
          aria-label="Shortcut list"
          tabIndex={0}
        >
          <div className="flex-1 space-y-4">
            <Section title="Tools">
              <ul className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                {tools.map((tool) => (
                  <li key={tool.id} className="flex items-baseline gap-2 text-sm">
                    <Key>{tool.key}</Key>
                    <span className="truncate text-muted-foreground">{tool.label}</span>
                  </li>
                ))}
              </ul>
              <Row keys={['Esc']}>Back to Select / clear selection</Row>
            </Section>

            <Section title="Selection and objects">
              <Row keys={['Click']}>Select</Row>
              <Row keys={['Shift', 'Click']}>Add to / remove from selection</Row>
              <Row keys={['Drag', 'empty space']}>Marquee select</Row>
              <Row keys={['Shift', 'drag']}>Constrain the move to 45° steps</Row>
              <Row keys={[alt, 'drag']}>Duplicate instead of moving</Row>
              <Row keys={['Q', 'drag']}>Rotate the selection about its centre</Row>
              <Row keys={['Shift', 'Q', 'drag']}>Snap the rotation to 15°</Row>
              <Row keys={[alt, 'Q', 'drag']}>Duplicate and rotate the copy</Row>
              <Row keys={['Delete']}>Delete (also Backspace)</Row>
              <Row keys={['G']}>Group / ungroup</Row>
              <Row keys={['+']}>Bring to front</Row>
              <Row keys={['-']}>Send to back</Row>
            </Section>
          </div>

          <div className="flex-1 space-y-4">
            <Section title="Drawing and editing">
              <Row keys={['Shift', 'drag']}>Square / circle, or 45° lines</Row>
              <Row keys={['Shift', 'resize']}>Keep the aspect ratio</Row>
              <Row keys={['Double-click']}>Edit text or a shape label</Row>
              <Row keys={['Enter']}>Commit text</Row>
              <Row keys={['Shift', 'Enter']}>Line break while typing</Row>
              <Row keys={['Esc']}>Cancel editing</Row>
              <Row keys={[mod, 'Shift', '.']}>Increase font size</Row>
              <Row keys={[mod, 'Shift', ',']}>Decrease font size</Row>
            </Section>

            <Section title="Clipboard and history">
              <Row keys={[mod, 'C']}>Copy</Row>
              <Row keys={[mod, 'X']}>Cut</Row>
              <Row keys={[mod, 'V']}>Paste an offset copy</Row>
              <Row keys={[mod, 'Z']}>Undo</Row>
              <Row keys={[mod, 'Shift', 'Z']}>Redo</Row>
              <Row keys={[mod, 'N']}>New drawing</Row>
            </Section>

            <Section title="View and help">
              <Row keys={['H', 'drag']}>Pan the board</Row>
              <Row keys={['Two-finger scroll']}>Pan the board</Row>
              <Row keys={[mod, '=']}>Zoom in</Row>
              <Row keys={[mod, '-']}>Zoom out</Row>
              <Row keys={['0']}>Fit drawing</Row>
              <Row keys={[mod, '0']}>Fit drawing</Row>
              <Row keys={['?']}>Show this list</Row>
            </Section>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5 py-1">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      <div className="space-y-1.5">{children}</div>
    </section>
  );
}

function Row({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2 text-sm">
      <span className="flex w-28 shrink-0 flex-wrap justify-end gap-1">
        {keys.map((key) => (
          <Key key={key}>{key}</Key>
        ))}
      </span>
      <span className="text-muted-foreground">{children}</span>
    </div>
  );
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-none text-foreground">
      {children}
    </kbd>
  );
}
