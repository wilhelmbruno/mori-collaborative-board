/**
 * Canvas appearance is a render-time transform over the stored (light-mode)
 * board colors. The document keeps canonical colors; dark canvas derives dark
 * fills and light strokes/text so exports and collaborators stay predictable.
 */

export type CanvasTheme = 'light' | 'dark';

export const CANVAS_BACKGROUND: Record<CanvasTheme, string> = {
  light: '#ffffff',
  dark: '#18181b',
};

export const TEXT_COLOR: Record<CanvasTheme, string> = {
  light: '#1e1e1e',
  dark: '#f4f4f5',
};

export const SELECTION_COLOR: Record<CanvasTheme, string> = {
  light: '#3b82f6',
  dark: '#60a5fa',
};

export const SELECTION_FILL: Record<CanvasTheme, string> = {
  light: 'rgba(59, 130, 246, 0.08)',
  dark: 'rgba(96, 165, 250, 0.14)',
};

export const HANDLE_FILL: Record<CanvasTheme, string> = {
  light: '#ffffff',
  dark: '#27272a',
};

export const PREVIEW_STROKE: Record<CanvasTheme, string> = {
  light: '#9aa0a6',
  dark: '#a1a1aa',
};

/** Grid line color (drawn behind elements, in board space). */
export const GRID_COLOR: Record<CanvasTheme, string> = {
  light: '#e5e7eb',
  dark: '#2f2f35',
};

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function parseHex(color: string): Rgba | null {
  const value = color.trim();
  if (!value.startsWith('#')) return null;
  const hex = value.slice(1);
  if (hex.length !== 3 && hex.length !== 4 && hex.length !== 6 && hex.length !== 8) {
    return null;
  }
  const expand = (part: string) => (part.length === 1 ? part + part : part);
  const parts =
    hex.length <= 4
      ? [
          expand(hex[0] ?? ''),
          expand(hex[1] ?? ''),
          expand(hex[2] ?? ''),
          hex.length === 4 ? expand(hex[3] ?? '') : 'ff',
        ]
      : [
          hex.slice(0, 2),
          hex.slice(2, 4),
          hex.slice(4, 6),
          hex.length === 8 ? hex.slice(6, 8) : 'ff',
        ];
  const [r, g, b, a] = parts.map((part) => Number.parseInt(part, 16));
  if (r === undefined || g === undefined || b === undefined || a === undefined) {
    return null;
  }
  if ([r, g, b, a].some((channel) => Number.isNaN(channel))) return null;
  return { r, g, b, a: a / 255 };
}

function rgbToHsl({ r, g, b }: Rgba): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  switch (max) {
    case rn:
      h = (gn - bn) / d + (gn < bn ? 6 : 0);
      break;
    case gn:
      h = (bn - rn) / d + 2;
      break;
    default:
      h = (rn - gn) / d + 4;
      break;
  }
  return { h: h / 6, s, l };
}

function hslToRgb({ h, s, l }: Hsl): { r: number; g: number; b: number } {
  if (s === 0) {
    const value = Math.round(l * 255);
    return { r: value, g: value, b: value };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return {
    r: Math.round(hue(h + 1 / 3) * 255),
    g: Math.round(hue(h) * 255),
    b: Math.round(hue(h - 1 / 3) * 255),
  };
}

function toHex(rgb: { r: number; g: number; b: number }, alpha: number): string {
  const channel = (value: number) =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, '0');
  const base = `#${channel(rgb.r)}${channel(rgb.g)}${channel(rgb.b)}`;
  return alpha >= 0.999 ? base : `${base}${channel(alpha * 255)}`;
}

/** Darken light fills so shapes sit naturally on a dark paper surface. */
export function transformFill(color: string, theme: CanvasTheme): string {
  if (theme === 'light' || color === 'transparent' || color === 'none') return color;
  const rgba = parseHex(color);
  if (!rgba) return color;
  const hsl = rgbToHsl(rgba);
  if (hsl.l <= 0.55) return color;
  return toHex(hslToRgb({ h: hsl.h, s: Math.min(0.55, hsl.s), l: 0.27 }), rgba.a);
}

/** Lighten dark strokes/text so they remain visible on the dark canvas. */
export function transformStroke(color: string, theme: CanvasTheme): string {
  if (theme === 'light' || color === 'transparent' || color === 'none') return color;
  const rgba = parseHex(color);
  if (!rgba) return color;
  const hsl = rgbToHsl(rgba);
  if (hsl.l < 0.2) {
    return toHex(hslToRgb({ h: hsl.h, s: Math.min(hsl.s, 0.25), l: 0.9 }), rgba.a);
  }
  if (hsl.l < 0.7) {
    return toHex(hslToRgb({ h: hsl.h, s: hsl.s, l: 0.7 }), rgba.a);
  }
  return color;
}
