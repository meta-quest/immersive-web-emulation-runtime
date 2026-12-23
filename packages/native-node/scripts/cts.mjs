#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The WebGL conformance subset (GL-CTS-1, ../native/web/webgl/cts/subset.txt) against this package's addon, on the
// bundled ANGLE: the gate for shader validation and GL behaviour the Node runtime relies on. Runs ../native/web/webgl/cts/harness.mjs with the addon's gl natives (IWN_GL_ADDON → a shim that
// registers them into this process) and fails when any page in the subset fails.
//
//   node scripts/cts.mjs [--json report.json] [harness options...]
// Needs the CTS (../native/web/webgl/cts/fetch-cts.sh), the preludes (pnpm --filter @iwer/native run build:web) and
// the addon (scripts/build.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeSupport } from '../lib/src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webgl = path.join(here, '..', '..', 'native', 'web', 'webgl');
const support = nativeSupport();
if (!support.supported) {
  console.error(`cts: ${support.reason}`);
  process.exit(2);
}
if (!existsSync(path.join(webgl, 'dist', 'webgl.js'))) {
  console.error(
    'cts: build the preludes first: pnpm --filter @iwer/native run build:web',
  );
  process.exit(2);
}
const result = spawnSync(
  process.execPath,
  [
    '--expose-gc',
    path.join(webgl, 'cts', 'harness.mjs'),
    '--list',
    path.join(webgl, 'cts', 'subset.txt'),
    ...process.argv.slice(2),
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      IWN_GL_ADDON: path.join(here, 'cts-gl-shim.cjs'),
      IWN_NATIVE_NODE_ADDON_PATH: support.addonPath,
      // The shim installs the natives without configure(): the bundle by its override variable.
      IWN_ANGLE_DIR: support.angleDir,
    },
  },
);
process.exit(result.status ?? 1);
