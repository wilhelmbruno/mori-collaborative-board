/**
 * Drawing text font resolution.
 *
 * The bundled default is **Comic Relief** (self-hosted via
 * `@fontsource/comic-relief`, loaded in `main.tsx`). A customer stylesheet can
 * rebrand the board font by setting the `--mori-drawing-font` custom property to
 * any CSS family list — no core code has to change. See
 * `extensions/plugins/example.css.example` and `docs/extensions.md`.
 *
 * Stored documents keep the logical default (`DRAWING_FONT`), so the board file
 * stays canonical in the same way stored colors do: the family is resolved when
 * rendering and when exporting.
 */
export const DRAWING_FONT = 'Comic Relief';

/** CSS custom property that overrides the drawing font family. */
export const DRAWING_FONT_VARIABLE = '--mori-drawing-font';

/**
 * Families earlier releases wrote for their default text. Documents that still
 * carry these are drawn with the current default instead of an unavailable face.
 */
const LEGACY_DRAWING_FONTS = new Set(['Patrick Hand', 'sans-serif']);

let resolved: string | null = null;

/**
 * The effective drawing font, as a CSS family list ready for `ctx.font` and
 * inline styles (e.g. `'Inter', system-ui, sans-serif`).
 *
 * Read once per session: stylesheets are fixed in the bundle, so there is no
 * scenario where the value changes while the app runs.
 */
export function drawingFont(): string {
  if (resolved !== null) return resolved;
  let value = '';
  try {
    value = getComputedStyle(document.documentElement)
      .getPropertyValue(DRAWING_FONT_VARIABLE)
      .trim();
  } catch {
    /* no DOM available (tooling/tests); fall back to the bundled font */
  }
  resolved = value || `"${DRAWING_FONT}"`;
  return resolved;
}

/**
 * Map a stored element family to the family to render/export.
 *
 * Elements that use the logical default (or a legacy default such as
 * `sans-serif` / `Patrick Hand`) follow the customer override; an explicit
 * per-element family still wins.
 */
export function resolveDrawingFont(family: string | undefined): string {
  if (!family || family === DRAWING_FONT || LEGACY_DRAWING_FONTS.has(family)) {
    return drawingFont();
  }
  // An explicit list (or an already quoted name) is used verbatim; a bare
  // multi-word face name is quoted so it survives the CSS font shorthand.
  if (family.includes(',') || /['"]/.test(family)) return family;
  return /\s/.test(family) ? `"${family}"` : family;
}
