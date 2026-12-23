/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The ANGLE bundles' license inventory (packages/angle/inventory.py) never passes over sources in silence: a failing
// or empty ninja query stops it, and the files of the work directory are scanned wherever that directory is, also
// under a folder that otherwise holds the host's own headers (/opt, /usr). Runs on a synthetic build.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const angle = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../angle',
);
const dir = mkdtempSync(path.join(tmpdir(), 'iwn-inventory-'));
after(() => rmSync(dir, { recursive: true, force: true }));
// The host folder: the work directory and one header of the host's own.
const work = path.join(dir, 'work');
const build = path.join(work, 'build');
mkdirSync(build, { recursive: true });
writeFileSync(path.join(work, 'a.c'), '/* GNU General Public License */\n');
writeFileSync(path.join(work, 'a.h'), '// SPDX-License-Identifier: MIT\n');
writeFileSync(
  path.join(dir, 'host.h'),
  '/* GNU Lesser General Public License */\n',
);

const skip =
  process.platform === 'win32'
    ? 'the stand-in ninja is a shell script'
    : spawnSync('python3', ['--version']).status !== 0
      ? 'python3 is not installed'
      : false;

/** Evaluates `expression` in inventory.py with a ninja that runs `script`, and with `dir` as a host folder. */
function inventory(script: string, expression: string) {
  const ninja = path.join(dir, 'ninja');
  writeFileSync(ninja, `#!/bin/sh\n${script}\n`);
  chmodSync(ninja, 0o755);
  const { status, stdout, stderr } = spawnSync(
    'python3',
    [
      '-B',
      '-c',
      `import json, os, sys
sys.path.insert(0, sys.argv[1])
import inventory as i
root, build, work = map(os.path.realpath, sys.argv[2:5])
i.NINJA = os.path.join(root, "ninja")
i.HOST_DIRS = (root + os.sep,)
i.ANGLE_GIT, i.ANGLE_COMMIT = "https://angle.example", "0" * 40
print(json.dumps(${expression}))`,
      angle,
      dir,
      build,
      work,
    ],
    { encoding: 'utf8' },
  );
  return { status, stdout, stderr };
}

const DEPS = "printf 'a.o: #deps 2\\n    ../a.h\\n    ../../host.h\\n'";

test(
  'scans the work directory, but not the host headers, inside a host folder',
  { skip },
  () => {
    const r = inventory(
      DEPS,
      '[{os.path.basename(p): n for p, n in i.scan(build, ["../a.c"], work).items()}, i.SYSTEM]',
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [
      { 'a.c': 'GPL', 'a.h': 'MIT' },
      { LGPL: 1 },
    ]);
  },
);

test(
  'a source outside the ANGLE checkout is unknown, not ANGLE',
  { skip },
  () => {
    const root = path.join(work, 'angle-root', 'angle');
    mkdirSync(path.join(root, 'out', 'linux-x64'), { recursive: true });
    writeFileSync(
      path.join(work, 'angle-sources-linux-x64.txt'),
      '../../src/a.cpp\ngen/b.cpp\n../../../elsewhere/c.cpp\n',
    );
    const r = inventory(
      DEPS,
      '(lambda e, unknown, n: [[x["name"], x["files"]] for x in e] + unknown)(*i.components_angle(work, "linux-x64"))',
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [
      ['ANGLE', 2],
      '../elsewhere/c.cpp',
    ]);
  },
);

// What a file says, the notice the scan finds, and whether the gate refuses it.
const GPL = 'under the terms of the GNU General Public License as published';
const NOTICES: Array<[string, string, string | null, boolean]> = [
  ['a plain GPL notice', `/* ${GPL} */`, 'GPL', true],
  [
    '"exception" later on the line',
    '/* GNU General Public License (see the exception list below) */',
    'GPL',
    true,
  ],
  [
    'an exception nobody named',
    `/* ${GPL}. As a special exception, you may link it into your own programs. */`,
    'GPL',
    true,
  ],
  [
    'a name wrapped over two lines',
    '/* under the terms of the GNU General\n * Public License */',
    'GPL',
    true,
  ],
  [
    'the LGPL, wrapped',
    '// GNU Lesser General Public\n// License',
    'LGPL',
    true,
  ],
  ['the AGPL', '/* GNU Affero General Public License */', 'AGPL', true],
  [
    'GPL text below a permissive SPDX line',
    `// SPDX-License-Identifier: MIT\n/* ${GPL} */`,
    'GPL',
    true,
  ],
  [
    'GPL text far down in the file',
    `/* Neither the name of */\n${'int x;\n'.repeat(2000)}/* ${GPL} */`,
    'GPL',
    true,
  ],
  [
    'an SPDX exception nobody named',
    '// SPDX-License-Identifier: GPL-2.0-only WITH Some-exception-1.0',
    'GPL-2.0-only WITH Some-exception-1.0',
    true,
  ],
  [
    'a named SPDX exception next to plain GPL',
    '// SPDX-License-Identifier: GPL-2.0 WITH Linux-syscall-note AND GPL-3.0-only',
    'GPL-2.0 WITH Linux-syscall-note AND GPL-3.0-only',
    true,
  ],
  [
    "Bison's parsers",
    `/* ${GPL}\n   As a special exception, you may create a larger work that contains\n   part or all of the Bison parser skeleton */`,
    'GPL-3.0-or-later WITH Bison-exception-2.2',
    false,
  ],
  [
    "GCC's runtime",
    `// ${GPL}\n// permissions described in the GCC Runtime Library Exception`,
    'GPL-3.0-or-later WITH GCC-exception-3.1',
    false,
  ],
  [
    "the LGPL next to Bison's exception",
    `/* ${GPL}\n   As a special exception, the Bison parser skeleton */\n/* GNU Lesser General Public License */`,
    'GPL-3.0-or-later WITH Bison-exception-2.2 AND LGPL',
    true,
  ],
  [
    'the AGPL below a named SPDX exception',
    '/* SPDX-License-Identifier: GPL-2.0 WITH Linux-syscall-note */\n/* GNU Affero General Public License */',
    'GPL-2.0 WITH Linux-syscall-note AND AGPL',
    true,
  ],
  [
    'a kernel UAPI header',
    '/* SPDX-License-Identifier: GPL-2.0 WITH Linux-syscall-note */',
    'GPL-2.0 WITH Linux-syscall-note',
    false,
  ],
  [
    "LLVM's Apache exception",
    '// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception',
    'Apache-2.0 WITH LLVM-exception',
    false,
  ],
  ['a permissive notice', '/* Neither the name of */', 'BSD-3-Clause', false],
];

test(
  'refuses copyleft notices without a named linking exception',
  { skip },
  () => {
    const files = NOTICES.map(([, text], n) => {
      const file = path.join(dir, `notice-${n}.c`);
      writeFileSync(file, `${text}\n`);
      return file;
    });
    const r = inventory(
      'exit 1',
      `[[n, i.denied(n)] for n in map(i.notice_of, ${JSON.stringify(files)})]`,
    );
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as Array<[string | null, boolean]>;
    assert.deepEqual(
      NOTICES.map(([what], n) => [what, ...got[n]!]),
      NOTICES.map(([what, , notice, denied]) => [what, notice, denied]),
    );
  },
);

for (const [what, script, expression, message] of [
  [
    'the header query fails',
    'exit 1',
    'len(i.scan(build, ["../a.c"], work))',
    /cannot read the headers of/,
  ],
  [
    'ninja recorded no headers',
    'exit 0',
    'len(i.scan(build, ["../a.c"], work))',
    /no recorded headers/,
  ],
  [
    'the source query fails',
    'exit 1',
    'i.ninja_inputs(build, ["all"])',
    /cannot list the sources of/,
  ],
  [
    'a target has no sources',
    'echo a.o',
    'i.ninja_inputs(build, ["all"])',
    /no compiled sources for all/,
  ],
] as const) {
  test(`stops when ${what}`, { skip }, () => {
    const r = inventory(script, expression);
    assert.equal(r.status, 1, `printed ${r.stdout}`);
    assert.match(r.stderr, message);
  });
}
