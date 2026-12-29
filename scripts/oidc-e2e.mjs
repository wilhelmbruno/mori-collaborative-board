// End-to-end test for the OIDC login flow using a local mock identity provider.
//
// Starts a mock IdP (discovery + authorize + token + JWKS) and the Mori server
// in `oidc` mode, then drives login -> authorize -> callback -> session -> API.
// No external IdP or network access is required.
//
// Run from the repo root (build the server binary and client first):
//   node scripts/oidc-e2e.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { runMigrations } from './lib/migrate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const binary = join(repoRoot, 'server', 'target', 'debug', 'mori-server');
const staticDir = join(repoRoot, 'client', 'dist');

const IDP_PORT = 4199;
const MORI_PORT = 4198;
const ISSUER = `http://127.0.0.1:${IDP_PORT}`;
const MORI = `http://127.0.0.1:${MORI_PORT}`;
const CLIENT_ID = 'test-client';
const CLIENT_SECRET = 'test-secret';

const b64u = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' }] };

const codes = new Map();

function signJwt(claims) {
  const header = { alg: 'RS256', typ: 'JWT', kid: KID };
  const signingInput = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${b64u(signature)}`;
}

function startIdp() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, ISSUER);

    if (url.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        }),
      );
      return;
    }

    if (url.pathname === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(jwks));
      return;
    }

    if (url.pathname === '/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state') ?? '';
      const nonce = url.searchParams.get('nonce') ?? '';
      const challenge = url.searchParams.get('code_challenge') ?? '';
      const clientId = url.searchParams.get('client_id') ?? CLIENT_ID;
      if (!redirectUri) {
        res.writeHead(400);
        res.end('missing redirect_uri');
        return;
      }
      const code = crypto.randomUUID();
      codes.set(code, { nonce, challenge, redirectUri, clientId });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('state', state);
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }

    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        const code = form.get('code');
        const entry = code ? codes.get(code) : undefined;
        if (!entry || form.get('client_secret') !== CLIENT_SECRET) {
          res.writeHead(400);
          res.end('invalid code or client');
          return;
        }
        codes.delete(code);

        const verifier = form.get('code_verifier') ?? '';
        const expected = b64u(crypto.createHash('sha256').update(verifier).digest());
        if (entry.challenge && entry.challenge !== expected) {
          res.writeHead(400);
          res.end('pkce mismatch');
          return;
        }

        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: ISSUER,
          aud: entry.clientId,
          sub: 'user-1',
          name: 'Alice',
          nonce: entry.nonce,
          iat: now,
          exp: now + 3600,
        };
        const id_token = signJwt(claims);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ access_token: 'access', token_type: 'Bearer', expires_in: 3600, id_token }),
        );
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve) => server.listen(IDP_PORT, '127.0.0.1', () => resolve(server)));
}

async function waitFor(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`service did not become healthy: ${url}`);
}

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function cookieValue(setCookies, name) {
  for (const cookie of setCookies) {
    const kv = cookie.split(';')[0];
    if (kv.startsWith(`${name}=`)) return kv.slice(name.length + 1);
  }
  return null;
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'mori-oidc-'));
  const idp = await startIdp();
  const env = {
    ...process.env,
    MORI_AUTH_MODE: 'oidc',
    MORI_OIDC_ISSUER_URL: ISSUER,
    MORI_OIDC_CLIENT_ID: CLIENT_ID,
    MORI_OIDC_CLIENT_SECRET: CLIENT_SECRET,
    MORI_PUBLIC_URL: MORI,
    MORI_SESSION_SECRET: 'test-session-secret-please-change',
    MORI_BIND: `127.0.0.1:${MORI_PORT}`,
    MORI_DATABASE_URL: 'sqlite://mori.db',
    MORI_STATIC_DIR: staticDir,
    RUST_LOG: 'warn',
  };
  runMigrations(binary, { cwd: workDir, env });
  const server = spawn(binary, [], { cwd: workDir, env, stdio: 'inherit' });

  try {
    await waitFor(`${MORI}/healthz`);

    // No session → rejected.
    const unauth = await fetch(`${MORI}/api/boards`);
    assert(unauth.status === 401, 'unauthenticated API request is rejected');
    const unauthMe = await fetch(`${MORI}/api/me`);
    assert(unauthMe.status === 401, 'unauthenticated /api/me is rejected');

    // Login → redirect to the IdP with a state cookie (and a return path).
    const login = await fetch(
      `${MORI}/auth/login?returnTo=${encodeURIComponent('/invite/test-token')}`,
      { redirect: 'manual' },
    );
    if (!isRedirect(login.status)) {
      console.error('login body:', await login.text());
    }
    assert(isRedirect(login.status), `login redirects (got ${login.status})`);
    const authorizeUrl = login.headers.get('location');
    assert(authorizeUrl?.startsWith(`${ISSUER}/authorize`), 'login redirects to IdP authorize');
    const stateCookie = cookieValue(login.headers.getSetCookie(), 'mori_oidc_state');
    assert(stateCookie, 'login sets the state cookie');

    // IdP authorize → redirect back to the callback with code + state.
    const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
    assert(isRedirect(authorize.status), `authorize redirects (got ${authorize.status})`);
    const callbackUrl = authorize.headers.get('location');
    assert(callbackUrl?.startsWith(`${MORI}/auth/callback`), 'authorize redirects to callback');

    // Callback → token exchange + id_token verification → session cookie.
    const callback = await fetch(callbackUrl, {
      redirect: 'manual',
      headers: { cookie: `mori_oidc_state=${stateCookie}` },
    });
    assert(isRedirect(callback.status), `callback redirects (got ${callback.status})`);
    const callbackTarget = new URL(callback.headers.get('location'), MORI);
    assert(
      callbackTarget.pathname === '/invite/test-token',
      `callback honors returnTo (got ${callbackTarget.pathname})`,
    );
    const sessionCookie = cookieValue(callback.headers.getSetCookie(), 'mori_session');
    assert(sessionCookie, 'callback sets the session cookie');

    // The session carries the stable provider identity so a missing users row
    // (e.g. after a database restore) can be recreated lazily.
    const sessionPayload = JSON.parse(
      Buffer.from(sessionCookie.split('.')[0], 'base64url').toString('utf8'),
    );
    assert(sessionPayload.issuer === ISSUER, 'session carries the issuer');
    assert(sessionPayload.subject === 'user-1', 'session carries the subject');

    // Session authorizes the API.
    const boards = await fetch(`${MORI}/api/boards`, {
      headers: { cookie: `mori_session=${sessionCookie}` },
    });
    assert(boards.status === 200, 'session authorizes the API');

    const created = await fetch(`${MORI}/api/boards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `mori_session=${sessionCookie}` },
      body: JSON.stringify({ title: 'oidc board' }),
    });
    assert(created.status === 200, 'can create a board with the session');
    const board = await created.json();
    assert(board.id, 'created board has an id');

    // /api/me reports the identity and auth mode to the SPA.
    const meRes = await fetch(`${MORI}/api/me`, {
      headers: { cookie: `mori_session=${sessionCookie}` },
    });
    assert(meRes.status === 200, 'api/me authorizes the session');
    const me = await meRes.json();
    assert(me.authMode === 'oidc', `api/me reports oidc mode (got ${me.authMode})`);
    assert(me.displayName === 'Alice', `api/me reports the display name (got ${me.displayName})`);

    // Logout clears the session cookie.
    const logout = await fetch(`${MORI}/auth/logout`, {
      redirect: 'manual',
      headers: { cookie: `mori_session=${sessionCookie}` },
    });
    assert(isRedirect(logout.status), `logout redirects (got ${logout.status})`);
    const cleared = cookieValue(logout.headers.getSetCookie(), 'mori_session');
    assert(cleared === '', 'logout clears the session cookie');

    console.log('OIDC E2E PASS: login -> authorize -> callback -> session -> API -> logout');
  } finally {
    server.kill('SIGTERM');
    idp.close();
    await new Promise((r) => setTimeout(r, 200));
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('OIDC E2E FAIL:', err.message);
  process.exit(1);
});
