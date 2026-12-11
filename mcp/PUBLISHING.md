# Publishing / distributing `mori-mcp`

You do **not** need to publish to the public npm registry. The package can be
published to a private registry, or shipped as a tarball served by your own
deployment. The adapter still runs **on the agent host** (it is a stdio process);
"serving it" only concerns how the host obtains the package.

The package name is currently `mori-mcp` and the license is `UNLICENSED`. Before
a **public** release, choose a license and, unless the name is available, scope
it (e.g. `@your-org/mori-mcp`).

## What gets packaged

`npm pack` runs `prepack` (a build) and includes:

- `dist/` (compiled JS + source maps)
- `README.md`
- `package.json`

The tarball contains no secrets or configuration.

## Option A — public npm

```sh
cd mcp
npm login
npm publish            # add --access public for a scoped package
```

Users then run it via `npx`:

```json
{
  "context_servers": {
    "mori": {
      "command": "npx",
      "args": ["-y", "mori-mcp@0.3.1"],
      "env": { "MORI_URL": "https://mori.example.com", "MORI_API_TOKEN": "mori_pat_..." }
    }
  }
}
```

Pin a version in agent configs; `-y` avoids the install prompt.

## Option B — private registry (recommended for an organisation)

Any npm-compatible registry works: GitHub Packages, Azure Artifacts,
Artifactory, Nexus, or a small **Verdaccio** inside the cluster.

GitHub Packages example (scope the package first):

```ini
# ~/.npmrc on the machine that publishes/installs
@your-org:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```sh
npm publish --registry https://npm.pkg.github.com
```

Agent hosts install/run the scoped package:

```json
{
  "context_servers": {
    "mori": {
      "command": "npx",
      "args": ["-y", "@your-org/mori-mcp@0.3.1"],
      "env": { "MORI_URL": "...", "MORI_API_TOKEN": "..." }
    }
  }
}
```

The host's `~/.npmrc` (or a registry configured in the environment) supplies the
credentials. If the agents run inside the cluster, point the registry at an
internal service (e.g. `https://npm.mori.svc/`) instead of a public one.

## Option C — no registry: serve the tarball from your deployment

The Mori container image already does this: it builds the package and serves it at
`<MORI_URL>/downloads/mori-mcp.tgz` (plus a versioned copy). The **Agent token**
dialog in the app has a copy button for that URL.

Build the tarball yourself in CI:

```sh
cd mcp
npm ci
npm pack                 # → mori-mcp-0.3.1.tgz
```

Host the resulting `.tgz` anywhere the agent host can reach — an internal
artifact store, object storage, or a static download served by the Mori route.
Then install it once on the agent host:

```sh
npm install -g https://mori.example.com/downloads/mori-mcp.tgz
# `mori-mcp` is now on PATH
```

Or run directly from a downloaded tarball without a registry:

```sh
npm exec --package=./mori-mcp-<version>.tgz -- mori-mcp
```

Zed config for the globally installed binary:

```json
{
  "context_servers": {
    "mori": {
      "command": "mori-mcp",
      "env": { "MORI_URL": "...", "MORI_API_TOKEN": "..." }
    }
  }
}
```

Notes:

- A tarball URL requires the agent host to reach that URL. For laptops outside
  the cluster, expose it through an ingress/route; for in-cluster agents, use the
  internal service URL.
- The image serves a **stable** `/downloads/mori-mcp.tgz` URL (cached with
  `no-cache`, so updates are picked up) and a versioned copy.
- Installing globally gives a stable command and avoids `npx` downloads at
  runtime — useful in locked-down or offline environments.
- If you prefer, the same tarball can be copied into other static assets or an
  artifact store; the server image is just one convenient host.

## Option D — remote MCP (no package at all)

If you want zero installation, expose the adapter over MCP **Streamable HTTP**
and connect with a URL. That is a separate transport/service (see
`../docs/architecture/agent-integration.md`); it is the best fit for hosted
agents, but it moves the operational burden (TLS, auth, sessions, rate limits)
to you.

## Versioning and upgrades

- Bump `version` and tag releases; agents pinned to a version keep working.
- `npm pack`/`npm publish` always rebuild `dist` via `prepack`, so the tarball
  matches the source.
- Revoking an API token in Mori immediately prevents new connections; upgrade
  the package independently of tokens.
