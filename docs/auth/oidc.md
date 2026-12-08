# OIDC / Entra ID Authentication

This document describes how Mori authenticates users via OpenID Connect, targeting Microsoft **Entra ID** as the primary provider while remaining provider-agnostic.

## Principles

- Mori **never stores or handles passwords**. Authentication is fully delegated to the OIDC provider.
- The integration relies on **standard OIDC**, so any compliant provider (Entra ID, Auth0, Keycloak, …) works with configuration-only changes.
- Authorization (personal vs. shared board access) is still **enforced by Mori itself**, using the identity the provider asserts.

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

## Non-browser clients: API tokens (agents, scripts)

OIDC session cookies only work in a browser. Non-browser clients — notably the **MCP agent adapter** (see `../architecture/agent-integration.md`) and scripts — authenticate with a **user-scoped API token** (personal access token / PAT):

- The user generates a token from an authenticated web settings page. Tokens are prefixed, **hashed at rest**, **revocable**, and optionally **expiring** and/or **board-scoped**.
- The client presents the token (e.g. `Authorization: Bearer <token>`) on HTTP requests and on the WebSocket upgrade.
- The server resolves the token to the **same internal user id** the OIDC session would, then applies **identical access rules**. A token never grants more access than the user has.
- Agent/token actions are attributable (token id + user) for audit and rate-limiting.

> This is the single identity boundary OIDC and tokens share: "resolve bearer → internal user → authorize". OIDC is one resolver; tokens are another.

## Configuration

| Setting | Description |
|---|---|
| `MORI_OIDC_ISSUER_URL` | Provider issuer; used for OIDC discovery (`/.well-known/openid-configuration`) |
| `MORI_OIDC_CLIENT_ID` | Client ID from the IdP app registration |
| `MORI_OIDC_CLIENT_SECRET` | Client secret (confidential flow) |
| `MORI_PUBLIC_URL` | Public base URL; drives the callback/redirect URL |

**Entra ID specifics**

- Register an app registration with **Web** redirect URI `https://<host>/auth/callback`.
- The issuer URL is typically `https://login.microsoftonline.com/<tenant-id>/v2.0`.
- Claims of interest: `sub` (stable user id), `preferred_username` or `email`, `name`, and `oid` (Entra's object id — a good stable external identity to key users on).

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

- An invitation is a **signed token** (HMAC) encoding the board id and a role, with an explicit expiry.
- Only the owner (or a future "manage" role) can mint invitations.
- Accepting an invitation requires the recipient to be authenticated (OIDC), at which point the server grants the collaboration.
- Invitations are single-purpose and revocable; document revocation when the collaboration UI is designed.

## Open questions

- Token/session refresh policy (how long a session lives, idle timeout).
- Whether to use OIDC scopes (`openid profile email`) beyond the minimum.
- Revocation UX for invitations and collaborators.
