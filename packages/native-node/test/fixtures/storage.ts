/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Child process of storage.test.ts and paths.test.ts. argv: <storage dir> <command> [...]
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestRealm } from '../harness.ts';

const [storageDir, command, ...rest] = process.argv.slice(2) as string[];
const realm = createTestRealm({ storageDir: storageDir! });
const set = (key: string, value: string) =>
  realm.run(`localStorage.setItem('${key}', '${value}')`);
switch (command) {
  case 'grow': // <writes> <characters>: rewrites one key, each write saved on its own
    for (let i = 0; i < Number(rest[0]); i++) {
      set('big', String(i % 10).repeat(Number(rest[1])));
      await sleep(400);
    }
    set('after', 'yes');
    await sleep(400);
    break;
  case 'hold': // keeps the store open until its input ends
    process.stdout.write('open\n');
    for await (const _ of process.stdin);
    break;
  case 'exit': // leaves at once
    set('last', 'yes');
    process.exit(0);
}
console.log(
  JSON.stringify({
    big: realm.run("(localStorage.getItem('big') ?? '').slice(0, 1)"),
    after: realm.run("localStorage.getItem('after')"),
    last: realm.run("localStorage.getItem('last')"),
    logs: realm.logs,
  }),
);
realm.close();
