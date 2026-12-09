import { useEffect, useRef, useState } from 'react';
import { Check, Copy, RefreshCw, RotateCcw } from 'lucide-react';

import { createInvite, revokeInvites, type InviteLink } from '@/api';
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

interface InviteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  boardId: string;
}

export function InviteDialog({ open, onOpenChange, boardId }: InviteDialogProps) {
  const [invite, setInvite] = useState<InviteLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const wasOpen = useRef(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    setCopied(false);
    try {
      setInvite(await createInvite(boardId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create an invite link.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && !wasOpen.current && !invite) void load();
    wasOpen.current = open;
  }, [open, invite]);

  const reset = async () => {
    setLoading(true);
    setError(null);
    setCopied(false);
    try {
      await revokeInvites(boardId);
      setInvite(await createInvite(boardId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reset the invite link.');
    } finally {
      setLoading(false);
    }
  };

  const copy = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setCopied(true);
    } catch {
      setError('Could not copy automatically — select the link and copy it manually.');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Invite link</DialogTitle>
          <DialogDescription>
            Anyone with this link can join this board as a collaborator until it expires.
          </DialogDescription>
        </DialogHeader>

        {loading && !invite ? (
          <p className="text-sm text-muted-foreground" data-testid="invite-loading">
            Creating link…
          </p>
        ) : invite ? (
          <div className="space-y-3">
            <div className="flex gap-2">
              <Input
                readOnly
                value={invite.url}
                aria-label="Invite link"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button type="button" variant="secondary" onClick={copy} className="shrink-0">
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Expires {new Date(invite.expiresAt).toLocaleString()}.
            </p>
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
        ) : error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : null}

        <DialogFooter className="sm:justify-between">
          {invite ? (
            <Button type="button" variant="ghost" onClick={reset} disabled={loading}>
              <RotateCcw className="h-4 w-4" />
              Reset link
            </Button>
          ) : (
            <Button type="button" variant="ghost" onClick={load} disabled={loading}>
              <RefreshCw className="h-4 w-4" />
              Try again
            </Button>
          )}
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
