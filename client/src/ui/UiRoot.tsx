import { useEffect, useState, type FormEvent } from 'react';

import type { Tool, ToolController } from '@/tools';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AppMenu } from './AppMenu';
import { ToolsBar } from './ToolsBar';
import { ColorMenu } from './ColorMenu';
import { registerTextDialog, resolveText } from './bridge';

interface UiRootProps {
  controller: ToolController;
  onExport: () => void;
}

export function UiRoot({ controller, onExport }: UiRootProps) {
  const [tool, setTool] = useState<Tool>(controller.current);
  const [textOpen, setTextOpen] = useState(false);
  const [textValue, setTextValue] = useState('');
  const [inviteOpen, setInviteOpen] = useState(false);

  useEffect(() => controller.subscribe(setTool), [controller]);

  useEffect(() => {
    registerTextDialog((initial) => {
      setTextValue(initial);
      setTextOpen(true);
    });
  }, []);

  const finishText = (value: string | null) => {
    setTextOpen(false);
    resolveText(value);
  };

  const submitText = (event: FormEvent) => {
    event.preventDefault();
    const value = textValue.trim();
    finishText(value.length > 0 ? value : null);
  };

  return (
    <TooltipProvider delayDuration={200}>
      <AppMenu onExport={onExport} onInvite={() => setInviteOpen(true)} />
      <ToolsBar tool={tool} onChange={(next) => controller.set(next)} />
      <ColorMenu />

      <Dialog
        open={textOpen}
        onOpenChange={(open) => {
          if (!open) finishText(null);
        }}
      >
        <DialogContent className="sm:max-w-[420px]">
          <form onSubmit={submitText}>
            <DialogHeader>
              <DialogTitle>Add text</DialogTitle>
            </DialogHeader>
            <div className="py-4">
              <Input
                autoFocus
                value={textValue}
                onChange={(event) => setTextValue(event.target.value)}
                placeholder="Type text…"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => finishText(null)}>
                Cancel
              </Button>
              <Button type="submit">Add</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>Invite link</DialogTitle>
            <DialogDescription>
              Collaboration invites are coming soon. You&apos;ll be able to share this board with
              others via a link.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" onClick={() => setInviteOpen(false)}>
              Got it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}
