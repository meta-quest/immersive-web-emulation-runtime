/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// `iwer-native` in this package: runs @iwer/native-metavr's CLI when it is installed, and says how to install it
// when it is not.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = mkdtempSync(path.join(tmpdir(), 'iwer-native-moved-'));
after(() => rmSync(project, { recursive: true, force: true }));

const installed = path.join(project, 'node_modules/@iwer/native');
mkdirSync(path.join(installed, 'bin'), { recursive: true });
for (const file of ['package.json', 'bin/iwer-native.mjs'])
  cpSync(path.join(root, file), path.join(installed, file));
writeFileSync(path.join(project, 'package.json'), '{}');

const run = (...args: string[]) =>
  spawnSync(
    process.execPath,
    [path.join(installed, 'bin/iwer-native.mjs'), ...args],
    { cwd: project, encoding: 'utf8' },
  );

test('without the host: exit 1 and the install commands', () => {
  const result = run('pack');
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /moved from @iwer\/native to @iwer\/native-metavr/,
  );
  assert.match(
    result.stderr,
    /npm install --save-dev --save-exact @iwer\/native-metavr@\d+\.\d+\.\d+/,
  );
});

test('with the host: its CLI gets the arguments and sets the exit code', () => {
  const host = path.join(project, 'node_modules/@iwer/native-metavr');
  mkdirSync(path.join(host, 'bin'), { recursive: true });
  writeFileSync(
    path.join(host, 'package.json'),
    '{"name":"@iwer/native-metavr","type":"module"}',
  );
  writeFileSync(
    path.join(host, 'bin/iwer-native.mjs'),
    'console.log(process.argv.slice(2).join(" ")); process.exitCode = 3;',
  );
  const result = run('pack', '--release');
  assert.equal(result.stdout.trim(), 'pack --release');
  assert.equal(result.status, 3);
});
