/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fromSnapshot,
  loadSurface,
  toSnapshot,
  type SurfaceSnapshot,
} from '../src/surface.ts';
import { fakeSurface, tempDir, writeTree } from './helpers.ts';

const snapshot: SurfaceSnapshot = {
  ...toSnapshot(fakeSurface(), 'test'),
  generatedAt: '2026-01-01T00:00:00.000Z',
};
const PACKAGE = {
  'package.json': '{"name":"@iwer/native"}',
  'compat/data/surface-snapshot.json': JSON.stringify(snapshot),
};

test('an installed package, which has only the minified layers, resolves against its snapshot', async () => {
  const root = writeTree(tempDir(), {
    ...PACKAGE,
    'web/glue/dist/glue.min.js': 'globalThis.fetch = () => {};',
    'web/glue/dist/glue-subtle.min.js': '',
    'web/glue/dist/glue.NOTICES.txt': '',
  });
  const { surface, origin } = await loadSurface({ root });
  assert.equal(origin, 'snapshot 2026-01-01T00:00:00.000Z');
  assert.deepEqual(surface, fromSnapshot(snapshot));
});

test('a checkout with built layers is measured', async () => {
  const root = writeTree(tempDir(), {
    ...PACKAGE,
    'web/glue/dist/glue.js': 'globalThis.onlyInTheCheckout = () => {};',
  });
  const { surface, origin } = await loadSurface({ root });
  assert.match(origin, /^live/);
  assert.equal(surface.globals.get('onlyInTheCheckout'), 'web/glue');
});
