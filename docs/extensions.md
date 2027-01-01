# Extensions (customer branches)

Mori is designed so a fork or customer branch can add menu items, tools, a
stylesheet, and a different color palette **without editing the core editor**.
That keeps `git pull`/`git rebase` from `main` boring: upstream changes land in
core files, customer changes land in one directory.

## The rule

All customer code goes in:

```
client/src/extensions/plugins/
```

Everything else is core. If a change cannot be expressed through the extension
API below, prefer upstreaming a new hook rather than patching core files.

## How discovery works

`client/src/extensions/registry.ts` uses Vite's `import.meta.glob` to load:

- every `*.ts` / `*.tsx` module in `plugins/` that default-exports a
  `defineExtension(...)` object;
- every plain `*.css` file in `plugins/`, as a global stylesheet.

Adding a file is enough. No import, route, or build configuration needs to
change. Modules are sorted by extension `id`, so ordering is deterministic.

> Files ending in `.example` are ignored. The repository ships
> [`example.tsx.example`](../client/src/extensions/plugins/example.tsx.example)
> and [`example.css.example`](../client/src/extensions/plugins/example.css.example)
> as templates — copy and rename them to activate.

## API

The public surface lives in
[`client/src/extensions/api.ts`](../client/src/extensions/api.ts). Import it with
a relative path from a plugin (`../api`).

```ts
import { defineExtension } from '../api';

export default defineExtension({
  id: 'acme',
  menuItems: [],
  tools: [],
  palette: {},
});
```

`EXTENSION_API_VERSION` is exported and will be bumped if the surface changes in
a breaking way.

### Menu items

```tsx
import { Sparkles } from 'lucide-react';
import { defineExtension } from '../api';

export default defineExtension({
  id: 'acme',
  menuItems: [
    {
      id: 'acme-help',
      label: 'Acme help',
      icon: <Sparkles className="h-4 w-4" />,
      shortcut: '⌘K', // display-only hint
      onSelect: () => window.open('https://example.com/help', '_blank', 'noopener'),
    },
  ],
});
```

- Items render below the built-in app menu entries.
- `icon` is optional and may be any React node.
- `shortcut` is a hint only; it does not register a keybinding.
- `onSelect` is a normal callback. A menu item does **not** receive the canvas;
  use a custom tool if you need board access.

### Color palette

```ts
export default defineExtension({
  id: 'acme-brand',
  palette: {
    outline: ['#1e1e1e', '#e03131', '#1971c2', '#2f9e44'],
    fill: ['#e9ecef', '#ffc9c9', '#a5d8ff', '#b2f2bb'],
  },
});
```

- `outline` replaces the outline swatches; `fill` replaces the fill swatches.
- Keep fill colors light: labels are always drawn in black.
- If several extensions override the palette, the last one in extension-`id`
  order wins for each list. Put palette overrides in one extension when possible.

### Stylesheet

Drop `acme.css` in `plugins/`:

```css
:root {
  --mori-acme-accent: #7048e8;
}
```

Plain `.css` is applied globally. CSS-module class maps are not exposed by the
loader, so use plain CSS in this folder.

**Board font.** Drawing text is painted on a `<canvas>`, so no selector can
style it. Set the `--mori-drawing-font` custom property to a CSS family list
instead:

```css
:root {
  --mori-drawing-font: 'Acme Sans', sans-serif;
}
```

- The renderer, the inline text editor, and the draw.io export all use the
  resolved family; leaving the property unset keeps the bundled **Comic Relief**.
- To ship a typeface, add an `@font-face` rule in the same stylesheet and bundle
  the `.woff2` next to it (Vite fingerprints the URL). Do not reference a CDN —
  the image must work without external network access.
- The stored board JSON keeps the logical default (`"Comic Relief"`), so the
  override is a view/branding concern and stays reversible. Elements with an
  explicit per-element family still win. Documents saved by earlier releases
  (`"Patrick Hand"`) follow the current default.
- The value is read once at startup; rebuild the client after changing it.

See `client/src/extensions/plugins/example.css.example` for a copyable example.

### Custom tools

A tool gets a toolbar button, hotkey, cursor, and pointer hooks. While active,
the canvas delegates gestures to it. Extension tools are also listed in the
in-app **Shortcuts** dialog, next to the built-ins.

```tsx
import { Stamp } from 'lucide-react';
import { defineExtension } from '../api';
import type { Text } from '../../model/board';

export default defineExtension({
  id: 'acme-tools',
  tools: [
    {
      id: 'stamp',
      label: 'Stamp',
      key: 's',
      icon: Stamp,
      cursor: 'copy',
      onPointerDown(context, event) {
        const element: Text = {
          id: context.newId(),
          type: 'text',
          x: event.point.x,
          y: event.point.y,
          text: '★',
          fontSize: 32,
          horizontalAlign: 'left',
          verticalAlign: 'top',
        };
        context.upsert(element);
        context.setTool('select');
      },
    },
  ],
});
```

Rules and behavior:

- Tool ids must not collide with built-ins (`select`, `hand`, `rectangle`,
  `ellipse`, `line`, `arrow`, `text`, `eraser`). Built-ins win; duplicate
  extension ids are ignored after the first one. Keep menu-item ids unique too.
- Only primary-button gestures are forwarded to custom tools; right-click,
  double-click, and the built-in editing shortcuts remain core behavior.
- Hotkeys follow the built-in convention: one printable key, ignored while
  typing in an input/textarea.
- Pointer coordinates are already in board space and account for panning.
- `onPointerMove` runs only while the pointer button is held.
- `drawOverlay(ctx)` is called on every render while the tool is active. The
  context is translated to board coordinates. Do not call `requestRender()` from
  inside `drawOverlay` (use it from pointer hooks after changing state).
- Use `context.upsert(...)` / `context.remove(...)` so changes are persisted and
  broadcast through the same authoritative edit path as human edits.
- Use `context.getBoard()` for a read-only board snapshot.
- `context.editLabel(id)` opens the inline label editor for a shape or
  connector — handy right after creating something, so the user can type
  immediately instead of double-clicking.
- `context.themeFill(color)` / `context.themeStroke(color)` return the
  theme-corrected colors Mori would use, so a custom overlay or shape looks right
  on the dark canvas too.
- `event.point` is already converted from screen to board space (pan and zoom
  applied), so use it directly as board coordinates. Overlays draw in board
  space under the zoomed canvas transform — no manual `1/zoom` scaling is needed.

### Elements with a custom look

The `stamp` above is built from standard elements. When a tool needs a look that
core does not have, tag the element with `meta` and teach the extension to paint
it:

1. Set `meta.extension` to your extension's `id` when you create the element.
   `meta` is an opaque JSON object the server persists verbatim (see
   `board-format.md`), so the tag survives reloads, undo/redo and copy/paste.
2. Implement `drawShape(ctx, element, context)` on the extension. It is called
   for every rectangle/ellipse carrying `meta.extension` = your id; return `true`
   to replace Mori's default fill and outline. The label, selection box and
   resize handles are still drawn by Mori.

```tsx
import { StickyNote } from 'lucide-react';
import { defineExtension } from '../api';
import type { Rectangle } from '../../model/board';

export default defineExtension({
  id: 'acme-notes',
  tools: [
    {
      id: 'note',
      label: 'Note',
      key: 'n',
      icon: StickyNote,
      onPointerUp(context, event) {
        const note: Rectangle = {
          id: context.newId(),
          type: 'rectangle',
          x: event.point.x,
          y: event.point.y,
          width: 200,
          height: 150,
          fill: { color: '#fff3bf', opacity: 1 },
          meta: { extension: 'acme-notes' },
        };
        context.upsert(note);
        context.editLabel(note.id);
      },
    },
  ],
  drawShape(ctx, element, context) {
    if (element.type !== 'rectangle') return false;
    ctx.fillStyle = context.themeFill(element.fill?.color ?? '#fff3bf');
    ctx.fillRect(element.x, element.y, element.width, element.height);
    return true;
  },
});
```

Working examples ship in the repository:

- [`postit.ts`](../client/src/extensions/plugins/postit.ts) — a post-it note tool
  with a folded corner that opens its editor on drop.
- [`database.ts`](../client/src/extensions/plugins/database.ts) — a **Database**
  tool (hotkey `d`) that paints a stylized barrel/cylinder and uses Mori’s
  ordinary shape label for optional text.

- An extension renderer that throws falls back to the default body (and logs to
  the console), so a broken plugin cannot blank the board.
- **`meta` needs a server that knows the field** (Mori 0.4 and later). Deploy the
  server before shipping a plugin that relies on it: an older server treats
  `meta` as an unknown field and drops it silently, so the element loses its
  custom look as soon as the server echoes your edit back. Same server-first rule
  as the other additive element fields.
- An element whose `meta` was lost cannot be recognised afterwards — the tag is
  the only thing that says "this is a note". Recreate such elements (or restore
  the tag with `update_element`).
- PNG export renders through the same canvas code, so custom shapes appear in
  the image. The **draw.io** export maps element types to draw.io shapes and does
  not know about extension looks — a custom rectangle exports as a plain
  rectangle.

## Customer branch workflow

1. Branch from `main`:
   ```sh
   git checkout -b customer/acme main
   ```
2. Add one or more files under `client/src/extensions/plugins/` (and optional
   `.css` files).
3. Build and test:
   ```sh
   cd client
   npm run typecheck
   npm run build
   npm run e2e
   ```
4. Commit. Keep core files untouched.
5. Later, pull upstream:
   ```sh
   git fetch origin
   git rebase origin/main   # or merge
   ```

Because upstream never edits your plugin files, conflicts are normally limited
to cases where you deliberately modified core. If you must patch core, keep the
patch small and isolated (and consider upstreaming the missing hook).

If a plugin needs a new npm package, update `client/package.json` and the
lockfile in a separate commit; upstream may also touch those files, so expect an
occasional conflict there.

## Limitations

- Extensions are **client-side only**. There are no server hooks, new routes, or
  protocol messages.
- The API intentionally exposes a narrow board surface; it is not a way to
  replace the renderer or editor wholesale.
- Menu items are actions, not new dialogs/pages. A plugin can open its own UI,
  but Mori does not provide a dialog host for extensions yet.
- Tool overlays draw in board coordinates under the zoomed canvas transform, so
  no scale factor or manual `1/zoom` correction is needed.

## Validating extensions

There is no separate plugin test harness yet. A plugin is type-checked and
bundled with the client:

```sh
cd client
npm run typecheck
npm run build
```

If you add a plugin that changes behavior, add Playwright coverage in
`client/e2e/` (or keep your customer-specific tests in a separate file so they
do not conflict with upstream tests). `client/e2e/postit.spec.ts` is a worked
example: it drives a plugin tool end to end, including a pixel check of the
custom shape.
