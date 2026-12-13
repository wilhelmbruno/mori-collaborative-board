import { useEffect, useState } from 'react';
import { FilePlus, Trash2 } from 'lucide-react';

import { deleteBoard, listBoards, type BoardSummary } from '@/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

interface BoardsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentBoardId: string;
  onOpenBoard: (id: string) => void;
  onNewDrawing: () => void;
  /** The current board was deleted: leave it and open another (or a new one). */
  onCurrentDeleted: () => void;
}

/** Human-friendly "last edited" label; falls back to the raw value. */
function updatedLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * The user's drawings: open one for editing, or delete boards they own.
 * Deleting the current board is allowed; the server closes its live room and
 * the app returns to the next board (or a fresh one).
 */
export function BoardsDialog({
  open,
  onOpenChange,
  currentBoardId,
  onOpenBoard,
  onNewDrawing,
  onCurrentDeleted,
}: BoardsDialogProps) {
  const [boards, setBoards] = useState<BoardSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = async () => {
    setError(null);
    try {
      setBoards(await listBoards());
    } catch (err) {
      setBoards([]);
      setError(err instanceof Error ? err.message : 'Could not load your drawings.');
    }
  };

  useEffect(() => {
    if (!open) return;
    setPendingDelete(null);
    setBusyId(null);
    setBoards(null);
    void refresh();
    // Refresh only when the dialog opens; the list is local after that.
  }, [open]);

  const remove = async (board: BoardSummary) => {
    if (busyId) return;
    setBusyId(board.id);
    setError(null);
    try {
      await deleteBoard(board.id);
      setPendingDelete(null);
      if (board.id === currentBoardId) {
        onOpenChange(false);
        onCurrentDeleted();
        return;
      }
      setBoards((current) => current?.filter((item) => item.id !== board.id) ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the drawing.');
    } finally {
      setBusyId(null);
    }
  };

  const openBoard = (board: BoardSummary) => {
    if (board.id === currentBoardId) {
      onOpenChange(false);
      return;
    }
    onOpenChange(false);
    onOpenBoard(board.id);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px]" data-testid="boards-dialog">
        <DialogHeader>
          <DialogTitle>Drawings</DialogTitle>
          <DialogDescription>
            Open a drawing to edit it, or delete ones you no longer need.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[55vh] min-h-24 space-y-1.5 overflow-y-auto pr-1">
          {boards === null && (
            <p className="py-6 text-center text-sm text-muted-foreground">Loading…</p>
          )}
          {boards !== null && boards.length === 0 && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No drawings yet. Create one to get started.
            </p>
          )}
          {boards?.map((board) => {
            const current = board.id === currentBoardId;
            const confirming = pendingDelete === board.id;
            const busy = busyId === board.id;
            return (
              <div
                key={board.id}
                className={cn(
                  'flex items-center gap-2 rounded-md border px-3 py-2',
                  current && 'bg-accent/60',
                )}
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left disabled:opacity-50"
                  disabled={busy}
                  onClick={() => openBoard(board)}
                >
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{board.title}</span>
                    {current && (
                      <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                        Current
                      </span>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    Last edited {updatedLabel(board.updatedAt)}
                  </span>
                </button>

                {confirming ? (
                  <span className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => void remove(board)}
                    >
                      {busy ? 'Deleting…' : 'Delete'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setPendingDelete(null)}
                    >
                      Cancel
                    </Button>
                  </span>
                ) : (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`Delete ${board.title}`}
                    disabled={busy}
                    onClick={() => setPendingDelete(board.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            );
          })}
        </div>

        {error && <p className="text-xs text-destructive">{error}</p>}

        <DialogFooter className="sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              onOpenChange(false);
              onNewDrawing();
            }}
          >
            <FilePlus className="h-4 w-4" />
            New drawing
          </Button>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
