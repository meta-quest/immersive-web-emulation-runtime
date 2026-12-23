/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The load-time check that the installed @iwer/native (its preludes) is the version this package is built against.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { preludesVersion } from '@iwer/native/preludes';
import {
  builtAgainstVersion,
  nativeSupport,
  preludesVersionProblem,
} from '../src/index.ts';

test('the same version passes; any other is refused with both versions and the fix', () => {
  assert.equal(preludesVersionProblem('2.10.0', '2.10.0'), null);
  const problem = preludesVersionProblem('2.9.2', '2.10.0');
  assert.ok(problem);
  assert.match(
    problem,
    /@iwer\/native-node 2\.10\.0 needs @iwer\/native 2\.10\.0/,
  );
  assert.match(problem, /@iwer\/native 2\.9\.2 is installed/);
  assert.match(
    problem,
    /npm install @iwer\/native@2\.10\.0 @iwer\/native-node@2\.10\.0/,
  );
  // No range semantics: a newer core is refused too.
  assert.ok(preludesVersionProblem('2.10.1', '2.10.0'));
});

test('an older @iwer/native, without the preludes export, is refused with the fix, and so is none', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'iwn-old-core-'));
  try {
    // This package's sources next to a stand-in for the older core (outside node_modules, where Node runs TypeScript).
    const root = fileURLToPath(new URL('..', import.meta.url));
    cpSync(path.join(root, 'src'), path.join(dir, 'host/src'), {
      recursive: true,
    });
    cpSync(
      path.join(root, 'package.json'),
      path.join(dir, 'host/package.json'),
    );
    const core = path.join(dir, 'node_modules/@iwer/native');
    mkdirSync(core, { recursive: true });
    writeFileSync(
      path.join(core, 'package.json'),
      JSON.stringify({
        name: '@iwer/native',
        version: '2.9.2',
        type: 'module',
        exports: { '.': './index.js', './package.json': './package.json' },
      }),
    );
    writeFileSync(
      path.join(dir, 'host/ask.mjs'),
      'import { nativeSupport } from "./src/index.ts"; console.log(JSON.stringify(nativeSupport()));',
    );
    const ask = () => {
      const r = spawnSync(process.execPath, [path.join(dir, 'host/ask.mjs')], {
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout) as { supported: boolean; reason: string };
    };
    const old = ask();
    assert.equal(old.supported, false);
    assert.match(
      old.reason,
      /@iwer\/native 2\.9\.2 is installed: install the same version/,
    );
    rmSync(core, { recursive: true });
    assert.match(ask().reason, /no @iwer\/native is installed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('this workspace is in lockstep, so nativeSupport never fails on the version', () => {
  const own = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ).version;
  assert.equal(builtAgainstVersion(), own);
  assert.equal(preludesVersion(), own);
  const support = nativeSupport();
  assert.doesNotMatch(support.reason ?? '', /needs @iwer\/native/);
});
