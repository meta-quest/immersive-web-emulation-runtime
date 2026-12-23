/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The JS origin check (NET-5): the allowlist and the cleartext rule.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkOrigin, parseAllowlist } from '../src/allowlist.ts';

const list = parseAllowlist([
  'https://cdn.example.com',
  'https://*.assets.example',
]);

test('allowlisted https origins pass, others are not listed', () => {
  assert.equal(
    checkOrigin(list, new URL('https://cdn.example.com/a.glb'), false),
    'allowed',
  );
  assert.equal(
    checkOrigin(list, new URL('https://x.assets.example/b.png'), false),
    'allowed',
  );
  assert.equal(
    checkOrigin(list, new URL('https://other.example/c'), false),
    'not-listed',
  );
});

test('cleartext is refused except to loopback in debug builds', () => {
  assert.equal(
    checkOrigin(list, new URL('http://cdn.example.com/a'), true),
    'cleartext',
  );
  assert.equal(
    checkOrigin(list, new URL('http://127.0.0.1:5173/a'), false),
    'cleartext',
  );
  assert.equal(
    checkOrigin(list, new URL('http://127.0.0.1:5173/a'), true),
    'not-listed',
  );
});

test('an empty allowlist refuses every other origin', () => {
  for (const url of [
    'https://other.example/c',
    'https://localhost:8081/c',
    'wss://socket.example/ws',
  ])
    assert.equal(checkOrigin([], new URL(url), true), 'not-listed');
  for (const url of ['http://cdn.example.com/a', 'ws://socket.example/ws'])
    assert.equal(checkOrigin([], new URL(url), true), 'cleartext');
});
