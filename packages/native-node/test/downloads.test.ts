/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The build's downloads are checked: a source archive (scripts/fetch-third-party.sh) or a Node file
// (scripts/node-files.mjs) that is not the pinned one stops the build before anything of it is used.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error a plain .mjs module of the repository's scripts
import { downloadNodeFile } from '../scripts/node-files.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'iwn-downloads-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const script = fileURLToPath(
  new URL('../scripts/fetch-third-party.sh', import.meta.url),
);
const ALL =
  'freetype harfbuzz brotli stb libwebp libogg libvorbis dr_libs zlib sqlite'.split(
    ' ',
  );

for (const name of ['libwebp', 'libogg', 'zlib', 'sqlite']) {
  test(
    `fetch-third-party.sh refuses a changed ${name}`,
    { skip: process.platform === 'win32' && 'needs bash' },
    () => {
      // A curl and an unzip that deliver a well-formed archive with other contents.
      const bin = path.join(dir, `bin-${name}`);
      const out = path.join(dir, `out-${name}`);
      const other = path.join(dir, 'other', 'x');
      for (const d of [bin, other]) mkdirSync(d, { recursive: true });
      writeFileSync(path.join(other, 'evil.c'), 'int x;\n');
      writeFileSync(
        path.join(bin, 'curl'),
        `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ntar -czf "$2" -C "${path.dirname(other)}" x\n`,
      );
      writeFileSync(
        path.join(bin, 'unzip'),
        '#!/bin/sh\nmkdir sqlite-amalgamation-3530200\necho changed > sqlite-amalgamation-3530200/sqlite3.c\n',
      );
      for (const f of ['curl', 'unzip']) chmodSync(path.join(bin, f), 0o755);
      // Everything else is there already.
      for (const d of ALL)
        if (d !== name) mkdirSync(path.join(out, d), { recursive: true });
      const r = spawnSync('bash', [script, out], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      assert.equal(r.status, 1, r.stdout);
      assert.match(
        r.stderr,
        new RegExp(`${name}\\S* has the wrong SHA-256: expected [0-9a-f]{64}`),
      );
      assert.equal(existsSync(path.join(out, name)), false);
    },
  );
}

test(
  'fetch-third-party.sh refuses a changed stb_image.h, also in a folder with an older one',
  { skip: process.platform === 'win32' && 'needs bash' },
  () => {
    const bin = path.join(dir, 'bin-stb');
    const out = path.join(dir, 'out-stb');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, 'curl'),
      '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\necho changed > "$2"\n',
    );
    chmodSync(path.join(bin, 'curl'), 0o755);
    for (const d of ALL) mkdirSync(path.join(out, d), { recursive: true });
    writeFileSync(path.join(out, 'stb/stb_image.h'), 'older');
    const r = spawnSync('bash', [script, out], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(r.status, 1, r.stdout);
    assert.match(
      r.stderr,
      /stb_image\.h\.tmp has the wrong SHA-256: expected dfc2aadd/,
    );
    assert.equal(
      readFileSync(path.join(out, 'stb/stb_image.h'), 'utf8'),
      'older',
    );
  },
);

test("Node's headers and node.lib are checked against SHASUMS256.txt", async () => {
  const good = Buffer.from('node.lib');
  let served = good;
  const server = createServer((req, res) => {
    if (req.url === '/SHASUMS256.txt')
      res.end(
        `${'0'.repeat(64)}  node-v0-headers.tar.gz\n${createHash('sha256').update(good).digest('hex')}  win-x64/node.lib\n`,
      );
    else res.end(served);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const dist = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const file = path.join(dir, 'node.lib');
    served = Buffer.from('changed');
    await assert.rejects(
      downloadNodeFile(dist, 'win-x64/node.lib', file),
      /node\.lib has the wrong SHA-256/,
    );
    assert.equal(existsSync(file), false);
    await assert.rejects(
      downloadNodeFile(dist, 'win-arm64/node.lib', file),
      /does not list win-arm64\/node\.lib/,
    );
    served = good;
    await downloadNodeFile(dist, 'win-x64/node.lib', file);
    assert.deepEqual(readFileSync(file), good);
    // A damaged copy from an earlier run is replaced.
    writeFileSync(file, 'partial');
    await downloadNodeFile(dist, 'win-x64/node.lib', file);
    assert.deepEqual(readFileSync(file), good);
  } finally {
    server.close();
  }
});
