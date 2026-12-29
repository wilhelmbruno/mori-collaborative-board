# Architecture Decision Records (ADRs)

Design decisions are logged here as lightweight ADRs, each in its own file. New ADRs should follow the format used in `adr-0001-*`.

## Index

| # | Title | Status |
|---|---|---|
| 0001 | [Client Technology — TypeScript SPA with Canvas 2D](adr-0001-client-technology.md) | Accepted |
| 0002 | [Data Layer — PostgreSQL via a Storage Adapter](adr-0002-data-layer.md) | Accepted |
| 0003 | [Wire Protocol — JSON over WebSocket](adr-0003-wire-protocol.md) | Accepted |
| 0004 | [Build Kickoff — Vertical Slice First](adr-0004-build-kickoff.md) | Accepted |
| 0005 | [Agent Integration via an MCP Adapter](adr-0005-agent-integration.md) | Accepted |
| 0006 | [React + Tailwind + shadcn/ui for UI Chrome](adr-0006-ui-framework-react-shadcn.md) | Accepted |
| 0007 | [Live Presence and Cursors via Ephemeral Fanout](adr-0007-presence-cursors.md) | Accepted |
| 0008 | [Testing-Friendly Authentication (Auth Modes + Identity Boundary)](adr-0008-testing-friendly-auth.md) | Accepted |
| 0009 | [Invitation Links as Signed, Expiring Capabilities](adr-0009-invite-links.md) | Accepted |
| 0010 | [Client-Side, Per-User Undo and Redo History](adr-0010-undo-history.md) | Accepted |
| 0011 | [Connector Anchoring](adr-0011-connector-anchoring.md) | Accepted |
| 0012 | [Atomic Edit Batches, Attribution, and Agent Throttling](adr-0012-batched-edits-audit-throttling.md) | Accepted |
| 0013 | [CI/CD and GitOps Delivery Model](adr-0013-delivery-model.md) | Accepted |

## Format

Each ADR records, at minimum:

- **Status** (Proposed / Accepted / Rejected / Superseded)
- **Context** — the forces and constraints in play
- **Decision** — what we chose
- **Consequences** — the resulting tradeoffs

Once accepted, update the Status field and, where relevant, the doc it belongs to.
