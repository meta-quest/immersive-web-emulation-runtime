/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

test("whatwg-url's own imports are recognised with either path separator", async () => {
  const { fromWhatwgUrl } = (await import(
    new URL('../build.mjs', import.meta.url).href
  )) as { fromWhatwgUrl: (importer: string) => boolean };
  assert.equal(
    fromWhatwgUrl('/r/node_modules/whatwg-url/lib/url-state-machine.js'),
    true,
  );
  assert.equal(
    fromWhatwgUrl('D:\\r\\node_modules\\whatwg-url\\lib\\url.js'),
    true,
  );
  assert.equal(fromWhatwgUrl('/r/web/glue/src/url.ts'), false);
});
