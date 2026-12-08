/**
 * Bridge between the imperative canvas and the React UI. The canvas requests a
 * modal (currently the color context menu) via a Promise that React settles.
 */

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
