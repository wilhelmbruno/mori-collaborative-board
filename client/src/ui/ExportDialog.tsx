import { useEffect, useState } from 'react';
import { FileJson, Image as ImageIcon, Workflow } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { ExportFormat } from '@/export';

interface ExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onExport: (format: ExportFormat) => Promise<void>;
}

const FORMATS = [
  {
    id: 'png',
    label: 'PNG image',
    description: 'Raster snapshot (up to 2×) of the current canvas appearance.',
    icon: ImageIcon,
  },
  {
    id: 'drawio',
    label: 'draw.io',
    description: 'Editable diagrams.net XML (.drawio).',
    icon: Workflow,
  },
  {
    id: 'json',
    label: 'Native JSON',
    description: 'Lossless Mori board file; re-importable.',
    icon: FileJson,
  },
] as const;

export function ExportDialog({ open, onOpenChange, onExport }: ExportDialogProps) {
  const [format, setFormat] = useState<ExportFormat>('png');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormat('png');
    setBusy(false);
    setError(null);
  }, [open]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onExport(format);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not export the drawing.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Export drawing</DialogTitle>
          <DialogDescription>Choose a format for the current drawing.</DialogDescription>
        </DialogHeader>

        <div className="space-y-2 py-2">
          {FORMATS.map((option) => {
            const Icon = option.icon;
            const active = format === option.id;
            return (
              <Button
                key={option.id}
                type="button"
                variant={active ? 'secondary' : 'outline'}
                aria-pressed={active}
                disabled={busy}
                className="h-auto w-full justify-start gap-3 whitespace-normal py-3 text-left"
                onClick={() => setFormat(option.id)}
              >
                <Icon className="h-5 w-5 shrink-0" />
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">{option.label}</span>
                  <span className="text-xs font-normal text-muted-foreground">
                    {option.description}
                  </span>
                </span>
              </Button>
            );
          })}
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="button" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Exporting…' : 'Export'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
