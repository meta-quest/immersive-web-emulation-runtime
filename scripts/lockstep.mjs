#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The native runtime packages are released in lockstep: one version for @iwer/native (the shared core),
// @iwer/native-node, @iwer/native-metavr and every @iwer/angle-<platform>. The public ones are a changesets "fixed"
// group with iwer (.changeset/config.json); the private ones (native-node, angle-*) are not versioned by changesets,
// so `pnpm version` runs this script to give them @iwer/native's version. @iwer/native-node checks at load time that
// the installed @iwer/native is the version it was built against.
//
//   node scripts/lockstep.mjs           check: exit 1 when a lockstep package has another version
//   node scripts/lockstep.mjs --write   set every lockstep package to @iwer/native's version
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LOCKSTEP = [
  'native',
  'native-node',
  'native-metavr',
  'angle-linux-x64',
  'angle-darwin-arm64',
  'angle-win32-x64',
];

const manifest = (dir) => path.join(root, 'packages', dir, 'package.json');
const read = (dir) => JSON.parse(readFileSync(manifest(dir), 'utf8'));

const version = read('native').version;
const write = process.argv.includes('--write');
const off = [];
for (const dir of LOCKSTEP) {
  const pkg = read(dir);
  if (pkg.version === version) continue;
  if (write) {
    pkg.version = version;
    writeFileSync(manifest(dir), `${JSON.stringify(pkg, null, 2)}\n`);
    process.stdout.write(`lockstep: ${pkg.name} -> ${version}\n`);
  } else off.push(`${pkg.name} ${pkg.version}`);
}
if (off.length) {
  process.stderr.write(
    `lockstep: not at @iwer/native ${version}: ${off.join(', ')}. Run node scripts/lockstep.mjs --write\n`,
  );
  process.exitCode = 1;
}
