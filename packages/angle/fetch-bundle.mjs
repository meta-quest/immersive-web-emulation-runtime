#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Installs a published ANGLE bundle (release.json: URL and SHA-256 per platform) into packages/angle-<platform>/bundle,
// for CI and for anyone who does not want to build one (build.sh).
//
//   node packages/angle/fetch-bundle.mjs [platform]      (default: this host's <platform>-<arch>)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTarGz } from './tar.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const platform = process.argv[2] ?? `${process.platform}-${process.arch}`;
const release = JSON.parse(
  readFileSync(path.join(here, 'release.json'), 'utf8'),
);
const asset = release.assets?.[platform];
if (!asset) {
  console.error(
    `fetch-bundle: release.json has no published bundle for ${platform} yet; build one with packages/angle/build.sh ${platform}`,
  );
  process.exit(3);
}
const response = await fetch(asset.url);
if (!response.ok) {
  console.error(`fetch-bundle: ${asset.url}: HTTP ${response.status}`);
  process.exit(1);
}
const bytes = Buffer.from(await response.arrayBuffer());
const sha256 = createHash('sha256').update(bytes).digest('hex');
if (sha256 !== asset.sha256) {
  console.error(
    `fetch-bundle: ${asset.url} has SHA-256 ${sha256}, release.json pins ${asset.sha256}`,
  );
  process.exit(1);
}
const tmp = mkdtempSync(path.join(tmpdir(), 'iwn-angle-'));
const archive = path.join(tmp, 'bundle.tar.gz');
writeFileSync(archive, bytes);
const out = path.join(here, '..', `angle-${platform}`, 'bundle');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
extractTarGz(archive, out); // System32's tar on Windows (tar.mjs)
rmSync(tmp, { recursive: true, force: true });
execFileSync(
  process.execPath,
  [path.join(here, 'check-bundle.mjs'), platform, out],
  { stdio: 'inherit' },
);
console.log(`fetch-bundle: ${platform} bundle ${release.version} in ${out}`);
