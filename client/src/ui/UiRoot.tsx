import { useEffect, useState } from 'react';

import type { Tool, ToolController } from '@/tools';
import type { Me } from '@/api';
import type { PresenceController } from '@/presence';
import type { Participant } from '@/protocol';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AppMenu } from './AppMenu';
import { ToolsBar } from './ToolsBar';
import { ColorMenu } from './ColorMenu';
import { PresenceBar } from './PresenceBar';

interface UiRootProps {
  controller: ToolController;
  presence: PresenceController;
  me: Me;
  onExport: () => void;
}

export function UiRoot({ controller, presence, me, onExport }: UiRootProps) {
  const [tool, setTool] = useState<Tool>(controller.current);
  const [participants, setParticipants] = useState<Participant[]>(presence.current);
  const [inviteOpen, setInviteOpen] = useState(false);

  useEffect(() => controller.subscribe(setTool), [controller]);
  useEffect(() => presence.subscribe(setParticipants), [presence]);

  return (
    <TooltipProvider delayDuration={200}>
      <AppMenu
        displayName={me.displayName}
        authMode={me.authMode}
        onExport={onExport}
        onInvite={() => setInviteOpen(true)}
      />
      <PresenceBar participants={participants} currentUserId={me.id} />
      <ToolsBar tool={tool} onChange={(next) => controller.set(next)} />
      <ColorMenu />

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
