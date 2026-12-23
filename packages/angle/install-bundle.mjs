#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Installs a bundle archive (what the "ANGLE bundles" workflow uploads) into packages/angle-<platform>/bundle and checks
// it. fetch-bundle.mjs does this for a published bundle.
//
//   node packages/angle/install-bundle.mjs <platform> <bundle.tar.gz>
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTarGz } from './tar.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export function installBundle(platform, archive) {
  const out = path.join(here, '..', `angle-${platform}`, 'bundle');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  extractTarGz(path.resolve(archive), out); // System32's tar on Windows (tar.mjs)
  execFileSync(
    process.execPath,
    [path.join(here, 'check-bundle.mjs'), platform, out],
    { stdio: 'inherit' },
  );
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [platform, archive] = process.argv.slice(2);
  if (!platform || !archive) {
    console.error('usage: install-bundle.mjs <platform> <bundle.tar.gz>');
    process.exit(2);
  }
  console.log(`install-bundle: ${installBundle(platform, archive)}`);
}
