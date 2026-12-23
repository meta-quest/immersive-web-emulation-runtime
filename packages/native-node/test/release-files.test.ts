/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// scripts/release-files.mjs: a release takes only the untouched artifacts of one workflow run, built from the checkout's
// sources and version.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
// @ts-expect-error a plain .mjs module of the repository's scripts
import * as release from '../scripts/release-files.mjs';

interface Entry {
  platform: string;
  version: string;
  commit: string;
  run: string;
  sources: string;
  archive: { name: string; sha256: string };
  bundle: string;
  addons: Record<string, string>;
}
interface Staged {
  version: string;
  sources: string;
  files: Record<string, Record<string, string>>;
}
const { PLATFORMS, differences, sourceHash, sums, verify } = release as {
  PLATFORMS: string[];
  differences(staged: Staged, packages: string, only?: string): string[];
  sourceHash(packages?: string): string;
  sums(entry: Entry): string[];
  verify(dir: string, sums: string): { problems: string[] };
};
const root = mkdtempSync(path.join(tmpdir(), 'iwn-release-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');
const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

let runs = 0;
/** A run's artifacts; `edit` changes a platform's record before it is written. Returns the folder and the page's lines. */
function run(edit: (entry: Entry) => void = () => {}) {
  const dir = path.join(root, `run-${runs++}`);
  const lines: string[] = [];
  for (const platform of PLATFORMS) {
    const archive = `iwer-angle-${platform}-0.1.0.tar.gz`;
    const addon = path.join(
      dir,
      `native-node-${platform}/packages/native-node/prebuilds/${platform}/node-137/iwn_native.node`,
    );
    mkdirSync(path.join(dir, `angle-${platform}`), { recursive: true });
    mkdirSync(path.dirname(addon), { recursive: true });
    writeFileSync(path.join(dir, `angle-${platform}`, archive), platform);
    writeFileSync(addon, `addon ${platform}`);
    const entry: Entry = {
      platform,
      version,
      commit: 'c',
      run: '1',
      sources: sourceHash(),
      archive: { name: archive, sha256: sha256(platform) },
      bundle: sha256('b'),
      addons: { 'node-137': sha256(`addon ${platform}`) },
    };
    lines.push(...sums(entry));
    edit(entry);
    writeFileSync(
      path.join(dir, `native-node-${platform}`, 'release-record.json'),
      JSON.stringify(entry),
    );
  }
  return { dir, page: lines.join('\n') };
}
const windows = (change: (entry: Entry) => void) => (entry: Entry) => {
  if (entry.platform === 'win32-x64') change(entry);
};

test('the artifacts of one run pass', () => {
  const { dir, page } = run();
  assert.deepEqual(verify(dir, page).problems, []);
});

const refused: Array<[string, RegExp, () => { dir: string; page: string }]> = [
  [
    'an addon changed after the run',
    /win32-x64: the addon is not the file/,
    () => {
      const r = run();
      writeFileSync(
        path.join(
          r.dir,
          'native-node-win32-x64/packages/native-node/prebuilds/win32-x64/node-137/iwn_native.node',
        ),
        'other',
      );
      return r;
    },
  ],
  [
    'an addon changed together with its record',
    /win32-x64\/node-137\/iwn_native\.node is another file than the run page/,
    () => {
      const r = run(
        windows((entry) => (entry.addons['node-137'] = sha256('other'))),
      );
      writeFileSync(
        path.join(
          r.dir,
          'native-node-win32-x64/packages/native-node/prebuilds/win32-x64/node-137/iwn_native.node',
        ),
        'other',
      );
      return r;
    },
  ],
  [
    'a changed bundle archive',
    /linux-x64: iwer-angle-linux-x64-0\.1\.0\.tar\.gz is not the file/,
    () => {
      const r = run();
      writeFileSync(
        path.join(r.dir, 'angle-linux-x64/iwer-angle-linux-x64-0.1.0.tar.gz'),
        'other',
      );
      return r;
    },
  ],
  [
    'a platform whose job failed',
    /darwin-arm64: no release-record\.json/,
    () => {
      const r = run();
      rmSync(
        path.join(r.dir, 'native-node-darwin-arm64', 'release-record.json'),
      );
      return r;
    },
  ],
  [
    'another version',
    /win32-x64: built as version 1\.0\.0/,
    () => run(windows((entry) => (entry.version = '1.0.0'))),
  ],
  [
    'other sources',
    /win32-x64: built from other sources/,
    () => run(windows((entry) => (entry.sources = 'x'))),
  ],
  [
    'artifacts of two runs',
    /not from one run: different run/,
    () => run(windows((entry) => (entry.run = '2'))),
  ],
  [
    'an empty list from the run page',
    /linux-x64: .* is not in the run page's SHA-256 list/,
    () => ({ ...run(), page: '' }),
  ],
];
for (const [what, message, make] of refused) {
  test(`${what}: refused`, () => {
    const { dir, page } = make();
    assert.match(verify(dir, page).problems.join('\n'), message);
  });
}

/** A packages/ folder as `stage` leaves it, and what `stage` recorded. */
function stagedPackages() {
  const packages = path.join(root, `packages-${runs++}`);
  const put = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(packages, file)), { recursive: true });
    writeFileSync(path.join(packages, file), text);
  };
  for (const file of [
    'native/runtime/a.cc',
    'native-node/src/addon.cc',
    'native-node/CMakeLists.txt',
    'native-node/scripts/build.mjs',
    'native-node/scripts/fetch-third-party.sh',
    'angle/build.sh',
    'angle/inventory.py',
    'angle/pins.env',
  ])
    put(file, file);
  put('native-node/package.json', '{"version":"1.0.0"}');
  const files: Staged['files'] = { 'native-node/prebuilds': {} };
  for (const platform of PLATFORMS) {
    const addon = `${platform}/node-137/iwn_native.node`;
    put(`native-node/prebuilds/${addon}`, platform);
    files['native-node/prebuilds']![addon] = sha256(platform);
    files[`angle-${platform}/bundle`] = {};
    for (const file of ['BUNDLE.files', 'licenses/ANGLE.txt', 'libEGL']) {
      put(`angle-${platform}/bundle/${file}`, file);
      files[`angle-${platform}/bundle`]![file] = sha256(file);
    }
  }
  const staged = {
    version: '1.0.0',
    sources: sourceHash(packages),
    files,
  };
  return { packages, put, staged };
}

test('packages as staged pass', () => {
  const { packages, staged } = stagedPackages();
  assert.deepEqual(differences(staged, packages), []);
});

const changes: Array<[string, string, string]> = [
  [
    'an addon of another platform, built here',
    'native-node/prebuilds/darwin-x64/node-137/iwn_native.node',
    'was not staged',
  ],
  [
    'an addon for another Node, built here',
    'native-node/prebuilds/linux-x64/node-147/iwn_native.node',
    'was not staged',
  ],
  [
    'an extra file next to a staged addon',
    'native-node/prebuilds/win32-x64/node-137/vcruntime140.dll',
    'was not staged',
  ],
  [
    'a rebuilt addon',
    'native-node/prebuilds/linux-x64/node-137/iwn_native.node',
    'is not the staged file',
  ],
  [
    'an extra library in a bundle',
    'angle-linux-x64/bundle/libextra.so',
    'was not staged',
  ],
  [
    'a changed license text in a bundle',
    'angle-darwin-arm64/bundle/licenses/ANGLE.txt',
    'is not the staged file',
  ],
];
for (const [what, file, problem] of changes) {
  test(`${what}: refused`, () => {
    const { packages, put, staged } = stagedPackages();
    put(file, 'built here');
    assert.deepEqual(differences(staged, packages), [
      `packages/${file} ${problem}`,
    ]);
  });
}

test('a missing file, other sources and another version: refused', () => {
  const { packages, put, staged } = stagedPackages();
  rmSync(path.join(packages, 'angle-win32-x64/bundle/libEGL'));
  put('native-node/src/addon.cc', 'changed');
  put('native-node/package.json', '{"version":"1.0.1"}');
  assert.deepEqual(differences(staged, packages), [
    'staged for version 1.0.0, this checkout is 1.0.1',
    "staged for other sources than this checkout's",
    'packages/angle-win32-x64/bundle/libEGL is missing',
  ]);
});

test("one platform's bundle is checked alone", () => {
  const { packages, put, staged } = stagedPackages();
  put('angle-linux-x64/bundle/extra', 'x');
  assert.deepEqual(differences(staged, packages, 'win32-x64'), []);
  assert.equal(differences(staged, packages, 'linux-x64').length, 1);
});
