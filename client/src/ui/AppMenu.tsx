import { Download, Link as LinkIcon, Menu } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface AppMenuProps {
  onExport: () => void;
  onInvite: () => void;
}

export function AppMenu({ onExport, onInvite }: AppMenuProps) {
  return (
    <div className="fixed left-3 top-3 z-10">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="icon" aria-label="Menu">
            <Menu className="h-5 w-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={onExport}>
            <Download className="h-4 w-4" />
            Export
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onInvite}>
            <LinkIcon className="h-4 w-4" />
            Invite link
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
