/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Frame pacing for hosts without a swap chain (the Node runtime): fenceFrame() marks a frame's GL work,
// framesDone() polls whether the next frame may start, waitForFrames() blocks for it. The APK never calls them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installWebGL } from '../install.ts';
import {
  fenceFrame,
  framesDone,
  framesInFlight,
  waitForFrames,
} from '../host.ts';
import { createFakeNatives } from './fake-natives.ts';
import { realInstall, SKIP_REAL } from './real-gl.ts';

const TIMEOUT_EXPIRED = 0x911b;
const ALREADY_SIGNALED = 0x911a;

test('fake GL: a frame stays in flight until its fence signals', () => {
  const fake = createFakeNatives();
  const n = fake.natives as unknown as Record<
    string,
    (...a: unknown[]) => unknown
  >;
  let signaled = false;
  const deleted: unknown[] = [];
  n.clientWaitSync = () => (signaled ? ALREADY_SIGNALED : TIMEOUT_EXPIRED);
  n.deleteSync = (id: unknown) => void deleted.push(id);
  const inst = installWebGL({} as Record<string, unknown>, fake.natives);
  inst.createContext({ width: 4, height: 4 }, 'webgl2');

  // Drain whatever earlier tests in this process left.
  signaled = true;
  framesDone(1);
  signaled = false;
  deleted.length = 0;

  fenceFrame();
  assert.equal(framesInFlight(), 1);
  assert.equal(framesDone(1), false, 'the next frame must wait');
  assert.equal(framesInFlight(), 1, 'an unsignaled fence is kept');
  assert.equal(framesDone(2), true, 'two in flight allowed: may start');

  signaled = true;
  assert.equal(framesDone(1), true);
  assert.equal(framesInFlight(), 0);
  assert.ok(deleted.length >= 1, 'signaled fences are deleted');

  fenceFrame();
  assert.ok(waitForFrames(1, 1000) >= 0);
  assert.equal(framesInFlight(), 0);
});

test('fake GL: the fence of a lost context is deleted through a live one', () => {
  const fake = createFakeNatives();
  const n = fake.natives as unknown as Record<
    string,
    (...a: unknown[]) => unknown
  >;
  const deleted: unknown[] = [];
  n.clientWaitSync = () => ALREADY_SIGNALED;
  n.deleteSync = (id: unknown) => void deleted.push(id);
  const inst = installWebGL({} as Record<string, unknown>, fake.natives);
  const lost = inst.createContext(
    { width: 4, height: 4 },
    'webgl2',
  ) as unknown as Record<string, any>;
  inst.createContext({ width: 4, height: 4 }, 'webgl2');
  framesDone(1);
  deleted.length = 0;
  fenceFrame();
  const fences = deleted.length;
  lost.getExtension('WEBGL_lose_context').loseContext();
  assert.equal(framesDone(1), true);
  assert.equal(framesInFlight(), 0);
  // Every fence of that frame is deleted, the lost context's too (through the live context).
  assert.ok(deleted.length - fences >= 2);
});

test(
  'real GL: the fence of a drawn frame signals',
  { skip: SKIP_REAL },
  async () => {
    const inst = realInstall()!;
    const gl = inst.createContext(
      { width: 256, height: 256 },
      'webgl2',
    ) as unknown as Record<string, (...a: unknown[]) => unknown> &
      Record<string, number>;
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    fenceFrame();
    const deadline = Date.now() + 10_000;
    while (!framesDone(1) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(framesInFlight(), 0);
  },
);
