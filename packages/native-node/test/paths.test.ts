/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Folder names a user can have: letters outside ASCII (C:\\Users\\Zoë), spaces, parents that do not exist yet, and on
// Windows both separators. The addon, the ANGLE libraries, the fonts, the shader cache and localStorage all have to be
// found there. Windows' narrow file calls read these paths in the system's code page and found nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeSupport, resolveNativeArtifacts } from '../src/index.ts';

const support = nativeSupport();
const skip = support.supported ? false : support.reason;
const tmp = mkdtempSync(path.join(tmpdir(), 'iwn-paths-'));
// Not rmSync: on Windows, Node 24.10's leaves folders with such names in place.
after(() => rm(tmp, { recursive: true, force: true }));

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true }))
    if (e.isDirectory())
      copyDir(path.join(from, e.name), path.join(to, e.name));
    else copyFileSync(path.join(from, e.name), path.join(to, e.name));
}

for (const [n, name] of ['Zoë', '測試 プロジェクト', 'with space'].entries()) {
  test(`everything works under "${name}"`, { skip }, () => {
    const artifacts = resolveNativeArtifacts();
    const parent = path.join(tmp, String(n));
    const root = path.join(parent, name);
    copyDir(artifacts.angleDir, path.join(root, 'angle'));
    copyDir(
      artifacts.canvas2dFontDir,
      path.join(root, 'assets', path.basename(artifacts.canvas2dFontDir)),
    );
    mkdirSync(path.join(root, 'cache'));
    const addon = path.join(root, 'iwn_native.node');
    copyFileSync(artifacts.addonPath, addon);
    const separators = process.platform === 'win32' ? ['\\', '/'] : ['/'];
    for (const [i, sep] of separators.entries()) {
      const storage = [root, `new${i}`, 'dëep', 'store'].join(sep);
      const r = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('./fixtures/paths.ts', import.meta.url)),
          root,
          storage,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            IWN_ANGLE_DIR: path.join(root, 'angle'),
            IWER_NATIVE_NODE_ADDON: addon,
          },
        },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), {
        px: [0, 255, 0, 255],
        ink: true,
      });
      assert.ok(existsSync(path.join(storage, 'iwn', 'local-storage.kv')));
    }
    assert.ok(existsSync(path.join(root, 'cache', 'iwn-gl-blobs.bin')));
    // Nothing went to a folder with a garbled name.
    assert.deepEqual(readdirSync(parent), [name]);
  });
}
