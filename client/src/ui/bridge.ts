/**
 * Bridge between the imperative world (canvas / socket in `main.tsx`) and the
 * React UI. Lets the canvas request a modal (e.g. text entry) via a Promise that
 * the React dialog resolves.
 */

type TextResolver = (value: string | null) => void;

let resolver: TextResolver | null = null;
let opener: ((initial: string) => void) | null = null;

/** Called once by the React UI to expose its text dialog. */
export function registerTextDialog(fn: (initial: string) => void): void {
  opener = fn;
}

/** Ask the user for a string; resolves with the text or null if cancelled. */
export function promptForText(initial = ''): Promise<string | null> {
  return new Promise((resolve) => {
    resolver = resolve;
    opener?.(initial);
  });
}

/** Called by the React dialog to settle the pending prompt. */
export function resolveText(value: string | null): void {
  const pending = resolver;
  resolver = null;
  pending?.(value);
}

/* ---- Color context menu ---- */

export interface ColorMenuPosition {
  x: number;
  y: number;
}

export interface ColorChoice {
  target: 'stroke' | 'fill';
  color: string;
}

let colorOpener: ((position: ColorMenuPosition) => void) | null = null;
let colorResolver: ((choice: ColorChoice | null) => void) | null = null;

/** Called once by the React UI to expose its color menu. */
export function registerColorMenu(opener: (position: ColorMenuPosition) => void): void {
  colorOpener = opener;
}

/** Open the color menu at a screen position; resolves with the choice or null. */
export function openColorMenu(position: ColorMenuPosition): Promise<ColorChoice | null> {
  return new Promise((resolve) => {
    colorResolver = resolve;
    colorOpener?.(position);
  });
}

/** Called by the React menu to settle the pending color request. */
export function resolveColorMenu(choice: ColorChoice | null): void {
  const pending = colorResolver;
  colorResolver = null;
  pending?.(choice);
}
