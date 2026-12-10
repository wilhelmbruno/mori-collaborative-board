import { useEffect, useState } from 'react';

import { DEFAULT_FILL_PALETTE, DEFAULT_OUTLINE_PALETTE } from '@/palette';
import { paletteOverride } from '@/extensions/registry';
import {
  CANVAS_BACKGROUND,
  transformFill,
  transformStroke,
  type CanvasTheme,
} from '@/theme/colors';
import { registerColorMenu, resolveColorMenu, type ColorMenuPosition } from './bridge';

const override = paletteOverride();
const PALETTE = override.outline ?? DEFAULT_OUTLINE_PALETTE;
const FILL_PALETTE = override.fill ?? DEFAULT_FILL_PALETTE;

type Target = 'stroke' | 'fill';

/**
 * A right-click color palette shown at the pointer. Rendered by React (UI
 * chrome) and driven through the `bridge` module by the imperative canvas.
 */
export function ColorMenu({ canvasTheme }: { canvasTheme: CanvasTheme }) {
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
        <PaletteRow
          label="Outline"
          target="stroke"
          includeNone={false}
          theme={canvasTheme}
          onPick={pick}
        />
        <PaletteRow
          label="Fill"
          target="fill"
          includeNone
          theme={canvasTheme}
          onPick={pick}
        />
      </div>
    </>
  );
}

function PaletteRow({
  label,
  target,
  includeNone,
  theme,
  onPick,
}: {
  label: string;
  target: Target;
  includeNone: boolean;
  theme: CanvasTheme;
  onPick: (target: Target, color: string) => void;
}) {
  const colors = target === 'fill' ? FILL_PALETTE : PALETTE;
  return (
    <div className="flex items-center gap-1" data-testid={`${target}-palette`}>
      <span className="w-14 shrink-0 text-xs text-muted-foreground">{label}</span>
      {colors.map((color) => {
        const display =
          target === 'fill' ? transformFill(color, theme) : transformStroke(color, theme);
        return (
          <button
            key={color}
            type="button"
            title={display}
            className="h-5 w-5 rounded border border-black/10 hover:scale-110"
            style={{
              backgroundColor: display,
              borderColor: theme === 'dark' ? 'rgba(255,255,255,0.2)' : undefined,
            }}
            onClick={() => onPick(target, color)}
          />
        );
      })}
      {includeNone && (
        <button
          type="button"
          title="No fill"
          className="h-5 w-5 rounded border border-black/10 bg-background"
          style={{
            backgroundColor: CANVAS_BACKGROUND[theme],
            borderColor: theme === 'dark' ? 'rgba(255,255,255,0.2)' : undefined,
            backgroundImage:
              'linear-gradient(45deg, transparent 45%, #e03131 45%, #e03131 55%, transparent 55%)',
          }}
          onClick={() => onPick(target, 'transparent')}
        />
      )}
    </div>
  );
}
