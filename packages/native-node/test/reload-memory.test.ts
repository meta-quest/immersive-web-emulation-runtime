/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Reloading a page in the same isolate frees the page it replaces: no module keeps a handle on the old page (the image
// module holds the page's context until the next page registers).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeSupport } from '../src/index.ts';

const support = nativeSupport();

test(
  'a reload frees the page it replaces',
  { skip: support.supported ? false : support.reason },
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iwn-reload-'));
    try {
      const child = spawnSync(
        process.execPath,
        [
          '--expose-gc',
          fileURLToPath(new URL('./fixtures/reload.ts', import.meta.url)),
          dir,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.trim(), '0', 'replaced pages still in memory');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
