// License allowlist check for Rust (Cargo metadata) and npm dependencies.
//
// Run from the repo root:
//   node scripts/check-licenses.mjs
//
// Exits non-zero and lists the offending packages when a dependency's license
// expression cannot resolve to an allowlisted license.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ALLOWED_LICENSES = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'ISC',
  'Zlib',
  'BSL-1.0',
  'CC0-1.0',
  'Unlicense',
  'Unicode-3.0',
  'Unicode-DFS-2016',
  'CDLA-Permissive-2.0',
  'MPL-2.0',
  'OFL-1.1',
  'BlueOak-1.0.0',
]);

/** Split an SPDX-ish expression into tokens, treating legacy "/" as OR. */
function tokenize(expression) {
  const normalized = expression.replace(/\//g, ' OR ');
  const tokens = [];
  let current = '';
  const flush = () => {
    if (current) {
      tokens.push(current);
      current = '';
    }
  };
  for (const char of normalized) {
    if (char === '(' || char === ')') {
      flush();
      tokens.push(char);
    } else if (/\s/.test(char)) {
      flush();
    } else {
      current += char;
    }
  }
  flush();
  return tokens;
}

/**
 * Evaluate a license expression against an allowlist.
 *
 * Precedence: AND binds tighter than OR. A license followed by `WITH <exception>`
 * is treated as one identifier. Returns false for empty/malformed expressions.
 */
export function licenseAllowed(expression, allowed = ALLOWED_LICENSES) {
  if (typeof expression !== 'string' || !expression.trim()) return false;
  const tokens = tokenize(expression);
  let index = 0;

  const peek = () => tokens[index];
  const consume = () => tokens[index++];

  const parseAtom = () => {
    const token = consume();
    if (token === undefined) throw new Error('unexpected end of expression');
    if (token === '(') {
      const value = parseOr();
      if (consume() !== ')') throw new Error('missing closing parenthesis');
      return value;
    }
    if (token === ')' || token === 'AND' || token === 'OR' || token === 'WITH') {
      throw new Error(`unexpected token ${token}`);
    }
    let id = token;
    if (peek() === 'WITH') {
      consume();
      const exception = consume();
      if (exception === undefined || exception === ')' || exception === 'AND' || exception === 'OR') {
        throw new Error('incomplete WITH clause');
      }
      id = `${id} WITH ${exception}`;
    }
    return allowed.has(id);
  };

  const parseAnd = () => {
    let value = parseAtom();
    while (peek() === 'AND') {
      consume();
      const right = parseAtom();
      value = value && right;
    }
    return value;
  };

  const parseOr = () => {
    let value = parseAnd();
    while (peek() === 'OR') {
      consume();
      const right = parseAnd();
      value = value || right;
    }
    return value;
  };

  try {
    const result = parseOr();
    return index === tokens.length ? result : false;
  } catch {
    return false;
  }
}

/** Extract licensed packages from `cargo metadata` output, skipping local crates. */
export function cargoLicenses(metadata) {
  return (metadata.packages ?? [])
    .filter((pkg) => pkg.source !== null && pkg.source !== undefined)
    .map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? '',
    }));
}

function licenseFromPackageJson(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string') {
    return pkg.license.type;
  }
  if (Array.isArray(pkg.licenses)) {
    return pkg.licenses
      .map((entry) => (typeof entry === 'string' ? entry : entry?.type))
      .filter(Boolean)
      .join(' OR ');
  }
  return '';
}

function readNpmPackage(dir) {
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) return null;
  try {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (!pkg || typeof pkg !== 'object') {
      throw new Error('package.json is not an object');
    }
    return {
      name: pkg.name ?? dir,
      version: pkg.version ?? '',
      license: licenseFromPackageJson(pkg),
    };
  } catch (err) {
    throw new Error(
      `Could not read ${manifest}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function walkNodeModules(nodeModulesDir, results) {
  if (!existsSync(nodeModulesDir)) return;
  let entries;
  try {
    entries = readdirSync(nodeModulesDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    if (entry.name.startsWith('@')) {
      const scopeDir = join(nodeModulesDir, entry.name);
      for (const scoped of readdirSync(scopeDir, { withFileTypes: true })) {
        if (!scoped.isDirectory()) continue;
        const dir = join(scopeDir, scoped.name);
        const pkg = readNpmPackage(dir);
        if (pkg) results.push(pkg);
        walkNodeModules(join(dir, 'node_modules'), results);
      }
    } else {
      const dir = join(nodeModulesDir, entry.name);
      const pkg = readNpmPackage(dir);
      if (pkg) results.push(pkg);
      walkNodeModules(join(dir, 'node_modules'), results);
    }
  }
}

/** Collect installed npm packages under `<baseDir>/node_modules` (recursively). */
export function npmLicenses(baseDir) {
  const results = [];
  walkNodeModules(join(baseDir, 'node_modules'), results);
  return results;
}

/** Return human-readable failures for packages without an allowed license. */
export function licenseFailures(packages) {
  const failures = [];
  for (const pkg of packages) {
    if (!pkg.license || !licenseAllowed(pkg.license)) {
      failures.push(`${pkg.name}@${pkg.version}: ${pkg.license || 'missing license'}`);
    }
  }
  return failures;
}

function runCli() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const workspace of ['client', 'mcp']) {
    if (!existsSync(join(root, workspace, 'node_modules'))) {
      console.error(`Missing ${workspace}/node_modules; run \`make install\` first.`);
      process.exit(1);
    }
  }
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--locked',
        '--format-version',
        '1',
        '--manifest-path',
        join(root, 'server', 'Cargo.toml'),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    ),
  );
  const rust = cargoLicenses(metadata);
  const npm = [...npmLicenses(join(root, 'client')), ...npmLicenses(join(root, 'mcp'))];

  const failures = licenseFailures([...rust, ...npm]);

  if (failures.length > 0) {
    console.error('License check failed:');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`Licenses OK: ${rust.length} Rust packages, ${npm.length} npm packages.`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  runCli();
}
