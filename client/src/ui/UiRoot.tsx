import { useEffect, useState } from 'react';

import type { Tool, ToolController } from '@/tools';
import type { Me } from '@/api';
import type { PresenceController } from '@/presence';
import type { ConnectionController, ConnectionState } from '@/connection';
import type { Participant } from '@/protocol';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AppMenu } from './AppMenu';
import { ToolsBar } from './ToolsBar';
import { ColorMenu } from './ColorMenu';
import { ConnectionStatus } from './ConnectionStatus';
import { InviteDialog } from './InviteDialog';
import { PresenceBar } from './PresenceBar';
import { TokenDialog } from './TokenDialog';

interface UiRootProps {
  controller: ToolController;
  presence: PresenceController;
  connection: ConnectionController;
  boardId: string;
  me: Me;
  onExport: () => void;
}

export function UiRoot({ controller, presence, connection, boardId, me, onExport }: UiRootProps) {
  const [tool, setTool] = useState<Tool>(controller.current);
  const [participants, setParticipants] = useState<Participant[]>(presence.current);
  const [connectionState, setConnectionState] = useState<ConnectionState>(connection.current);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);

  useEffect(() => controller.subscribe(setTool), [controller]);
  useEffect(() => presence.subscribe(setParticipants), [presence]);
  useEffect(() => connection.subscribe(setConnectionState), [connection]);

  return (
    <TooltipProvider delayDuration={200}>
      <AppMenu
        displayName={me.displayName}
        authMode={me.authMode}
        onExport={onExport}
        onInvite={() => setInviteOpen(true)}
        onAgentToken={() => setTokenOpen(true)}
      />
      <PresenceBar participants={participants} currentUserId={me.id} />
      <ConnectionStatus state={connectionState} />
      <ToolsBar tool={tool} onChange={(next) => controller.set(next)} />
      <ColorMenu />

      <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} boardId={boardId} />
      <TokenDialog open={tokenOpen} onOpenChange={setTokenOpen} boardId={boardId} />
    </TooltipProvider>
  );
}
