/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The @iwer/angle-<platform> packages' prepack check (packages/angle/check-bundle.mjs) fails the package build when the
// inventory has a GPL or LGPL component (any platform) or any GPL/LGPL license or notice besides the Bison parser
// exception (win32-x64), and when the win32-x64 bundle ships a DLL besides ANGLE's (a Visual C++ runtime DLL above all).
// Runs on synthetic bundles, on every host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checkBundle = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../angle/check-bundle.mjs',
);
const work = mkdtempSync(path.join(tmpdir(), 'iwn-check-bundle-'));
after(() => rmSync(work, { recursive: true, force: true }));

const COMPONENTS = [
  'ANGLE',
  'Abseil',
  'LLVM libc++',
  'xxHash',
  'zlib',
  'Zstandard',
];

/** A win32-x64 bundle that passes the check, with `edit` applied to its THIRD_PARTY.json. */
function bundle(
  name: string,
  edit: (inv: Record<string, any>) => void = () => {},
): string {
  const dir = path.join(work, name);
  mkdirSync(path.join(dir, 'include', 'EGL'), { recursive: true });
  mkdirSync(path.join(dir, 'licenses'));
  writeFileSync(path.join(dir, 'include', 'EGL', 'egl.h'), '');
  writeFileSync(path.join(dir, 'BUNDLE.txt'), 'test\n');
  const lines = ['libEGL_angle.dll', 'libGLESv2_angle.dll'].map((f) => {
    const bytes = Buffer.from(`MZ ${f}`);
    writeFileSync(path.join(dir, f), bytes);
    return `${bytes.length} ${createHash('sha256').update(bytes).digest('hex')} ${f}`;
  });
  writeFileSync(path.join(dir, 'BUNDLE.files'), `${lines.join('\n')}\n`);
  const components = COMPONENTS.map((n) => ({
    name: n,
    license: 'BSD-3-Clause',
    files: 1,
    license_text: 'licenses/x.txt',
  }));
  writeFileSync(path.join(dir, 'licenses', 'x.txt'), 'license');
  const inv: Record<string, any> = {
    components,
    notices_by_license: {
      '(none found)': 1,
      'BSD-3-Clause': 3,
      'GPL-3.0-or-later WITH Bison-exception-2.2': 3,
    },
    files_with_other_notices: [
      {
        file: 'angle/src/compiler/preprocessor/preprocessor_tab_autogen.cpp',
        notice: 'GPL-3.0-or-later WITH Bison-exception-2.2',
      },
    ],
    files_with_denied_notices: [],
    embedded_notices: [
      {
        component: 'ANGLE',
        file: 'angle/src/compiler/preprocessor/preprocessor_tab_autogen.cpp',
        notice: 'GPL-3.0-or-later WITH Bison-exception-2.2',
      },
    ],
    system_headers_by_notice: {},
  };
  edit(inv);
  writeFileSync(path.join(dir, 'THIRD_PARTY.json'), JSON.stringify(inv));
  return dir;
}

function check(dir: string, platform = 'win32-x64') {
  const r = spawnSync(process.execPath, [checkBundle, platform, dir], {
    encoding: 'utf8',
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('a complete win32-x64 bundle passes (the Bison parser exception is allowed)', () => {
  const r = check(bundle('clean'));
  assert.equal(r.status, 0, r.out);
});

test('a GPL or LGPL component fails the package build', () => {
  for (const license of [
    'GPL-2.0-only',
    'LGPL-2.1-or-later',
    'GPL-3.0-or-later WITH GCC-exception-3.1',
  ]) {
    const r = check(
      bundle(`component-${license}`, (inv) =>
        inv.components.push({
          name: 'libfoo',
          license,
          files: 3,
          license_text: 'licenses/x.txt',
        }),
      ),
    );
    assert.equal(r.status, 1, license);
    assert.match(
      r.out,
      new RegExp(
        `GPL/LGPL component: libfoo \\(${license.replace(/[.+]/g, '\\$&')}\\)`,
      ),
    );
  }
});

test('win32-x64: a GPL/LGPL notice anywhere in the inventory fails, other than the Bison exception', () => {
  const cases: [string, (inv: Record<string, any>) => void, RegExp][] = [
    [
      'compiled',
      (inv) => (inv.notices_by_license.LGPL = 1),
      /contains LGPL \(compiled files\)/,
    ],
    [
      'embedded',
      (inv) =>
        inv.embedded_notices.push({
          component: 'ANGLE',
          file: 'angle/x.c',
          notice: 'GPL-2.0-or-later',
        }),
      /contains GPL-2\.0-or-later \(angle\/x\.c\)/,
    ],
    [
      'other',
      (inv) =>
        inv.files_with_other_notices.push({
          file: 'angle/y.h',
          notice: 'LGPL-2.1 WITH foo-exception',
        }),
      /contains LGPL-2\.1 WITH foo-exception \(angle\/y\.h\)/,
    ],
    [
      'headers',
      (inv) => (inv.system_headers_by_notice.GPL = 2),
      /contains GPL \(headers\)/,
    ],
  ];
  for (const [name, edit, message] of cases) {
    const r = check(bundle(`notice-${name}`, edit));
    assert.equal(r.status, 1, name);
    assert.match(r.out, message);
  }
});

test('win32-x64: a Visual C++ runtime DLL (or any other DLL) in the bundle fails', () => {
  for (const dll of [
    'vcruntime140.dll',
    'msvcp140.dll',
    path.join('crt', 'ucrtbase.dll'),
  ]) {
    const dir = bundle(`dll-${path.basename(dll)}`);
    mkdirSync(path.dirname(path.join(dir, dll)), { recursive: true });
    writeFileSync(path.join(dir, dll), 'MZ');
    const r = check(dir);
    assert.equal(r.status, 1, dll);
    assert.match(r.out, /ships DLLs besides ANGLE's/);
  }
});
