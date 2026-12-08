# ADR-0001: Client Technology — TypeScript SPA with Canvas 2D

- **Status:** Accepted
- **Date:** 2026-12-08

> **Update (ADR-0006):** UI *chrome* (toolbars, dialogs, panels) now uses React + Tailwind + shadcn/ui. The canvas renderer, board store, and WebSocket client remain vanilla TypeScript/imperative — this ADR's "avoid React for the hot path" intent still holds. See `adr-0006-ui-framework-react-shadcn.md`.

## Context

The Mori client must render an interactive collaborative canvas, speak a small custom WebSocket protocol, authenticate via OIDC, and ship inside a single container image alongside the Rust server.

## Decision

Build the client as a **TypeScript single-page application**:

- HTML `<canvas>` + Canvas 2D API for rendering, in the spirit of Excalidraw: a simple, keyboard-friendly board with **shortcut keys to select different shape tools**.
- Vite for dev and build.
- A lightweight UI layer (plain TypeScript or a minimal reactive framework such as Preact/SolidJS) rather than React + Redux.
- Direct `WebSocket` transport speaking the custom wire protocol (`../architecture/protocol.md`).

## Consequences

- Small bundle and simple real-time update path.
- Tight coupling between the client scene graph and the wire protocol (a feature: less translation).
- No dependency on a third-party whiteboard framework's object model.
- GPU-accelerated rendering (WebGL/WebGPU) deferred until profiling shows it is needed.

See `../architecture/client-technology.md` for the full rationale and alternatives considered.

## UX direction

The board is deliberately simple, modeled after Excalidraw: a blank canvas with a tool palette and **single-key (or modifier-key) shortcuts to switch drawing tools** (select, rectangle, ellipse, line, arrow, text — freehand is deferred to a later phase). Keyboard-first ergonomics keep the client usable without a heavy toolbar and reduce the amount of UI code to maintain.
