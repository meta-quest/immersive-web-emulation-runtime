/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Loads the page and reloads it in the same process a few times, each page decoding an image, then prints how many of
// the replaced pages the garbage collector could not free (reload-memory.test.ts). argv: <storage dir>; needs
// --expose-gc.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestRealm } from '../harness.ts';

const [storageDir] = process.argv.slice(2) as [string];
const webp = readFileSync(new URL('./red-green-8x4.webp', import.meta.url));
const pages: WeakRef<object>[] = [];

/** One page; nothing outside it keeps a reference once this returns. */
async function load(): Promise<void> {
  const realm = createTestRealm({ storageDir });
  pages.push(new WeakRef(realm.global));
  realm.global.__webp = realm.run<(b: number[]) => ArrayBuffer>(
    '(bytes) => new Uint8Array(bytes).buffer',
  )([...webp]);
  const width = await realm.run<Promise<number>>(
    "createImageBitmap(new Blob([__webp], { type: 'image/webp' })).then((b) => b.width)",
  );
  if (width !== 8) throw new Error(`decoded a width of ${width}`);
  realm.close();
}

for (let i = 0; i < 4; i++) await load();
for (let i = 0; i < 20; i++) {
  await sleep(10);
  globalThis.gc!();
}
// The last page is still the current one.
console.log(pages.slice(0, -1).filter((p) => p.deref()).length);
