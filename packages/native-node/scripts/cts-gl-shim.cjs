/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The CTS harness loads `require(IWN_GL_ADDON).gl`: give it this package's gl natives, registered into the
// harness process's own context (as the standalone GL test addon did).
const addon = require(process.env.IWN_NATIVE_NODE_ADDON_PATH);
module.exports = { gl: addon.install(globalThis, ['image', 'gl']).gl };
