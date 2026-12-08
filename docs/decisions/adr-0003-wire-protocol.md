# ADR-0003: Wire Protocol — JSON over WebSocket with Binary Frame Wrapper

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Mori needs a real-time, bidirectional channel between browser and server for collaborative editing. The protocol is a core product constraint: it must remain small, fast, and well-versioned. We considered JSON, gRPC, and various binary schemas.

## Decision

- Use **WebSocket** as the transport, carrying length-prefixed, versioned **frames**.
- Encode message payloads as **JSON** by default. The outer frame's `msg_type`/`flags` discriminator reserves a path for point-heavy objects (freehand strokes, deferred to a later phase) to opt into a compact flat numeric-pair encoding without leaving JSON behind.
- Do **not** adopt gRPC: it is request/response-oriented over HTTP/2, gRPC-Web lacks native bidirectional streaming, and its typed codegen is more than a tiny, inspectable board protocol needs.
- Structure the outer frame with a `msg_type`/`flags` discriminator so a per-type binary encoding can be introduced later without redesigning the protocol.

## Consequences

- Fast, browser-native development (native JSON, easy DevTools inspection).
- A tight, versionable binary envelope that keeps per-message overhead low.
- A clean migration path to binary payloads where profiling shows they pay off.
- No dependency on a protobuf toolchain or gRPC proxy for the browser.

See `../architecture/protocol.md` for the framing, message types, ordering, and compactness details.
