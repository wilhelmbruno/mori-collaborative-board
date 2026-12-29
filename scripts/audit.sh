#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if ! command -v cargo-audit >/dev/null 2>&1; then
  echo 'cargo-audit is not installed; install with: cargo install cargo-audit --locked' >&2
  exit 1
fi
(cd server && cargo audit)
(cd client && npm audit --audit-level=high)
(cd mcp && npm audit --audit-level=high)
node scripts/check-licenses.mjs
