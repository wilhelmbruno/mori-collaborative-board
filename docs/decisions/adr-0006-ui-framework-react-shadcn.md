# ADR-0006: React + Tailwind + shadcn/ui for UI Chrome

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

We want nicer, accessible UI chrome — proper modal dialogs (replacing `window.prompt`), toolbars, and eventually settings/panels. **shadcn/ui** is a strong fit for that: it is a set of accessible, composable components built on **Radix UI** primitives and styled with **Tailwind CSS**.

The catch: shadcn/ui is **React-only**, and Tailwind comes with it. This conflicts with the spirit of ADR-0001 ("plain TypeScript / Preact / SolidJS, not a full React stack"), which aimed at a small bundle and a simple real-time path.

## Decision

Adopt **React + Tailwind CSS + shadcn/ui for UI chrome only**, using a hybrid boundary:

- **UI chrome** (toolbar, dialogs, panels, settings) → **React + shadcn/ui + Tailwind**.
- **The drawing surface and real-time path** (canvas renderer, board store, WebSocket client) → stay **vanilla TypeScript, imperative**.

The two worlds meet at a thin bridge:

- React components receive the imperative `ToolController` and render the toolbar from it.
- The canvas requests modals (e.g. text entry) through a small **promise-based dialog bridge** (`ui/bridge.ts`): the canvas awaits a `Promise<string | null>` that a React `<Dialog>` settles. No global state library is needed.

## Reconciling with ADR-0001

ADR-0001's "avoid React+Redux" rationale was about the **rendering/data path** (don't put per-frame canvas work or the hot edit loop behind React). That goal is preserved: the canvas stays imperative and React never re-renders during drawing. React is confined to low-frequency chrome. This ADR narrows ADR-0001's scope rather than reversing it.

## Consequences

- **Better UX**: accessible, keyboard-friendly, themeable dialogs and controls via Radix + shadcn.
- **Bundle growth**: React + Radix + Tailwind moved the client bundle to ~73 kB gzip (from a few kB). Acceptable for chrome at the current scale; the canvas hot path is unaffected. Code-splitting heavyweight chrome later if needed.
- **Two paradigms coexist** with a clear boundary: prefer shadcn components for new UI; keep canvas/board/socket code vanilla.
- **Build tooling**: Vite gains `@vitejs/plugin-react`; Tailwind + PostCSS added; `@/*` path alias configured (`tsconfig` + `vite`), with `components.json` so the `shadcn` CLI can add more components later.
- Copies of shadcn components live under `src/components/ui/` (shadcn's model is "own the source", not a runtime dependency).

See `../architecture/client-technology.md` for how this fits the client architecture.
