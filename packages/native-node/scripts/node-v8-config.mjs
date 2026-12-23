/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Prints KEY=VALUE lines CMakeLists.txt reads at configure time: where the running Node's headers are, its V8
// version and module ABI, and the V8 defines its build used (the same ones node-gyp's common.gypi derives from
// process.config). A mismatch in these defines changes V8's object layout, so they are never hardcoded.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const vars = process.config.variables;
const defines = [];
if (vars.v8_enable_pointer_compression) defines.push('V8_COMPRESS_POINTERS');
if (vars.v8_enable_pointer_compression_shared_cage)
  defines.push('V8_COMPRESS_POINTERS_IN_SHARED_CAGE');
else if (vars.v8_enable_pointer_compression)
  defines.push('V8_COMPRESS_POINTERS_IN_ISOLATE_CAGE');
if (vars.v8_enable_31bit_smis_on_64bit_arch)
  defines.push('V8_31BIT_SMIS_ON_64BIT_ARCH');
if (vars.v8_enable_sandbox) defines.push('V8_ENABLE_SANDBOX');

const [major, minor] = process.versions.v8.split('.');
const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'),
);

const out = {
  INCLUDE_DIR: path.resolve(process.execPath, '..', '..', 'include', 'node'),
  VERSION: process.versions.node,
  V8_VERSION: process.versions.v8,
  V8_MAJOR_MINOR: `${major}.${minor}`,
  ABI: process.versions.modules,
  V8_DEFINES: defines.join(';'),
  NATIVE_NODE_VERSION: pkg.version,
};
for (const [key, value] of Object.entries(out)) console.log(`${key}=${value}`);
