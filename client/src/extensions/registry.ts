/**
 * Automatic extension discovery.
 *
 * Every module in `src/extensions/plugins/` that default-exports a
 * `defineExtension(...)` object is loaded at build time. Adding a plugin file is
 * the only change a customer branch needs to make; no core file has to change.
 *
 * Plain `.css` files in the same directory are imported for their global side
 * effects, so a stylesheet can be dropped in without touching TypeScript.
 */

import type {
  MenuItemExtension,
  MoriExtension,
  PaletteOverride,
  ToolExtension,
} from './api';

interface PluginModule {
  default?: MoriExtension;
}

const modules = import.meta.glob<PluginModule>('./plugins/**/*.{ts,tsx}', { eager: true });

// Global stylesheets placed next to plugins. Use plain `.css` (not CSS modules)
// for app-wide overrides.
void import.meta.glob('./plugins/**/*.css', { eager: true });

/**
 * Loaded extensions, sorted by id so ordering is deterministic across builds:
 * menu items appear in that order, and later palette overrides win.
 */
export const extensions: MoriExtension[] = Object.values(modules)
  .map((module) => module.default)
  .filter((extension): extension is MoriExtension => extension !== undefined)
  .sort((a, b) => a.id.localeCompare(b.id));

/** Menu items contributed by extensions, in extension/id order. */
export const menuItems: MenuItemExtension[] = extensions.flatMap(
  (extension) => extension.menuItems ?? [],
);

/** Custom tools contributed by extensions. */
export const toolExtensions: ToolExtension[] = extensions.flatMap(
  (extension) => extension.tools ?? [],
);

/** Find a custom tool implementation by id. */
export function getToolExtension(id: string): ToolExtension | undefined {
  return toolExtensions.find((tool) => tool.id === id);
}

/** Find a loaded extension by id (used for element renderers). */
export function getExtension(id: string): MoriExtension | undefined {
  return extensions.find((extension) => extension.id === id);
}

/**
 * Resolve palette overrides. When several extensions provide a palette, the
 * last one in id order wins for each list.
 */
export function paletteOverride(): PaletteOverride {
  let outline: string[] | undefined;
  let fill: string[] | undefined;
  for (const extension of extensions) {
    if (extension.palette?.outline?.length) outline = extension.palette.outline;
    if (extension.palette?.fill?.length) fill = extension.palette.fill;
  }
  return { outline, fill };
}
