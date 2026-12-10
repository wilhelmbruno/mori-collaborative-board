import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bot } from 'lucide-react';

import type { Participant } from '@/protocol';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { UserColorTheme } from '@/userColor';
import { userColor } from '@/userColor';

/** Matches the `gap-1.5` on the badge rows. */
const GAP_PX = 6;

interface PresenceBarProps {
  participants: Participant[];
  currentUserId: string;
  /** Appearance of the surrounding app chrome, for the per-user dots. */
  appearance: UserColorTheme;
}

interface Entry {
  /** Stable React key: one badge per user per kind. */
  key: string;
  userId: string;
  name: string;
  initials: string;
  color: string;
  isCurrent: boolean;
  kind: 'user' | 'agent';
}

type Layout = { mode: 'full' | 'compact'; visible: number };

/**
 * The people currently on the board, anchored top-right.
 *
 * Badges grow horizontally with full names and collapse to initials when the
 * available width runs out. If even initials overflow, the tail is summarized
 * as a `+N` badge.
 */
export function PresenceBar({ participants, currentUserId, appearance }: PresenceBarProps) {
  const entries = useMemo(
    () => buildEntries(participants, currentUserId, appearance),
    [participants, currentUserId, appearance],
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
          <NameBadge key={entry.key} entry={entry} />
        ))}
      </div>
      <div
        ref={compactMeasureRef}
        aria-hidden
        className="invisible absolute right-0 top-0 flex w-max gap-1.5 whitespace-nowrap"
      >
        {entries.map((entry) => (
          <InitialsBadge key={entry.key} entry={entry} />
        ))}
      </div>
      <div ref={overflowMeasureRef} aria-hidden className="invisible absolute right-0 top-0 w-max">
        <Badge variant="outline">+{entries.length}</Badge>
      </div>

      <div data-testid="presence-visible" className="flex justify-end gap-1.5 overflow-hidden">
        {shown.map((entry) =>
          layout.mode === 'full' ? (
            <NameBadge key={entry.key} entry={entry} />
          ) : (
            <InitialsBadge key={entry.key} entry={entry} />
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
  const isAgent = entry.kind === 'agent';
  return (
    <Badge
      variant={isAgent ? 'outline' : 'secondary'}
      data-kind={entry.kind}
      className={cn(
        'pointer-events-auto shrink-0 gap-1.5 font-normal',
        entry.isCurrent && 'ring-1 ring-foreground/20',
      )}
      title={entryTitle(entry)}
      aria-current={entry.isCurrent ? 'true' : undefined}
    >
      {isAgent ? <Bot className="h-3 w-3 shrink-0" aria-hidden /> : <UserDot color={entry.color} />}
      <span className="max-w-[12rem] truncate">{entry.name}</span>
    </Badge>
  );
}

function InitialsBadge({ entry }: { entry: Entry }) {
  const isAgent = entry.kind === 'agent';
  return (
    <Badge
      variant={isAgent ? 'outline' : 'secondary'}
      data-kind={entry.kind}
      className={cn(
        'pointer-events-auto shrink-0 gap-1 px-2 font-normal',
        entry.isCurrent && 'ring-1 ring-foreground/20',
      )}
      title={entryTitle(entry)}
      aria-label={entryTitle(entry)}
      aria-current={entry.isCurrent ? 'true' : undefined}
    >
      {isAgent ? <Bot className="h-3 w-3 shrink-0" aria-hidden /> : <UserDot color={entry.color} />}
      <span>{entry.initials}</span>
    </Badge>
  );
}

/** Tooltip/accessible name: mark agents, and mark the current user. */
function entryTitle(entry: Entry): string {
  const suffix = [entry.kind === 'agent' ? 'agent' : null, entry.isCurrent ? 'you' : null]
    .filter(Boolean)
    .join(', ');
  return suffix ? `${entry.name} (${suffix})` : entry.name;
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

function buildEntries(
  participants: Participant[],
  currentUserId: string,
  appearance: UserColorTheme,
): Entry[] {
  // One badge per user per kind: several tabs from the same user collapse into
  // one, but an agent acting for that user keeps its own badge.
  const byKey = new Map<string, Participant>();
  for (const participant of participants) {
    const key = `${participant.userId}:${participant.kind ?? 'user'}`;
    if (!byKey.has(key)) byKey.set(key, participant);
  }

  const entries: Entry[] = [...byKey.entries()].map(([key, participant]) => ({
    key,
    userId: participant.userId,
    name: participant.displayName,
    initials: initialsFor(participant.displayName),
    color: userColor(participant.userId, appearance),
    isCurrent: participant.userId === currentUserId,
    kind: participant.kind ?? 'user',
  }));

  entries.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1;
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
