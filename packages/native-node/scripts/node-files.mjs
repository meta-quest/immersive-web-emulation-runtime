/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Downloads a file of a Node release (its headers, node.lib) and checks it against the release's SHASUMS256.txt, which
// comes from the same server: this catches a damaged or swapped file, not a compromised nodejs.org (the list's
// signature is not checked).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`build: ${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Puts `<dist>/<name>` at `file`; a file already there is kept only when it matches the list. */
export async function downloadNodeFile(dist, name, file) {
  const list = (await get(`${dist}/SHASUMS256.txt`)).toString('utf8');
  const expected = list
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, listed]) => listed === name)?.[0];
  if (!expected)
    throw new Error(`build: ${dist}/SHASUMS256.txt does not list ${name}`);
  if (existsSync(file) && sha256(readFileSync(file)) === expected) return;
  const bytes = await get(`${dist}/${name}`);
  if (sha256(bytes) !== expected)
    throw new Error(
      `build: ${dist}/${name} has the wrong SHA-256: expected ${expected}, got ${sha256(bytes)}`,
    );
  writeFileSync(file, bytes);
}
