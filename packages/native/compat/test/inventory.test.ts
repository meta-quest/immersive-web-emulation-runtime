/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The API inventory and the feature declaration the compat check reads. The CLI and pack-gate tests live with the
// `iwer-native` CLI in @iwer/native-metavr (test/compat-cli.test.ts).
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { declaredFeatures } from '../src/cli.ts';
import { buildInventory } from '../src/inventory.ts';
import { scanDist } from '../src/scan.ts';
import { fromSnapshot, toSnapshot } from '../src/surface.ts';
import { measuredSurface, parseKey, resolve } from '../src/providers.ts';
import { tempDir, writeTree } from './helpers.ts';

test('inventory: layers measured in order, protocol-checked bundles retried, source fallback', () => {
  const root = writeTree(tempDir(), {
    'runtime/core/js/bootstrap.js':
      '(function (natives, g) { g.setTimeout = function setTimeout() {}; })',
    'web/glue/dist/glue.js':
      'globalThis.URL = class URL { get href() { return ""; } }; globalThis.navigator = { platform: "x" };',
    'web/audio/dist/audio.js':
      'if (__iwn.audio.protocolVersion !== 3) throw new Error("iwn.audio protocol mismatch: native " + __iwn.audio.protocolVersion + ", JS 3"); globalThis.AudioContext = class AudioContext { createGain() {} };',
    'web/webgl/dist/webgl.js':
      'globalThis.WebGL2RenderingContext = class { drawElements() {} }; const EXTS = ["OVR_multiview2", "EXT_color_buffer_float"];',
    'web/dom/src/index.ts': 'export class HTMLDivElement { appendChild() {} }',
  });
  const inv = buildInventory(root);
  const by = Object.fromEntries(inv.layers.map((l) => [l.layer, l]));
  assert.deepEqual(
    inv.layers.map((l) => l.layer),
    ['v8', 'runtime/core', 'web/glue', 'web/audio', 'web/dom', 'web/webgl'],
  );
  assert.ok(by.v8!.globals.includes('Intl'));
  assert.deepEqual(by['runtime/core']!.globals, ['setTimeout']);
  assert.ok(by['web/glue']!.members.includes('URL.href'));
  assert.ok(by['web/glue']!.members.includes('navigator.platform'));
  assert.equal(by['web/audio']!.how, 'eval');
  assert.ok(by['web/audio']!.members.includes('AudioContext.createGain'));
  assert.ok(
    !by['web/audio']!.members.some((m) => m.endsWith('.hasOwnProperty')),
  ); // the context's Object.prototype ends the walk
  assert.equal(by['web/dom']!.how, 'source');
  assert.ok(by['web/dom']!.tokens!.includes('HTMLDivElement'));
  assert.deepEqual(by['web/webgl']!.tokens, [
    'EXT_color_buffer_float',
    'OVR_multiview2',
  ]);
  // snapshot round trip
  const s = measuredSurface(inv, ['XRSession']);
  const back = fromSnapshot(JSON.parse(JSON.stringify(toSnapshot(s, 'test'))));
  assert.equal(back.globals.get('AudioContext'), 'web/audio');
  assert.equal(back.extNames.get('OVR_multiview2'), 'web/webgl');
  assert.ok(back.iwer.has('XRSession'));
});

test('inventory: opt-in preludes and natives do not count; constructor stubs are recorded; window aliases are skipped', () => {
  const root = writeTree(tempDir(), {
    'web/glue/dist/glue.js':
      'globalThis.frames = globalThis; globalThis.top = globalThis; globalThis.EventTarget = class EventTarget {};',
    // installs WebSocket only over the opt-in transport, like web/net
    'web/net/dist/net.js':
      'const n = __iwn.net; globalThis.fetch = function fetch() {}; if (typeof n.wsConnect === "function" && typeof n.wsSend === "function") globalThis.WebSocket = class WebSocket {};',
    'web/storage/dist/storage.js':
      'globalThis.localStorage = { getItem() {} };',
    'web/storage/dist/idb.js':
      'globalThis.indexedDB = { open() {} }; globalThis.caches = { open() {} };',
    'web/audio/dist/audio.js':
      'function unsupportedNode(name) { return class { constructor() { throw new DOMException(name + " is not supported", "NotSupportedError"); } }; } globalThis.GainNode = class GainNode { constructor() {} }; globalThis.WaveShaperNode = unsupportedNode("WaveShaperNode");',
  });
  const inv = buildInventory(root);
  const all = inv.layers.flatMap((l) => l.globals);
  assert.ok(
    all.includes('fetch') && !all.includes('WebSocket'),
    'no WebSocket without the opt-in transport',
  );
  assert.ok(
    all.includes('localStorage') &&
      !all.includes('indexedDB') &&
      !all.includes('caches'),
    'idb.js is an opt-in prelude',
  );
  const audio = inv.layers.find((l) => l.layer === 'web/audio')!;
  assert.deepEqual(audio.stubs, ['WaveShaperNode']);
  assert.ok(
    !inv.layers.some((l) => l.members.some((m) => /^(frames|top)\./.test(m))),
    'window aliases are not walked',
  );
  const s = measuredSurface(inv, []);
  const r = (k: string) => resolve(parseKey(k), s);
  // a stub of an alpha-later API is the alpha gate: "later" (a warning), still marked as a stub
  assert.equal(r('new WaveShaperNode').status, 'later');
  assert.equal(r('new WaveShaperNode').stub, true);
  assert.equal(r('new GainNode').status, 'provided');
  assert.equal(r('new WebSocket').status, 'unsupported');
  assert.equal(r('IDBFactory.open()').status, 'unsupported');
});

test('cli: declaredFeatures resolves the features as pack does (native.features, else derived; AR mode -> passthrough)', () => {
  const dist = {
    'dist/index.html': '<html></html>',
    'dist/assets/a.js': 'navigator.mediaDevices.getUserMedia({video:true})',
  };
  const ar = writeTree(tempDir(), {
    ...dist,
    'iwsdk.config.json': JSON.stringify({
      world: { xr: { mode: 'ar', features: { hitTest: { required: true } } } },
    }),
  });
  const scan = (root: string) => scanDist(path.join(root, 'dist'));
  assert.deepEqual([...declaredFeatures(ar, scan(ar))].sort(), [
    'camera',
    'hitTest',
    'passthrough',
  ]);
  const explicit = writeTree(tempDir(), {
    ...dist,
    'iwsdk.config.json': JSON.stringify({
      world: { xr: { mode: 'ar' } },
      native: {
        packageId: 'com.a.b',
        features: { handTracking: true, anchors: false },
      },
    }),
  });
  assert.deepEqual(
    [...declaredFeatures(explicit, scan(explicit))],
    ['handTracking'],
  );
  // what pack resolved wins over the file
  assert.deepEqual(
    [
      ...declaredFeatures(ar, scan(ar), {
        names: ['passthrough'],
        derived: false,
      }),
    ],
    ['passthrough'],
  );
});
