import {
  Bot,
  Download,
  FilePlus,
  Grid3x3,
  Keyboard,
  LayoutGrid,
  Link as LinkIcon,
  LogOut,
  Menu,
  Palette,
  Pencil,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { menuItems } from '@/extensions/registry';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface AppMenuProps {
  displayName: string;
  authMode: 'dev' | 'oidc';
  gridVisible: boolean;
  onManageBoards: () => void;
  onNew: () => void;
  onRename: () => void;
  onExport: () => void;
  onInvite: () => void;
  onAgentToken: () => void;
  onAppearance: () => void;
  onShortcuts: () => void;
  onToggleGrid: () => void;
}

export function AppMenu({
  displayName,
  authMode,
  gridVisible,
  onManageBoards,
  onNew,
  onRename,
  onExport,
  onInvite,
  onAgentToken,
  onAppearance,
  onShortcuts,
  onToggleGrid,
}: AppMenuProps) {
  const signOut = () => {
    window.location.assign('/auth/logout');
  };

  return (
    <div className="fixed left-3 top-3 z-10">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Menu"
            data-app-menu-trigger
          >
            <Menu className="h-5 w-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel className="truncate">{displayName}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onManageBoards}>
            <LayoutGrid className="h-4 w-4" />
            Drawings
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onNew}>
            <FilePlus className="h-4 w-4" />
            New
            <span className="ml-auto pl-4 text-xs tracking-widest text-muted-foreground">⌘N</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onRename}>
            <Pencil className="h-4 w-4" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onExport}>
            <Download className="h-4 w-4" />
            Export
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onInvite}>
            <LinkIcon className="h-4 w-4" />
            Invite link
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onAgentToken}>
            <Bot className="h-4 w-4" />
            Agent token
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onAppearance}>
            <Palette className="h-4 w-4" />
            Appearance
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem checked={gridVisible} onCheckedChange={onToggleGrid}>
            <Grid3x3 className="h-4 w-4" />
            Show/hide grid
          </DropdownMenuCheckboxItem>
          <DropdownMenuItem onSelect={onShortcuts}>
            <Keyboard className="h-4 w-4" />
            Shortcuts
            <span className="ml-auto pl-4 text-xs tracking-widest text-muted-foreground">?</span>
          </DropdownMenuItem>
          {menuItems.length > 0 && (
            <>
              <DropdownMenuSeparator />
              {menuItems.map((item) => (
                <DropdownMenuItem key={item.id} onSelect={() => item.onSelect()}>
                  {item.icon}
                  {item.label}
                  {item.shortcut && (
                    <span className="ml-auto pl-4 text-xs tracking-widest text-muted-foreground">
                      {item.shortcut}
                    </span>
                  )}
                </DropdownMenuItem>
              ))}
            </>
          )}
          {authMode === 'oidc' && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={signOut}>
                <LogOut className="h-4 w-4" />
                Sign out
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
