import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_LICENSES as ALLOWED,
  licenseAllowed,
  licenseFailures,
  cargoLicenses,
  npmLicenses,
} from './check-licenses.mjs';

test('allows simple and WITH licenses', () => {
  assert.equal(licenseAllowed('MIT', ALLOWED), true);
  assert.equal(licenseAllowed('Apache-2.0 WITH LLVM-exception', ALLOWED), true);
  assert.equal(licenseAllowed('GPL-3.0', ALLOWED), false);
});

test('OR needs one allowed branch; AND needs all; parentheses and legacy slash', () => {
  assert.equal(licenseAllowed('MIT OR Apache-2.0', ALLOWED), true);
  assert.equal(licenseAllowed('MIT OR GPL-3.0', ALLOWED), true);
  assert.equal(licenseAllowed('GPL-3.0 OR LGPL-2.1-or-later', ALLOWED), false);
  assert.equal(licenseAllowed('(MIT OR Apache-2.0) AND Unicode-3.0', ALLOWED), true);
  assert.equal(licenseAllowed('MIT AND GPL-3.0', ALLOWED), false);
  assert.equal(licenseAllowed('MIT/Apache-2.0', ALLOWED), true);
  assert.equal(licenseAllowed('ISC AND (Apache-2.0 OR ISC)', ALLOWED), true);
  assert.equal(licenseAllowed('Unlicense OR MIT', ALLOWED), true);
  assert.equal(licenseAllowed('', ALLOWED), false);
});

test('AND binds tighter than OR without parentheses; unknown WITH is rejected', () => {
  assert.equal(licenseAllowed('MIT OR Apache-2.0 AND GPL-3.0', ALLOWED), true);
  assert.equal(licenseAllowed('GPL-3.0 AND MIT OR Apache-2.0', ALLOWED), true);
  assert.equal(licenseAllowed('Apache-2.0 WITH Foo', ALLOWED), false);
});

test('cargoLicenses skips the local workspace crate and keeps other packages', () => {
  const metadata = {
    packages: [
      { name: 'mori-server', version: '0.6.3', license: null, source: null },
      {
        name: 'serde',
        version: '1.0.0',
        license: 'MIT OR Apache-2.0',
        source: 'registry+https://github.com/rust-lang/crates.io-index',
      },
    ],
  };
  assert.deepEqual(cargoLicenses(metadata), [
    { name: 'serde', version: '1.0.0', license: 'MIT OR Apache-2.0' },
  ]);
});

test('licenseFailures rejects a non-local package with a missing license', () => {
  const packages = cargoLicenses({
    packages: [
      {
        name: 'no-license',
        version: '1.0.0',
        license: null,
        source: 'registry+https://github.com/rust-lang/crates.io-index',
      },
    ],
  });
  assert.deepEqual(packages, [{ name: 'no-license', version: '1.0.0', license: '' }]);
  assert.deepEqual(licenseFailures(packages), ['no-license@1.0.0: missing license']);
  assert.deepEqual(licenseFailures([{ name: 'ok', version: '1', license: 'MIT' }]), []);
});

test('npmLicenses walks plain, scoped and nested packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'mori-licenses-'));
  const nm = join(root, 'node_modules');
  mkdirSync(join(nm, 'foo'), { recursive: true });
  mkdirSync(join(nm, '@scope', 'bar'), { recursive: true });
  mkdirSync(join(nm, 'foo', 'node_modules', 'nested'), { recursive: true });
  writeFileSync(
    join(nm, 'foo', 'package.json'),
    JSON.stringify({ name: 'foo', version: '1.0.0', license: 'MIT' }),
  );
  writeFileSync(
    join(nm, '@scope', 'bar', 'package.json'),
    JSON.stringify({ name: '@scope/bar', version: '2.0.0', license: 'GPL-3.0' }),
  );
  writeFileSync(
    join(nm, 'foo', 'node_modules', 'nested', 'package.json'),
    JSON.stringify({ name: 'nested', version: '3.0.0', licenses: [{ type: 'ISC' }] }),
  );
  const found = npmLicenses(root).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(found, [
    { name: '@scope/bar', version: '2.0.0', license: 'GPL-3.0' },
    { name: 'foo', version: '1.0.0', license: 'MIT' },
    { name: 'nested', version: '3.0.0', license: 'ISC' },
  ]);
  assert.deepEqual(npmLicenses(join(root, 'missing')), []);
});

test('npmLicenses reports a malformed package manifest instead of skipping it', () => {
  const root = mkdtempSync(join(tmpdir(), 'mori-licenses-bad-'));
  const dir = join(root, 'node_modules', 'broken');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{ not json');
  assert.throws(() => npmLicenses(root), /Could not read/);
});

test('CLI fails closed when workspace node_modules is missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'mori-licenses-cli-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(
    fileURLToPath(new URL('./check-licenses.mjs', import.meta.url)),
    join(root, 'scripts', 'check-licenses.mjs'),
  );
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'check-licenses.mjs')], {
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing .*node_modules/);
});
