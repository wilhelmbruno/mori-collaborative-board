import { useEffect, useRef, useState } from 'react';
import { Bot, Check, Copy, Package, Trash2 } from 'lucide-react';

import {
  createToken,
  listTokens,
  revokeToken,
  type ApiTokenSummary,
  type CreatedApiToken,
} from '@/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

interface TokenDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  boardId: string;
}

const EXPIRY_OPTIONS = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '0', label: 'No expiry' },
];

export function TokenDialog({ open, onOpenChange, boardId }: TokenDialogProps) {
  const [tokens, setTokens] = useState<ApiTokenSummary[]>([]);
  const [name, setName] = useState('Agent');
  const [onlyThisBoard, setOnlyThisBoard] = useState(true);
  const [expiryDays, setExpiryDays] = useState('30');
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [packageCopied, setPackageCopied] = useState(false);
  const wasOpen = useRef(false);
  const packageUrl = new URL('/downloads/mori-mcp.tgz', window.location.origin).toString();

  const refresh = async () => {
    try {
      const list = await listTokens();
      setTokens(list.filter((token) => !token.revokedAt));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load API tokens.');
    }
  };

  useEffect(() => {
    if (open && !wasOpen.current) {
      setCreated(null);
      setError(null);
      setCopied(false);
      void refresh();
    }
    wasOpen.current = open;
  }, [open]);

  const create = async () => {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const token = await createToken({
        name: name.trim() || 'Agent token',
        boardId: onlyThisBoard ? boardId : undefined,
        expiresInDays: Number(expiryDays),
      });
      setCreated(token);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create an API token.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await revokeToken(id);
      if (created?.id === id) setCreated(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke the token.');
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
    } catch {
      setError('Could not copy automatically — select the token and copy it manually.');
    }
  };

  const copyPackage = async () => {
    try {
      await navigator.clipboard.writeText(packageUrl);
      setPackageCopied(true);
    } catch {
      setError('Could not copy automatically — select the package URL and copy it manually.');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Agent token</DialogTitle>
          <DialogDescription>
            Personal access tokens let scripts and AI agents act as you. Treat them like
            passwords, and prefer board-scoped tokens.
          </DialogDescription>
        </DialogHeader>

        {created ? (
          <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3">
            <p className="text-sm font-medium">Copy this token now — it won&apos;t be shown again.</p>
            <div className="flex gap-2">
              <Input
                readOnly
                value={created.token}
                aria-label="New API token"
                data-testid="created-token"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button type="button" variant="secondary" onClick={copy} className="shrink-0">
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end">
          <label className="grid gap-1 text-sm">
            <span className="text-muted-foreground">Name</span>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="text-muted-foreground">Expires</span>
            <select
              value={expiryDays}
              onChange={(event) => setExpiryDays(event.target.value)}
              className="h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-sm"
              aria-label="Token expiry"
            >
              {EXPIRY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <Button type="button" onClick={create} disabled={busy}>
            <Bot className="h-4 w-4" />
            Create
          </Button>
        </div>

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={onlyThisBoard}
            onChange={(event) => setOnlyThisBoard(event.target.checked)}
            className="h-4 w-4 accent-primary"
          />
          Restrict to this board
        </label>

        {error ? <p className="text-sm text-destructive">{error}</p> : null}

        <div className="space-y-2">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Existing tokens
          </p>
          {tokens.length === 0 ? (
            <p className="text-sm text-muted-foreground">No active tokens.</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {tokens.map((token) => (
                <li key={token.id} className="flex items-center gap-3 p-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{token.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {token.prefix}… ·{' '}
                      {token.boardId === boardId
                        ? 'this board'
                        : token.boardId
                          ? 'another board'
                          : 'all boards'}{' '}
                      · expires {token.expiresAt ? formatDate(token.expiresAt) : 'never'}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Revoke ${token.name}`}
                    disabled={busy}
                    onClick={() => revoke(token.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-3 rounded-md border p-3">
          <div className="flex items-center gap-2">
            <Package className="h-4 w-4" />
            <p className="text-sm font-medium">MCP package</p>
          </div>
          <p className="text-xs text-muted-foreground">
            Download the adapter tarball, or copy this URL into your agent configuration.
          </p>
          <div className="flex gap-2">
            <Input
              readOnly
              value={packageUrl}
              aria-label="MCP package URL"
              data-testid="mcp-tarball-url"
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button type="button" variant="secondary" onClick={copyPackage} className="shrink-0">
              {packageCopied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {packageCopied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>

        <div className="flex justify-end">
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString();
}
