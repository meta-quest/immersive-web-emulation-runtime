#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// prepack guard: the package ships exactly what prebuilds/ holds, so refuse to pack anything but
// prebuilds/<platform>-<arch>/node-<abi>/iwn_native.node addons (nothing next to them: no runtime DLL ships), and
// refuse an empty prebuilds/. A Linux addon must load on glibc 2.34 and libstdc++ 3.4.29 (RHEL 9), whatever system built it. The ANGLE bundles are packages of their own (@iwer/angle-<platform>). With --require-current, the addon for the running Node must be among them (build-tgz.sh and CI pack
// on the ABI they built for).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'prebuilds');
const ADDON = /^[a-z0-9]+-[a-z0-9]+\/node-\d+\/iwn_native\.node$/;
// Files next to an addon (none: the Windows addon links the C/C++ runtime dynamically and the host's Visual C++
// Redistributable provides it; keep in step with src/index.ts ADDON_SIDE_FILES). A Visual C++ runtime DLL left in
// prebuilds/ is reported as a stray file: no Microsoft runtime DLL ships.
const ADDON_SIDE_FILES = {};
const SIDE = /^$/;
function walk(at, rel = '') {
  return readdirSync(at).flatMap((name) => {
    const full = path.join(at, name);
    const relative = rel ? `${rel}/${name}` : name;
    return statSync(full).isDirectory() ? walk(full, relative) : [relative];
  });
}

let files;
try {
  files = walk(dir);
} catch {
  files = [];
}
const stray = files.filter((file) => !ADDON.test(file) && !SIDE.test(file));
const addons = files.filter((file) => ADDON.test(file));
const problems = [];
for (const addon of addons) {
  const dir = addon.slice(0, addon.lastIndexOf('/'));
  const missing = (ADDON_SIDE_FILES[dir.split('-')[0]] ?? []).filter(
    (f) => !files.includes(`${dir}/${f}`),
  );
  if (missing.length)
    problems.push(
      `prebuilds/${dir} is missing ${missing.join(', ')} next to the addon`,
    );
}
// The symbol versions an addon needs, by name, as its string table lists them (src/glibc-compat.h keeps them low).
const NEWEST = { GLIBC: '2.34', GLIBCXX: '3.4.29', CXXABI: '1.3.13' };
const newer = (a, b) =>
  a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) > 0;
for (const addon of addons.filter((file) => file.startsWith('linux-'))) {
  const text = readFileSync(path.join(dir, addon), 'latin1');
  const needs = new Set(
    [...text.matchAll(/\0(GLIBC|GLIBCXX|CXXABI)_([\d.]+)(?=\0)/g)]
      .filter(([, name, version]) => newer(version, NEWEST[name]))
      .map(([, name, version]) => `${name}_${version}`),
  );
  if (needs.size)
    problems.push(
      `prebuilds/${addon} needs ${[...needs].join(', ')}: it must load on glibc 2.34 and libstdc++ 3.4.29`,
    );
}
if (addons.length === 0) {
  problems.push(
    'prebuilds/ is empty: build the addon first (pnpm run build, README.md, Building)',
  );
}
if (stray.length) {
  problems.push(
    `prebuilds/ holds files outside <platform>-<arch>/node-<abi>/: ${stray.join(', ')}`,
  );
}
const current = `${process.platform}-${process.arch}/node-${process.versions.modules}/iwn_native.node`;
if (process.argv.includes('--require-current') && !files.includes(current)) {
  problems.push(
    `no addon for the running Node ${process.versions.node} (prebuilds/${current})`,
  );
}
if (problems.length) {
  for (const problem of problems) console.error(`check-prebuilds: ${problem}`);
  process.exit(1);
}
console.log(
  `check-prebuilds: ${files.map((f) => `prebuilds/${f}`).join(', ')}`,
);
