# OIDC / Entra ID Authentication

This document describes how Mori authenticates users via OpenID Connect, targeting Microsoft **Entra ID** as the primary provider while remaining provider-agnostic.

## Principles

- Mori **never stores or handles passwords**. Authentication is fully delegated to the OIDC provider.
- The integration relies on **standard OIDC**, so any compliant provider (Entra ID, Auth0, Keycloak, …) works with configuration-only changes.
- Authorization (personal vs. shared board access) is still **enforced by Mori itself**, using the identity the provider asserts.

## Auth modes

The server selects an authentication strategy at startup (`MORI_AUTH_MODE`). Every mode resolves to the same internal `Principal { user_id, display_name }`:

| Mode | Use | Identity source |
|---|---|---|
| `oidc` | Production | Browser OIDC session cookie; bearer API tokens for non-browser clients |
| `dev` | Local dev, e2e, Playwright, CI | A fixed/synthetic dev user; optional per-request override via `X-Mori-Test-User` header or `?as=` query (**dev only**) |

- All modes feed **one identity boundary**: resolve → `(issuer, subject)` → internal user id → authorize. Domain and storage code depend only on the internal user id, never on OIDC types.
- **`dev` is disabled in production.** The server refuses to start with `MORI_AUTH_MODE=dev` when `MORI_ENV=production` (and logs a loud warning otherwise). For the strictest guarantee, dev auth can be compiled out behind a Cargo feature in release builds.
- Bearer API tokens are accepted in either mode and resolve to the same internal user.

This is what keeps testing easy: tests never need a real identity provider.

## Flow

Mori uses the **authorization code flow with PKCE**, with the Rust server as a confidential client:

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Mori server
    participant IdP as Entra ID

    B->>S: GET / (unauthenticated)
    S->>B: redirect to IdP authorize (+PKCE)
    B->>IdP: authenticate
    IdP->>B: redirect to /auth/callback?code=...
    B->>S: GET /auth/callback?code=...
    S->>IdP: token exchange (code + PKCE verifier)
    IdP->>S: id_token / access_token
    S->>S: validate tokens, create session
    S->>B: set session cookie, redirect to app
```

Notes:

- The authorization code is exchanged **server-side**, so the client secret never reaches the browser.
- PKCE is used even though we are a confidential client, as defense in depth.
- The server validates the `id_token` signature (JWKS), issuer, audience, and nonce.

## Session management

- After a successful login the server issues a **session cookie** (secure, `HttpOnly`, `SameSite=Lax`, signed with a server secret).
- The WebSocket upgrade validates this session; the connection is then bound to the authenticated user identity.
- Session secret comes from `MORI_SESSION_SECRET` and must be stable across restarts (store in a Secret) so cookies remain valid.
- Sessions carry the provider `issuer`/`subject`. On each authenticated request the server checks the internal user row exists; if it is missing (DB reset/restore) and the session has the identity, the row is **recreated lazily**. Older sessions without issuer/subject are rejected with `401`, forcing one fresh login.
- `GET /auth/login` starts the flow; `GET /auth/logout` clears the cookie (and is provider-agnostic — it does not yet perform RP-initiated logout at the IdP).

### Client behavior

- The SPA calls `GET /api/me` on load; it returns `{ id, displayName, authMode }` for the current session and lets the UI know whether it is running under `dev` or `oidc` auth.
- Any `401` from a `/api` request (or a WebSocket auth failure) makes the client navigate to `/auth/login`, so an expired session transparently returns the user through the provider. In `dev` mode the server never returns `401`.
- The app menu shows the signed-in display name and, in `oidc` mode, a **Sign out** item pointing at `/auth/logout`.

**Microsoft Entra ID note:** `end_session_endpoint` is discovered but not yet used; sign-out currently ends only the Mori session.

## Non-browser clients: API tokens (agents, scripts)

OIDC session cookies only work in a browser. Non-browser clients — notably the **MCP agent adapter** (see `../architecture/agent-integration.md`) and scripts — authenticate with a **user-scoped API token** (personal access token / PAT):

- Tokens are minted from an authenticated browser session (**menu → Agent token**, or `POST /api/tokens`). Management endpoints are **session-only**: an API token cannot mint or list other tokens, mint invites, accept invites, or create boards outside its scope.
- Format `mori_pat_<random>`; only a **SHA-256 hash** is stored. The plaintext is returned once, at creation. Listings show a short prefix.
- Optional controls: **board scope** (a token may touch only that board) and **expiry** (default 30 days; `expiresInDays: 0` means no expiry).
- Endpoints: `POST /api/tokens` `{ name?, boardId?, expiresInDays? }`, `GET /api/tokens`, `DELETE /api/tokens/:id`.
- The client presents the token as `Authorization: Bearer <token>` on HTTP requests and on the WebSocket upgrade. The server resolves it to the **same internal user id** the session would, then applies **identical access rules**; a board-scoped token is additionally checked against the requested board.
- Revocation is immediate for new requests (existing WebSocket sessions close when their connection ends; reconnects re-authenticate).
- Token usage updates `lastUsedAt`; actions are attributable to the token id + user for audit and rate-limiting.
- Tokens work in **both** `dev` and `oidc` modes, which keeps agent tooling testable.

> This is the single identity boundary OIDC and tokens share: "resolve bearer → internal user → authorize". OIDC is one resolver; tokens are another.

## Configuration

| Setting | Description |
|---|---|
| `MORI_OIDC_ISSUER_URL` | Provider issuer; used to derive the discovery URL (`<issuer>/.well-known/openid-configuration`) |
| `MORI_OIDC_WELL_KNOWN_URL` | Optional: full discovery URL, overrides deriving it from the issuer |
| `MORI_OIDC_CLIENT_ID` | Client ID from the IdP app registration |
| `MORI_OIDC_CLIENT_SECRET` | Client secret (confidential flow) |
| `MORI_OIDC_SCOPES` | Optional scopes (default `openid profile email`) |
| `MORI_PUBLIC_URL` | Public base URL; drives the callback/redirect URL (`<public>/auth/callback`) |
| `MORI_SESSION_SECRET` | Secret used to sign/validate the session cookie (required in OIDC mode) |
| `MORI_AUTH_MODE` | `oidc` (production) or `dev` (dev/test/CI). See Auth modes. |
| `MORI_ENV` | `production` guards against accidentally enabling dev auth |

**Entra ID specifics**

- Register an app registration with **Web** redirect URI `https://<host>/auth/callback`.
- The issuer URL is typically `https://login.microsoftonline.com/<tenant-id>/v2.0`.
- Claims of interest: `sub` (stable user id), `preferred_username` or `email`, `name`, and `oid` (Entra's object id — a good stable external identity to key users on).

## Local development

`MORI_PUBLIC_URL` determines the callback the server sends to the provider, so it must match the **origin the browser is actually using**, and that exact URL must be registered as a redirect URI:

| Setup | Browser origin | `MORI_PUBLIC_URL` | Registered redirect URI |
|---|---|---|---|
| Single origin (recommended) | `http://localhost:3000` | `http://localhost:3000` | `http://localhost:3000/auth/callback` |
| Vite dev server | `http://localhost:5173` | `http://localhost:5173` | `http://localhost:5173/auth/callback` |

- **Single origin:** `npm run build` in `client/`, then run the server on `:3000` and browse `http://localhost:3000`.
- **Vite dev:** run the server on `:3000` and `npm run dev` in `client/`. The Vite proxy forwards `/api`, `/auth`, and `/ws` to the server. (If `/auth` is not proxied, `/auth/login` falls through to Vite's SPA fallback and returns a blank `200` page.)
- Entra ID allows `http://localhost` redirect URIs during development (the localhost exception); production must use HTTPS.
- Rust does **not** load `.env` automatically. Export the variables in your shell (or use a tool like `direnv`); `.env-example` is a template only.

**Quick diagnostic:**

```sh
curl -i http://localhost:3000/auth/login
```

Expect a redirect (`303`) whose `location` points at your provider (e.g. `https://login.microsoftonline.com/.../oauth2/v2.0/authorize`). A `200` with `text/html` means the request never reached the auth route — you are hitting the client dev server or a stale server binary. Rebuild the server (`cd server && cargo run`) and, under Vite, make sure `/auth` is proxied.

## Mapping provider identity to Mori users

- Use a **stable, provider-scoped identifier** (Entra `oid`, or the OIDC `sub`) as the canonical external user key.
- On first login, lazily create an internal user record keyed by `(issuer, subject)`.
- Never rely on mutable fields (email/username) as the primary key — people change names/emails.

## Authorization model (personal-by-default)

Authentication proves *who* you are; authorization controls *what boards* you may access:

- A board has exactly one **owner**.
- The owner may add **collaborators** via invitation links.
- Access checks happen **server-side** on every board read/edit, using the authenticated identity.

Roles (initial):

| Role | Can view | Can edit | Can manage invitations |
|---|---|---|---|
| Owner | ✔ | ✔ | ✔ |
| Collaborator | ✔ | ✔ | ✘ |

The client is only ever told a user's own role on boards they can access; it must not be trusted to enforce anything.

## Invitation links

- An invitation is a **signed token** (HMAC-SHA256) encoding the board id, a role, the board's invitation epoch, and an explicit expiry (7 days). See ADR-0009.
- Only the owner can mint invitations (`POST /api/boards/:id/invites`).
- Accepting requires the recipient to be authenticated. The deep link `/invite/<token>` is handled by the SPA, which calls `POST /api/invites/accept { token }`; the server grants the collaboration and the client opens that board.
- **Revocation** is board-wide: `DELETE /api/boards/:id/invites` increments the board's invite epoch, invalidating all links minted before the bump. Existing collaborators keep access.
- The link must survive the OIDC round-trip: the login endpoint accepts a `returnTo` **local path**, stores it in the signed state cookie, and redirects there after the callback (validated to prevent open redirects).
- Configure `MORI_PUBLIC_URL` so generated links use the correct public origin; otherwise the server falls back to the request host (dev only).

## Testing & CI

Authentication must not make automated testing (unit, integration, e2e, Playwright, CI) hard. The design keeps tests identity-provider-free and deterministic:

- **Unit / integration:** server code depends on `Principal`, not OIDC. Tests construct principals directly and call domain/storage functions — no HTTP auth in the loop.
- **Dev auth for e2e / Playwright:** boot the server with `MORI_AUTH_MODE=dev` against a **fresh temp SQLite database**. The default dev user is fixed; tests can select a user per request via the `X-Mori-Test-User` header (or `?as=` query), so **multiple simulated users** can collaborate on one board — required for collaboration and presence tests. Test users are created lazily with issuer `dev`.
- **Playwright:** use the Playwright `webServer` config to launch the server (dev auth, temp DB) and the client. Give each browser **context** a distinct identity via `extraHTTPHeaders: { 'X-Mori-Test-User': 'alice' }`; open multiple contexts for multi-user scenarios. Reset the DB per run and prefer stable `data-testid` selectors.
- **CI/CD:** no network access to Entra. Pipelines run `cargo test`, client build/typecheck, `scripts/e2e.mjs`, and Playwright — all against the dev-auth server. Keep Playwright traces/screenshots as failure artifacts.
- **Auth-flow tests (separate suite):** the real OIDC redirect/callback/session-cookie flow and token validation are covered by a smaller suite running against a **local mock OIDC provider** (static JWKS + authorize/token endpoints), so the critical auth logic is tested without an external IdP.
- **Guardrails:** `X-Mori-Test-User` / `?as=` are honored **only** in `dev` mode; `oidc` mode ignores them. The production image runs `oidc`.

> See `../../deployment/ci-cd.md` for the full pipeline, command reference, and the committed workflow in `.github/workflows/ci.yml`.

## Session and scope decisions

- **Session lifetime:** the signed session cookie is issued with a 24-hour TTL (`SESSION_TTL_SECS`); there is no sliding refresh — re-login after expiry.
- **Scopes:** configurable via `MORI_OIDC_SCOPES` (default `openid profile email`).
- **Revocation:** resetting invite links increments the board invite epoch and revokes all outstanding links; existing collaborators keep access. Per-collaborator removal is not implemented yet and is a documented limitation.
