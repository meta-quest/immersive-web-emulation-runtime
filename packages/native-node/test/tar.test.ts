/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The scripts' tar (packages/angle/tar.mjs: scripts/build.mjs's Node headers, fetch-bundle.mjs's bundle) must extract to
// absolute Windows paths even when a GNU tar comes first on PATH, as under Git Bash on GitHub's Windows runners (GNU
// tar reads "D:\..." as a remote host).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error a plain .mjs module of the repository's scripts
import { extractTarGz, systemTar } from '../../angle/tar.mjs';

const GNU_TARS = [
  'C:\\Program Files\\Git\\usr\\bin',
  'C:\\cygwin64\\bin',
  'C:\\cygwin\\bin',
];

test(
  "Windows: the scripts use System32's tar, not the tar first on PATH",
  { skip: process.platform !== 'win32' },
  () => {
    assert.equal(
      systemTar(process.env, 'win32').toLowerCase(),
      path.join(process.env.SystemRoot!, 'System32', 'tar.exe').toLowerCase(),
    );
  },
);

test('extracts a .tar.gz to absolute paths (with a GNU tar first on PATH on Windows)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'iwn-tar-'));
  const savedPath = process.env.PATH;
  try {
    mkdirSync(path.join(dir, 'src', 'include', 'node'), { recursive: true });
    writeFileSync(
      path.join(dir, 'src', 'include', 'node', 'node.h'),
      '// node.h\n',
    );
    const archive = path.join(dir, 'headers.tar.gz');
    execFileSync(systemTar(), [
      '-czf',
      archive,
      '-C',
      path.join(dir, 'src'),
      'include',
    ]);
    const gnu = GNU_TARS.find((d) => existsSync(path.join(d, 'tar.exe')));
    if (process.platform === 'win32' && gnu) {
      process.env.PATH = `${gnu}${path.delimiter}${savedPath}`;
    }
    const out = path.join(dir, 'out');
    mkdirSync(out);
    extractTarGz(archive, out);
    assert.equal(
      readFileSync(path.join(out, 'include', 'node', 'node.h'), 'utf8'),
      '// node.h\n',
    );
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
