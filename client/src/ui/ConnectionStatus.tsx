import { WifiOff } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import type { ConnectionState } from '@/connection';

interface ConnectionStatusProps {
  state: ConnectionState;
}

export function ConnectionStatus({ state }: ConnectionStatusProps) {
  if (state === 'connected') return null;

  return (
    <div data-testid="connection-status" className="fixed left-3 top-14 z-10">
      <Badge variant="outline" className="gap-1.5 bg-background/95 shadow-sm">
        <WifiOff className="h-3 w-3" />
        {state === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}
      </Badge>
    </div>
  );
}
