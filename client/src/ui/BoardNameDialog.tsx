import { useEffect, useId, useState } from 'react';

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

export const DEFAULT_BOARD_TITLE = 'Untitled';

interface BoardNameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  heading: string;
  description?: string;
  initialTitle: string;
  confirmLabel: string;
  onSubmit: (title: string) => Promise<void> | void;
}

/**
 * Shared name prompt for creating and renaming drawings. Empty names fall back
 * to "Untitled" so a drawing always has a usable title.
 */
export function BoardNameDialog({
  open,
  onOpenChange,
  heading,
  description,
  initialTitle,
  confirmLabel,
  onSubmit,
}: BoardNameDialogProps) {
  const inputId = useId();
  const [value, setValue] = useState(initialTitle || DEFAULT_BOARD_TITLE);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setValue(initialTitle || DEFAULT_BOARD_TITLE);
    setError(null);
    setBusy(false);
  }, [open, initialTitle]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value.trim() || DEFAULT_BOARD_TITLE);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{heading}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>

          <div className="space-y-2 py-2">
            <label htmlFor={inputId} className="text-sm font-medium">
              Drawing name
            </label>
            <Input
              id={inputId}
              value={value}
              maxLength={200}
              autoFocus
              onChange={(event) => setValue(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
            />
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Please wait…' : confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
