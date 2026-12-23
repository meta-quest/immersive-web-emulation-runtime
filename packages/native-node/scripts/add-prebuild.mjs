#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Adds an addon that was built elsewhere (another OS, a cross build, CI) to prebuilds/<platform>-<arch>/node-<abi>/,
// with the files it needs next to it (none today; --side <dir> supplies any). scripts/build.mjs
// does the same for a build on this machine. The ANGLE bundle is a package of its own (@iwer/angle-<platform>).
//
//   node scripts/add-prebuild.mjs --platform win32-x64 --abi 137 --addon <iwn_native.node>
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    platform: { type: 'string' },
    abi: { type: 'string' },
    addon: { type: 'string' },
    side: { type: 'string' },
  },
});
const { platform, abi, addon, side } = values;
if (
  !platform ||
  !/^[a-z0-9]+-[a-z0-9]+$/.test(platform) ||
  !abi ||
  !/^\d+$/.test(abi) ||
  !addon
) {
  console.error(
    'usage: add-prebuild.mjs --platform <os>-<arch> --abi <n> --addon <file> [--side <dir>]',
  );
  process.exit(2);
}
// Keep in step with src/index.ts ADDON_SIDE_FILES.
const SIDE = {}[platform.split('-')[0]] ?? []; // none: the Windows addon links its runtime statically
const missing = [
  ...(existsSync(addon) ? [] : [addon]),
  ...SIDE.filter((f) => !side || !existsSync(path.join(side, f))).map(
    (f) => `${side ?? '--side'}/${f}`,
  ),
];
if (missing.length) {
  console.error(`add-prebuild: missing ${missing.join(', ')}`);
  process.exit(2);
}
const addonDir = path.join(root, 'prebuilds', platform, `node-${abi}`);
mkdirSync(addonDir, { recursive: true });
copyFileSync(addon, path.join(addonDir, 'iwn_native.node'));
for (const f of SIDE) copyFileSync(path.join(side, f), path.join(addonDir, f));
console.log(`add-prebuild: prebuilds/${platform}/node-${abi}`);
