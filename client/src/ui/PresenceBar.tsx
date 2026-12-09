import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { Participant } from '@/protocol';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/** Matches the `gap-1.5` on the badge rows. */
const GAP_PX = 6;

interface PresenceBarProps {
  participants: Participant[];
  currentUserId: string;
}

interface Entry {
  userId: string;
  name: string;
  initials: string;
  color: string;
  isCurrent: boolean;
}

type Layout = { mode: 'full' | 'compact'; visible: number };

/**
 * The people currently on the board, anchored top-right.
 *
 * Badges grow horizontally with full names and collapse to initials when the
 * available width runs out. If even initials overflow, the tail is summarized
 * as a `+N` badge.
 */
export function PresenceBar({ participants, currentUserId }: PresenceBarProps) {
  const entries = useMemo(
    () => buildEntries(participants, currentUserId),
    [participants, currentUserId],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const fullMeasureRef = useRef<HTMLDivElement>(null);
  const compactMeasureRef = useRef<HTMLDivElement>(null);
  const overflowMeasureRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout>({ mode: 'full', visible: entries.length });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measure = () => {
      const available = container.clientWidth;
      if (available <= 0) return;

      if (rowWidth(fullMeasureRef.current) <= available) {
        updateLayout(setLayout, { mode: 'full', visible: entries.length });
        return;
      }
      if (rowWidth(compactMeasureRef.current) <= available) {
        updateLayout(setLayout, { mode: 'compact', visible: entries.length });
        return;
      }

      // Initials still overflow: fit as many as possible before a `+N` badge.
      const widths = childWidths(compactMeasureRef.current);
      const overflowWidth = overflowMeasureRef.current?.getBoundingClientRect().width ?? 0;
      let used = overflowWidth;
      let visible = 0;
      for (const width of widths) {
        if (used + width + GAP_PX > available) break;
        used += width + GAP_PX;
        visible += 1;
      }
      updateLayout(setLayout, { mode: 'compact', visible });
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [entries]);

  if (entries.length === 0) return null;

  const shown = layout.mode === 'full' ? entries : entries.slice(0, layout.visible);
  const hidden = entries.length - shown.length;

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label="People on this board"
      className="pointer-events-none fixed right-3 top-3 z-10 flex justify-end max-sm:top-16"
      style={{ width: 'min(40rem, max(8rem, calc(50vw - 10.5rem)))' }}
    >
      {/* Hidden rows keep measurement independent of the visible representation. */}
      <div
        ref={fullMeasureRef}
        aria-hidden
        className="invisible absolute right-0 top-0 flex w-max gap-1.5 whitespace-nowrap"
      >
        {entries.map((entry) => (
          <NameBadge key={entry.userId} entry={entry} />
        ))}
      </div>
      <div
        ref={compactMeasureRef}
        aria-hidden
        className="invisible absolute right-0 top-0 flex w-max gap-1.5 whitespace-nowrap"
      >
        {entries.map((entry) => (
          <InitialsBadge key={entry.userId} entry={entry} />
        ))}
      </div>
      <div ref={overflowMeasureRef} aria-hidden className="invisible absolute right-0 top-0 w-max">
        <Badge variant="outline">+{entries.length}</Badge>
      </div>

      <div data-testid="presence-visible" className="flex justify-end gap-1.5 overflow-hidden">
        {shown.map((entry) =>
          layout.mode === 'full' ? (
            <NameBadge key={entry.userId} entry={entry} />
          ) : (
            <InitialsBadge key={entry.userId} entry={entry} />
          ),
        )}
        {hidden > 0 && (
          <Badge
            variant="outline"
            className="pointer-events-auto shrink-0"
            title={entries
              .slice(shown.length)
              .map((entry) => entry.name)
              .join(', ')}
          >
            +{hidden}
          </Badge>
        )}
      </div>
    </div>
  );
}

function NameBadge({ entry }: { entry: Entry }) {
  return (
    <Badge
      variant="secondary"
      className={cn(
        'pointer-events-auto shrink-0 gap-1.5 font-normal',
        entry.isCurrent && 'ring-1 ring-foreground/20',
      )}
      title={entry.isCurrent ? `${entry.name} (you)` : entry.name}
      aria-current={entry.isCurrent ? 'true' : undefined}
    >
      <UserDot color={entry.color} />
      <span className="max-w-[12rem] truncate">{entry.name}</span>
    </Badge>
  );
}

function InitialsBadge({ entry }: { entry: Entry }) {
  return (
    <Badge
      variant="secondary"
      className={cn(
        'pointer-events-auto shrink-0 gap-1 px-2 font-normal',
        entry.isCurrent && 'ring-1 ring-foreground/20',
      )}
      title={entry.isCurrent ? `${entry.name} (you)` : entry.name}
      aria-label={entry.name}
      aria-current={entry.isCurrent ? 'true' : undefined}
    >
      <UserDot color={entry.color} />
      <span>{entry.initials}</span>
    </Badge>
  );
}

function UserDot({ color }: { color: string }) {
  return <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

function updateLayout(setLayout: (update: (prev: Layout) => Layout) => void, next: Layout): void {
  setLayout((prev) =>
    prev.mode === next.mode && prev.visible === next.visible ? prev : next,
  );
}

function rowWidth(row: HTMLElement | null): number {
  const widths = childWidths(row);
  if (widths.length === 0) return 0;
  return widths.reduce((sum, width) => sum + width, 0) + GAP_PX * (widths.length - 1);
}

function childWidths(row: HTMLElement | null): number[] {
  if (!row) return [];
  return Array.from(row.children).map(
    (child) => (child as HTMLElement).getBoundingClientRect().width,
  );
}

function buildEntries(participants: Participant[], currentUserId: string): Entry[] {
  // One badge per user: several tabs from the same user collapse into one.
  const byUser = new Map<string, Participant>();
  for (const participant of participants) {
    if (!byUser.has(participant.userId)) byUser.set(participant.userId, participant);
  }

  const entries: Entry[] = [...byUser.values()].map((participant) => ({
    userId: participant.userId,
    name: participant.displayName,
    initials: initialsFor(participant.displayName),
    color: colorFor(participant.userId),
    isCurrent: participant.userId === currentUserId,
  }));

  entries.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

/** Two-letter initials that also cope with email-style display names. */
export function initialsFor(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';

  const local = trimmed.includes('@') ? trimmed.slice(0, trimmed.indexOf('@')) : trimmed;
  const words = local.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const first = words[0] ?? local;
  if (words.length <= 1) return first.slice(0, 2).toUpperCase();

  const last = words[words.length - 1] ?? '';
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}

/** Deterministic, comfortably saturated color derived from the user id. */
function colorFor(id: string): string {
  let hash = 2166136261; // FNV-1a
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `hsl(${(hash >>> 0) % 360} 65% 45%)`;
}
