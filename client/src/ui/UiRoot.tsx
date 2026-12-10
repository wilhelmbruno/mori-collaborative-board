import { useEffect, useState } from 'react';

import type { Tool, ToolController } from '@/tools';
import type { Me } from '@/api';
import type { PresenceController } from '@/presence';
import type { ConnectionController, ConnectionState } from '@/connection';
import type { Participant } from '@/protocol';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ExportFormat } from '@/export';
import { AppMenu } from './AppMenu';
import { BoardNameDialog, DEFAULT_BOARD_TITLE } from './BoardNameDialog';
import { ExportDialog } from './ExportDialog';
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
  getTitle: () => string;
  onNewDrawing: (title: string) => Promise<void>;
  onRenameDrawing: (title: string) => Promise<void>;
  onCenterView: () => void;
  onExport: (format: ExportFormat) => Promise<void>;
}

export function UiRoot({
  controller,
  presence,
  connection,
  boardId,
  me,
  getTitle,
  onNewDrawing,
  onRenameDrawing,
  onCenterView,
  onExport,
}: UiRootProps) {
  const [tool, setTool] = useState<Tool>(controller.current);
  const [participants, setParticipants] = useState<Participant[]>(presence.current);
  const [connectionState, setConnectionState] = useState<ConnectionState>(connection.current);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameInitial, setRenameInitial] = useState('');
  const [exportOpen, setExportOpen] = useState(false);

  useEffect(() => controller.subscribe(setTool), [controller]);
  useEffect(() => presence.subscribe(setParticipants), [presence]);
  useEffect(() => connection.subscribe(setConnectionState), [connection]);

  // Cmd/Ctrl+N opens the new-drawing dialog while no other dialog is showing.
  useEffect(() => {
    if (newOpen || renameOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'n') return;
      event.preventDefault();
      setNewOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newOpen, renameOpen]);

  return (
    <TooltipProvider delayDuration={200}>
      <AppMenu
        displayName={me.displayName}
        authMode={me.authMode}
        onNew={() => setNewOpen(true)}
        onRename={() => {
          setRenameInitial(getTitle());
          setRenameOpen(true);
        }}
        onExport={() => setExportOpen(true)}
        onInvite={() => setInviteOpen(true)}
        onAgentToken={() => setTokenOpen(true)}
      />
      <PresenceBar participants={participants} currentUserId={me.id} />
      <ConnectionStatus state={connectionState} />
      <ToolsBar
        tool={tool}
        tools={controller.tools}
        onChange={(next) => controller.set(next)}
        onCenterView={onCenterView}
      />
      <ColorMenu />

      <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} boardId={boardId} />
      <TokenDialog open={tokenOpen} onOpenChange={setTokenOpen} boardId={boardId} />
      <ExportDialog open={exportOpen} onOpenChange={setExportOpen} onExport={onExport} />
      <BoardNameDialog
        open={newOpen}
        onOpenChange={setNewOpen}
        heading="New drawing"
        description="Name the new drawing. You can rename it later."
        initialTitle={DEFAULT_BOARD_TITLE}
        confirmLabel="Create"
        onSubmit={onNewDrawing}
      />
      <BoardNameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        heading="Rename drawing"
        description="Choose a new name for this drawing."
        initialTitle={renameInitial}
        confirmLabel="Save"
        onSubmit={onRenameDrawing}
      />
    </TooltipProvider>
  );
}
