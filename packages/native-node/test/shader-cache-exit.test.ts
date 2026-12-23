/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// A process that exits while programs are linking still leaves one good shader cache file. A link that finished during
// eglTerminate used to start a writer nobody waited for: it renamed its temporary file to whatever the freed path
// held (a file of a few random bytes in the working directory), or left it behind.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeSupport } from '../src/index.ts';

const support = nativeSupport();
const RUNS = Number(process.env.IWN_EXIT_RUNS ?? 24);
const child = fileURLToPath(
  new URL('./fixtures/exit-while-linking.ts', import.meta.url),
);

/** What one exit left behind that it should not have. */
async function exitOnce(dir: string, programs: number): Promise<string[]> {
  const cwd = path.join(dir, 'cwd');
  const cache = path.join(dir, 'cache');
  for (const d of [cwd, cache]) mkdirSync(d, { recursive: true });
  const [code, signal] = await new Promise<[number | null, string | null]>(
    (resolve) =>
      spawn(
        process.execPath,
        [child, path.join(dir, 's'), cache, `${programs}`],
        {
          cwd,
          stdio: 'ignore',
        },
      ).once('exit', (...how) => resolve(how)),
  );
  const problems: string[] = [];
  if (code !== 0) problems.push(`exit ${code} ${signal}`);
  for (const file of readdirSync(cwd))
    problems.push(`stray file ${JSON.stringify(file)}`);
  const files = readdirSync(cache).filter((f) => f !== 'mesa');
  if (files.join() !== 'iwn-gl-blobs.bin')
    problems.push(`cache holds [${files.join(', ')}]`);
  else if (
    readFileSync(path.join(cache, files[0]!)).toString('latin1', 0, 8) !==
    'IWNBLOB1'
  )
    problems.push('the cache file is not a cache');
  return problems;
}

test(
  'exiting while programs link leaves one good shader cache file and nothing else',
  { skip: support.supported ? false : support.reason },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'iwn-exit-'));
    const problems: string[] = [];
    let next = 0;
    const lane = async () => {
      while (next < RUNS) {
        const run = next++;
        const programs = 1 + (run % 12);
        for (const p of await exitOnce(path.join(root, `${run}`), programs))
          problems.push(`run ${run} (${programs} programs): ${p}`);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(8, availableParallelism()) }, lane),
    );
    assert.deepEqual(problems, []);
    rmSync(root, { recursive: true, force: true });
  },
);

test(
  'temporary files of sessions that were killed are removed after an hour, and nothing else is',
  { skip: support.supported ? false : support.reason },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iwn-cache-stale-'));
    try {
      const cache = path.join(dir, 'cache');
      mkdirSync(cache);
      const age = (name: string, minutes: number) => {
        const file = path.join(cache, name);
        writeFileSync(file, 'partial');
        const at = Date.now() / 1000 - minutes * 60;
        utimesSync(file, at, at);
      };
      const stale = ['iwn-gl-blobs.bin.1.tmp', 'iwn-gl-blobs.bin.4194304.tmp'];
      const kept = [
        'iwn-gl-blobs.bin..tmp',
        'iwn-gl-blobs.bin.12.tmp.bak',
        'iwn-gl-blobs.bin.12x.tmp',
        'iwn-gl-blobs.bin.tmp',
        'my-iwn-gl-blobs.bin.12.tmp',
        'other.12.tmp',
      ];
      for (const name of [...stale, ...kept]) age(name, 90);
      age('iwn-gl-blobs.bin.77.tmp', 30); // maybe a session's write in progress
      await exitOnce(dir, 1);
      assert.deepEqual(
        readdirSync(cache)
          .filter((f) => f !== 'mesa')
          .sort(),
        [...kept, 'iwn-gl-blobs.bin', 'iwn-gl-blobs.bin.77.tmp'].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
