#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Builds iwn_native.node for the Node running this script and puts it where the package looks for it,
// prebuilds/<platform>-<arch>/node-<abi>/iwn_native.node. The ANGLE bundle it renders WebGL with is a package of its
// own (@iwer/angle-<platform>, packages/angle).
//
//   IWN_THIRD_PARTY_DIR=<dir> IWN_ANGLE_DIR=<bundle> node scripts/build.mjs [--build-dir <dir>] [--jobs <n>] [--debug]
//
// Needs CMake >= 3.22, Ninja, a C++20 compiler, the third-party sources README.md lists
// (scripts/fetch-third-party.sh downloads them) and an ANGLE bundle for its headers
// (packages/angle/build.sh). No system EGL/GLES is used.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { systemTar } from '../../angle/tar.mjs';
import { downloadNodeFile } from './node-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    'build-dir': { type: 'string', default: path.join(root, 'build') },
    'third-party': { type: 'string' },
    angle: { type: 'string' },
    jobs: {
      type: 'string',
      default: String(Math.min(16, os.availableParallelism())),
    },
    debug: { type: 'boolean', default: false },
  },
});

const thirdParty = values['third-party'] ?? process.env.IWN_THIRD_PARTY_DIR;
if (!thirdParty || !existsSync(thirdParty)) {
  console.error(
    'build: set IWN_THIRD_PARTY_DIR (or --third-party) to the third-party source directory; see README.md, Building',
  );
  process.exit(2);
}
// The EGL/GLES headers the addon compiles against: those of the bundle it will load (IWN_ANGLE_DIR, else this
// platform's installed @iwer/angle-<platform> package).
let angleDir = values.angle ?? process.env.IWN_ANGLE_DIR;
if (!angleDir) {
  try {
    angleDir = path.join(
      path.dirname(
        createRequire(import.meta.url).resolve(
          `@iwer/angle-${process.platform}-${process.arch}/package.json`,
        ),
      ),
      'bundle',
    );
  } catch {
    angleDir = undefined;
  }
}
if (!angleDir || !existsSync(path.join(angleDir, 'include', 'EGL', 'egl.h'))) {
  console.error(
    `build: no ANGLE bundle with include/EGL: set IWN_ANGLE_DIR (or --angle) to one (packages/angle/build.sh), or build packages/angle-${process.platform}-${process.arch}`,
  );
  process.exit(2);
}
const jobs = Math.max(1, Math.min(16, Number(values.jobs) || 1)); // never unbounded: the build links large objects

// Windows: Node ships neither its headers nor node.lib there. IWN_NODE_HEADERS_DIR (a directory with include/node) and
// IWN_NODE_LIB name local copies; otherwise they are downloaded for the running Node from nodejs.org, as node-gyp
// does, and checked against the release's SHASUMS256.txt. The compiler is clang-cl (CC/CXX override it), run in a
// Visual Studio x64 developer environment.
const windowsArgs = [];
if (process.platform === 'win32') {
  const version = process.versions.node;
  const cache = path.join(root, 'build', `node-v${version}`);
  let headers = process.env.IWN_NODE_HEADERS_DIR;
  let nodeLib = process.env.IWN_NODE_LIB;
  if (!headers || !nodeLib) {
    mkdirSync(cache, { recursive: true });
    const dist = `https://nodejs.org/dist/v${version}`;
    if (!headers) {
      const tgz = path.join(cache, 'headers.tar.gz');
      await downloadNodeFile(dist, `node-v${version}-headers.tar.gz`, tgz);
      // System32's tar: Git Bash's GNU tar reads an absolute D:\ path as a remote host (../../angle/tar.mjs)
      execFileSync(
        systemTar(),
        ['-xzf', tgz, '-C', cache, '--strip-components=1'],
        {
          stdio: 'inherit',
        },
      );
      headers = cache;
    }
    if (!nodeLib) {
      nodeLib = path.join(cache, 'node.lib');
      await downloadNodeFile(dist, `win-${process.arch}/node.lib`, nodeLib);
    }
  }
  windowsArgs.push(
    `-DNODE_INCLUDE_DIR=${path.resolve(headers, 'include', 'node')}`,
    `-DNODE_LIB=${path.resolve(nodeLib)}`,
    `-DCMAKE_C_COMPILER=${process.env.CC ?? 'clang-cl'}`,
    `-DCMAKE_CXX_COMPILER=${process.env.CXX ?? 'clang-cl'}`,
  );
}
const buildDir = path.resolve(values['build-dir']);
const run = (cmd, args) =>
  execFileSync(cmd, args, { stdio: 'inherit', cwd: root });

run('cmake', [
  '-S',
  root,
  '-B',
  buildDir,
  '-G',
  'Ninja',
  `-DCMAKE_BUILD_TYPE=${values.debug ? 'Debug' : 'Release'}`,
  `-DIWN_THIRD_PARTY_DIR=${path.resolve(thirdParty)}`,
  `-DIWN_ANGLE_DIR=${path.resolve(angleDir)}`,
  `-DNODE_EXECUTABLE=${process.execPath}`,
  ...windowsArgs,
]);
run('ninja', ['-C', buildDir, '-j', String(jobs), 'iwn_native_node']);

const out = path.join(
  root,
  'prebuilds',
  `${process.platform}-${process.arch}`,
  `node-${process.versions.modules}`,
);
mkdirSync(out, { recursive: true });
copyFileSync(
  path.join(buildDir, 'iwn_native.node'),
  path.join(out, 'iwn_native.node'),
);
console.log(
  `build: ${path.relative(root, path.join(out, 'iwn_native.node'))} (Node ${process.versions.node}, ABI ${process.versions.modules})`,
);
