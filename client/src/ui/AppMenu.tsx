import { Download, Link as LinkIcon, LogOut, Menu } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface AppMenuProps {
  displayName: string;
  authMode: 'dev' | 'oidc';
  onExport: () => void;
  onInvite: () => void;
}

export function AppMenu({ displayName, authMode, onExport, onInvite }: AppMenuProps) {
  const signOut = () => {
    window.location.assign('/auth/logout');
  };

  return (
    <div className="fixed left-3 top-3 z-10">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="icon" aria-label="Menu">
            <Menu className="h-5 w-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel className="truncate">{displayName}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onExport}>
            <Download className="h-4 w-4" />
            Export
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onInvite}>
            <LinkIcon className="h-4 w-4" />
            Invite link
          </DropdownMenuItem>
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
