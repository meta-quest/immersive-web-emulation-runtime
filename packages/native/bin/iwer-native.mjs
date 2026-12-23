#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Up to 2.10 this package had the `iwer-native` command (APK packer, install, run, doctor). It is in
// @iwer/native-metavr now. This keeps `"build:metavr": "vite build --mode metavr && iwer-native pack"` working in a
// project that has both packages, and says what to install in one that has only this one.

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HOST = '@iwer/native-metavr';

/** The host next to the project's dependencies, or next to this package. */
function findHost() {
  for (const from of [
    path.join(process.cwd(), 'package.json'),
    import.meta.url,
  ]) {
    try {
      return path.dirname(createRequire(from).resolve(`${HOST}/package.json`));
    } catch {
      // Look in the next place.
    }
  }
  return null;
}

const host = findHost();
if (host) {
  await import(pathToFileURL(path.join(host, 'bin', 'iwer-native.mjs')).href);
} else {
  const { version } = createRequire(import.meta.url)('../package.json');
  process.stderr.write(
    `iwer-native: this command moved from @iwer/native to ${HOST}. Your scripts and the "native" section of ` +
      `iwsdk.config.json stay the same. Replace the package:\n` +
      `  npm uninstall @iwer/native\n` +
      `  npm install --save-dev --save-exact ${HOST}@${version}\n` +
      `With pnpm: pnpm remove @iwer/native && pnpm add --save-dev --save-exact ${HOST}@${version}\n`,
  );
  process.exitCode = 1;
}
