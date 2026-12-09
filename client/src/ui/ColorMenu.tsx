import { useEffect, useState } from 'react';

import { registerColorMenu, resolveColorMenu, type ColorMenuPosition } from './bridge';

const PALETTE = [
  '#1e1e1e',
  '#868e96',
  '#e03131',
  '#f08c00',
  '#fcc419',
  '#2f9e44',
  '#1971c2',
  '#7048e8',
  '#c2255c',
  '#0c8599',
];

/**
 * The same ten hues as `PALETTE`, tinted for shape backgrounds. Labels are
 * drawn in black, so fills stay light enough to keep text readable.
 */
const FILL_PALETTE = [
  '#e9ecef',
  '#ced4da',
  '#ffc9c9',
  '#ffd8a8',
  '#fff3bf',
  '#b2f2bb',
  '#a5d8ff',
  '#d0bfff',
  '#fcc2d7',
  '#99e9f2',
];

type Target = 'stroke' | 'fill';

/**
 * A right-click color palette shown at the pointer. Rendered by React (UI
 * chrome) and driven through the `bridge` module by the imperative canvas.
 */
export function ColorMenu() {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<ColorMenuPosition>({ x: 0, y: 0 });

  const close = () => {
    setOpen(false);
    resolveColorMenu(null);
  };

  const pick = (target: Target, color: string) => {
    setOpen(false);
    resolveColorMenu({ target, color });
  };

  useEffect(() => {
    registerColorMenu((pos) => {
      setPosition(pos);
      setOpen(true);
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const left = Math.min(position.x, window.innerWidth - 280);
  const top = Math.min(position.y, window.innerHeight - 120);

  return (
    <>
      <div
        className="fixed inset-0 z-40"
        onMouseDown={close}
        onContextMenu={(event) => {
          event.preventDefault();
          close();
        }}
      />
      <div
        className="fixed z-50 flex w-max flex-col gap-1.5 rounded-md border bg-background p-2 shadow-lg"
        style={{ left, top }}
        role="menu"
      >
        <PaletteRow label="Outline" target="stroke" includeNone={false} onPick={pick} />
        <PaletteRow label="Fill" target="fill" includeNone onPick={pick} />
      </div>
    </>
  );
}

function PaletteRow({
  label,
  target,
  includeNone,
  onPick,
}: {
  label: string;
  target: Target;
  includeNone: boolean;
  onPick: (target: Target, color: string) => void;
}) {
  const colors = target === 'fill' ? FILL_PALETTE : PALETTE;
  return (
    <div className="flex items-center gap-1" data-testid={`${target}-palette`}>
      <span className="w-14 shrink-0 text-xs text-muted-foreground">{label}</span>
      {colors.map((color) => (
        <button
          key={color}
          type="button"
          title={color}
          className="h-5 w-5 rounded border border-black/10 hover:scale-110"
          style={{ backgroundColor: color }}
          onClick={() => onPick(target, color)}
        />
      ))}
      {includeNone && (
        <button
          type="button"
          title="No fill"
          className="h-5 w-5 rounded border border-black/10 bg-background"
          style={{
            backgroundImage:
              'linear-gradient(45deg, transparent 45%, #e03131 45%, #e03131 55%, transparent 55%)',
          }}
          onClick={() => onPick(target, 'transparent')}
        />
      )}
    </div>
  );
}
