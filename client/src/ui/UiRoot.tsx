import { useEffect, useState } from 'react';

import type { Tool, ToolController } from '@/tools';
import type { Me } from '@/api';
import type { PresenceController } from '@/presence';
import type { ConnectionController, ConnectionState } from '@/connection';
import type { Participant } from '@/protocol';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ExportFormat } from '@/export';
import type { ThemeController } from '@/theme/controller';
import { AppMenu } from './AppMenu';
import { AppearanceDialog } from './AppearanceDialog';
import { BoardNameDialog, DEFAULT_BOARD_TITLE } from './BoardNameDialog';
import { BoardsDialog } from './BoardsDialog';
import { ExportDialog } from './ExportDialog';
import { ToolsBar } from './ToolsBar';
import { ColorMenu } from './ColorMenu';
import { ConnectionStatus } from './ConnectionStatus';
import { InviteDialog } from './InviteDialog';
import { PresenceBar } from './PresenceBar';
import { ShortcutsDialog } from './ShortcutsDialog';
import { TokenDialog } from './TokenDialog';

interface UiRootProps {
  controller: ToolController;
  presence: PresenceController;
  connection: ConnectionController;
  theme: ThemeController;
  boardId: string;
  me: Me;
  getTitle: () => string;
  onNewDrawing: (title: string) => Promise<void>;
  onRenameDrawing: (title: string) => Promise<void>;
  onOpenBoard: (id: string) => void;
  /** The current board was deleted: leave it and open another (or a new one). */
  onBoardDeleted: () => void;
  /** Current camera zoom factor (`1` is 100%). */
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onFitView: () => void;
  onExport: (format: ExportFormat) => Promise<void>;
  onToggleGrid: (enabled: boolean) => void;
  /** Grid visibility at mount, sourced from the canvas (the single owner). */
  initialGridVisible: boolean;
}

export function UiRoot({
  controller,
  presence,
  connection,
  theme,
  boardId,
  me,
  getTitle,
  onNewDrawing,
  onRenameDrawing,
  onOpenBoard,
  onBoardDeleted,
  zoom,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onFitView,
  onExport,
  onToggleGrid,
  initialGridVisible,
}: UiRootProps) {
  const [tool, setTool] = useState<Tool>(controller.current);
  const [participants, setParticipants] = useState<Participant[]>(presence.current);
  const [connectionState, setConnectionState] = useState<ConnectionState>(connection.current);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [boardsOpen, setBoardsOpen] = useState(false);
  const [renameInitial, setRenameInitial] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [themeState, setThemeState] = useState(() => ({
    app: theme.appPreference,
    canvas: theme.canvasPreference,
    resolvedApp: theme.app,
    resolvedCanvas: theme.canvas,
  }));
  // The canvas is the single owner of grid visibility (it restores the
  // per-user preference from localStorage before React mounts). This state is
  // just the checkbox mirror, seeded from the canvas so the two cannot desync.
  const [gridVisible, setGridVisible] = useState<boolean>(initialGridVisible);

  useEffect(() => controller.subscribe(setTool), [controller]);
  useEffect(() => presence.subscribe(setParticipants), [presence]);
  useEffect(() => connection.subscribe(setConnectionState), [connection]);
  useEffect(
    () =>
      theme.subscribe(() => {
        setThemeState({
          app: theme.appPreference,
          canvas: theme.canvasPreference,
          resolvedApp: theme.app,
          resolvedCanvas: theme.canvas,
        });
      }),
    [theme],
  );

  // Cmd/Ctrl+N opens the new-drawing dialog while no other dialog is showing.
  useEffect(() => {
    if (newOpen || renameOpen || boardsOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'n') return;
      event.preventDefault();
      setNewOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newOpen, renameOpen, boardsOpen]);

  // "?" opens the shortcut list, unless a dialog already has focus.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '?' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      setShortcutsOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toggleGrid = () => {
    const next = !gridVisible;
    setGridVisible(next);
    onToggleGrid(next);
  };

  return (
    <TooltipProvider delayDuration={200}>
      <AppMenu
        displayName={me.displayName}
        authMode={me.authMode}
        gridVisible={gridVisible}
        onToggleGrid={toggleGrid}
        onManageBoards={() => setBoardsOpen(true)}
        onNew={() => setNewOpen(true)}
        onRename={() => {
          setRenameInitial(getTitle());
          setRenameOpen(true);
        }}
        onExport={() => setExportOpen(true)}
        onInvite={() => setInviteOpen(true)}
        onAgentToken={() => setTokenOpen(true)}
        onAppearance={() => setAppearanceOpen(true)}
        onShortcuts={() => setShortcutsOpen(true)}
      />
      <PresenceBar
        participants={participants}
        currentUserId={me.id}
        appearance={themeState.resolvedApp}
      />
      <ConnectionStatus state={connectionState} />
      <ToolsBar
        tool={tool}
        tools={controller.tools}
        onChange={(next) => controller.set(next)}
        zoom={zoom}
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onResetZoom={onResetZoom}
        onFitView={onFitView}
      />
      <ColorMenu canvasTheme={themeState.resolvedCanvas} />

      <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} boardId={boardId} />
      <TokenDialog open={tokenOpen} onOpenChange={setTokenOpen} boardId={boardId} />
      <ExportDialog open={exportOpen} onOpenChange={setExportOpen} onExport={onExport} />
      <ShortcutsDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        tools={controller.tools}
      />
      <AppearanceDialog
        open={appearanceOpen}
        onOpenChange={setAppearanceOpen}
        appTheme={themeState.app}
        canvasTheme={themeState.canvas}
        onAppThemeChange={(preference) => theme.setAppPreference(preference)}
        onCanvasThemeChange={(preference) => theme.setCanvasPreference(preference)}
      />
      <BoardsDialog
        open={boardsOpen}
        onOpenChange={setBoardsOpen}
        currentBoardId={boardId}
        onOpenBoard={onOpenBoard}
        onNewDrawing={() => setNewOpen(true)}
        onCurrentDeleted={onBoardDeleted}
      />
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
