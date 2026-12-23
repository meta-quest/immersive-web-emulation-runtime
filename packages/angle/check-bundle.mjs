#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// prepack guard of the @iwer/angle-<platform> packages: the bundle is complete and is what BUNDLE.files describes
// (every runtime file of the platform, sizes and SHA-256 matching), with BUNDLE.txt, the EGL headers, THIRD_PARTY.json
// (no file under a denied license) and a license text for every component. License policy: no component of any
// bundle is under a GPL or LGPL license, and the win32-x64 inventory contains no GPL or LGPL license or notice at all
// (component, compiled file, embedded file or header) other than the Bison parser exception (COPYLEFT_EXCEPTIONS).
// win32-x64 ships no DLL besides the two ANGLE DLLs: the Microsoft C/C++ runtime they link dynamically (/MD) comes from
// the host's Visual C++ Redistributable.
//
//   node check-bundle.mjs <platform> <bundle dir>
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const FILES = {
  'linux-x64': [
    'libEGL_angle.so',
    'libGLESv2_angle.so',
    'libvulkan.so.1',
    'libvulkan_lvp.so',
    'lvp_icd.json',
  ],
  'win32-x64': ['libEGL_angle.dll', 'libGLESv2_angle.dll'],
  'darwin-arm64': ['libEGL_angle.dylib', 'libGLESv2_angle.dylib'],
};
// GPL/LGPL/AGPL in an SPDX expression or a license name.
const COPYLEFT =
  /\b[AL]?GPL\b|GNU (Lesser |Library |Affero )?General Public License/i;
// Notices under a copyleft license whose exception lifts it for the compiled output, allowed in the win32-x64 inventory
// (ANGLE's three Bison-generated parsers; Chromium ships the same files).
const COPYLEFT_EXCEPTIONS = new Set([
  'GPL-3.0-or-later WITH Bison-exception-2.2',
]);
const [platform, dirArg] = process.argv.slice(2);
const dir = path.resolve(dirArg ?? 'bundle');
const problems = [];
const required = FILES[platform];
if (!required) problems.push(`unknown platform ${platform}`);
const manifestPath = path.join(dir, 'BUNDLE.files');
const manifest = existsSync(manifestPath)
  ? readFileSync(manifestPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(' '))
  : [];
if (!manifest.length)
  problems.push(
    `${manifestPath} is missing or empty (build the bundle: packages/angle/build.sh)`,
  );
for (const f of required ?? []) {
  const entry = manifest.find((m) => m[2] === f);
  const file = path.join(dir, f);
  if (!entry) {
    problems.push(`BUNDLE.files does not list ${f}`);
  } else if (!existsSync(file)) {
    problems.push(`${f} is missing`);
  } else if (statSync(file).size !== Number(entry[0])) {
    problems.push(
      `${f} is ${statSync(file).size} bytes, BUNDLE.files says ${entry[0]}`,
    );
  } else if (
    createHash('sha256').update(readFileSync(file)).digest('hex') !== entry[1]
  ) {
    problems.push(`${f} does not match its SHA-256 in BUNDLE.files`);
  }
}
for (const f of [
  'BUNDLE.txt',
  'THIRD_PARTY.json',
  path.join('include', 'EGL', 'egl.h'),
]) {
  if (!existsSync(path.join(dir, f))) problems.push(`${f} is missing`);
}
if (existsSync(path.join(dir, 'include'))) {
  const dotfiles = readdirSync(path.join(dir, 'include'), { recursive: true })
    .map(String)
    .filter((f) => path.basename(f).startsWith('.'));
  if (dotfiles.length) {
    problems.push(
      `include/ holds files that are not headers: ${dotfiles.join(', ')}`,
    );
  }
}
if (platform === 'win32-x64' && existsSync(dir)) {
  // No runtime DLL beside ANGLE's (no vcruntime140.dll, msvcp140.dll, ucrtbase.dll, api-ms-win-*.dll, ...).
  const extra = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => /\.(dll|exe)$/i.test(f) && !required.includes(f));
  if (extra.length) {
    problems.push(
      `the bundle ships DLLs besides ANGLE's: ${extra.join(', ')} (the C/C++ runtime is the host's Visual C++ Redistributable; nothing else may ship)`,
    );
  }
}
if (existsSync(path.join(dir, 'THIRD_PARTY.json'))) {
  const inv = JSON.parse(
    readFileSync(path.join(dir, 'THIRD_PARTY.json'), 'utf8'),
  );
  for (const c of inv.components ?? []) {
    if (COPYLEFT.test(`${c.license ?? ''} ${c.name ?? ''}`)) {
      problems.push(
        `THIRD_PARTY.json lists a GPL/LGPL component: ${c.name} (${c.license})`,
      );
    }
  }
  if (platform === 'win32-x64') {
    // Every license or notice the inventory records, wherever it was found.
    const notices = [
      ...Object.keys(inv.notices_by_license ?? {}).map((n) => [
        n,
        'compiled files',
      ]),
      ...(inv.files_with_other_notices ?? []).map((e) => [e.notice, e.file]),
      ...(inv.files_with_denied_notices ?? []).map((e) => [e.notice, e.file]),
      ...(inv.embedded_notices ?? []).map((e) => [e.notice, e.file]),
      ...Object.keys(inv.system_headers_by_notice ?? {}).map((n) => [
        n,
        'headers',
      ]),
    ];
    const copyleft = notices.filter(
      ([n]) => COPYLEFT.test(String(n)) && !COPYLEFT_EXCEPTIONS.has(n),
    );
    for (const [notice, where] of copyleft) {
      problems.push(`the win32-x64 inventory contains ${notice} (${where})`);
    }
  }
  if (inv.files_with_denied_notices?.length) {
    problems.push(
      `THIRD_PARTY.json lists ${inv.files_with_denied_notices.length} file(s) under a denied license`,
    );
  }
  for (const c of inv.components ?? []) {
    if (!c.license_text || !existsSync(path.join(dir, c.license_text))) {
      problems.push(`no license text for ${c.name}`);
    }
  }
  // Compiled into every ANGLE bundle (inventory.py REQUIRED_COMPONENTS): an inventory without them is incomplete.
  const names = (inv.components ?? []).map((c) => c.name);
  for (const required of [
    'ANGLE',
    'Abseil',
    'LLVM libc++',
    'xxHash',
    'zlib',
    'Zstandard',
  ]) {
    if (!names.some((n) => n.startsWith(required))) {
      problems.push(`THIRD_PARTY.json lists no ${required} component`);
    }
  }
  if (!(inv.components ?? []).some((c) => c.name === 'ANGLE' && c.files > 0)) {
    problems.push('THIRD_PARTY.json counts no compiled ANGLE sources');
  }
}
if (problems.length) {
  for (const p of problems) console.error(`check-bundle: ${p}`);
  process.exit(1);
}
console.log(`check-bundle: ${platform} bundle in ${dir} is complete`);
