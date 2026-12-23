/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// localStorage's file on every host: it is rewritten once most of it is out of date, also on Windows, where a file that
// is open cannot be replaced; a store another process holds open keeps taking writes; a damaged one is moved aside.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeSupport } from '../src/index.ts';

const support = nativeSupport();
const skip = support.supported ? false : support.reason;
const root = mkdtempSync(path.join(tmpdir(), 'iwn-storage-'));
after(() => rmSync(root, { recursive: true, force: true }));
const fixture = fileURLToPath(
  new URL('./fixtures/storage.ts', import.meta.url),
);

function child(dir: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [fixture, dir, ...args], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}
const file = (dir: string) => path.join(dir, 'iwn', 'local-storage.kv');

/** Runs `body` while another process has the store of `dir` open. */
async function whileHeld(dir: string, body: () => void) {
  const holder = spawn(process.execPath, [fixture, dir, 'hold'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  try {
    body();
  } finally {
    holder.stdin.end();
    await exited;
  }
}

test('the file is rewritten when most of it is out of date', { skip }, () => {
  const dir = path.join(root, 'compact');
  child(dir, 'grow', '8', '200000');
  const { size } = statSync(file(dir));
  // One value of 400 kB is live; without rewriting the file holds all eight.
  assert.ok(size < 1_700_000, `${size} bytes`);
  assert.equal(existsSync(`${file(dir)}.tmp`), false);
  const read = child(dir, 'read');
  assert.equal(read.big, '7');
  assert.equal(read.after, 'yes');
});

test(
  'a store another process has open keeps every write',
  { skip },
  async () => {
    const dir = path.join(root, 'held');
    child(dir, 'read'); // creates it
    await whileHeld(dir, () => child(dir, 'grow', '8', '200000'));
    const read = child(dir, 'read');
    assert.equal(read.big, '7');
    assert.equal(read.after, 'yes');
  },
);

test(
  'a damaged store is moved aside, never cut to zero',
  { skip },
  async () => {
    const dir = path.join(root, 'damaged');
    mkdirSync(path.dirname(file(dir)), { recursive: true });
    writeFileSync(file(dir), 'not a store');
    child(dir, 'exit');
    assert.equal(readFileSync(`${file(dir)}.corrupt`, 'utf8'), 'not a store');
    assert.equal(child(dir, 'read').last, 'yes');
  },
);

test('a damaged store another process has open is kept', { skip }, async () => {
  const dir = path.join(root, 'damaged-held');
  await whileHeld(dir, () => {
    writeFileSync(file(dir), 'not a store');
    child(dir, 'read');
  });
  // Moved aside, or on Windows, which cannot move it now, left as it is and storage off for that process.
  const kept = [`${file(dir)}.corrupt`, file(dir)].find((f) => existsSync(f))!;
  assert.equal(readFileSync(kept, 'utf8'), 'not a store');
});

test('process.exit() right after a change saves it', { skip }, () => {
  const dir = path.join(root, 'exit');
  child(dir, 'exit');
  assert.equal(child(dir, 'read').last, 'yes');
});
