#!/usr/bin/env node
/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Installs packed tarballs into an empty folder, as an app does, and checks what a user gets there: WebGL 2 draws the
// expected pixels frame by frame, and an install without the ANGLE package or with a damaged one says what to do.
//
//   node scripts/check-install.mjs [--json report.json] <iwer-native.tgz> <iwer-native-node.tgz> <iwer-angle-*.tgz>
//
// The probe is test/harness.ts running on the installed package, so nothing from this checkout is loaded.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { json: { type: 'string' } },
});
const tarballs = positionals.map((file) => path.resolve(file));
const platform = `${process.platform}-${process.arch}`;
if (tarballs.length !== 3 || !tarballs.every((file) => existsSync(file))) {
  console.error(
    'usage: check-install.mjs [--json report.json] <native.tgz> <native-node.tgz> <angle.tgz>',
  );
  process.exit(2);
}

const PROBE = `
import { nativeSupport } from '@iwer/native-node';
const support = nativeSupport();
if (!support.supported) { console.log(JSON.stringify({ supported: false, reason: support.reason })); process.exit(0); }
const { createTestRealm } = await import('./harness.ts');
const realm = createTestRealm({ storageDir: process.argv[2] });
const result = realm.run(\`(() => {
  const gl = new OffscreenCanvas(32, 32).getContext('webgl2');
  const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); return s; };
  const program = gl.createProgram();
  gl.attachShader(program, shader(gl.VERTEX_SHADER, '#version 300 es\\\\nvoid main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0, 1); }'));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, '#version 300 es\\\\nprecision highp float; uniform float t; out vec4 c; void main() { c = vec4(t, 1. - t, 0, 1); }'));
  gl.linkProgram(program); gl.useProgram(program);
  const t = gl.getUniformLocation(program, 't'), px = new Uint8Array(4), frames = [];
  for (let i = 0; i <= 5; i++) { gl.uniform1f(t, i / 5); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.readPixels(16, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); frames.push([...px].join()); }
  return { frames: frames.join(' '), error: gl.getError(), renderer: gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) };
})()\`);
console.log(JSON.stringify({ supported: true, ...result, processMs: Math.round(performance.now()) }));
process.exit(0);
`;
const FRAMES =
  '0,255,0,255 51,204,0,255 102,153,0,255 153,102,0,255 204,51,0,255 255,0,0,255';

const dir = mkdtempSync(path.join(tmpdir(), 'iwn-install-'));
const modules = path.join(dir, 'node_modules', '@iwer');
const problems = [];
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) problems.push(what);
};
/** Runs the probe on the installed package in a process of its own. */
function probe() {
  const run = spawnSync(process.execPath, ['probe.mjs', dir], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  try {
    return JSON.parse(run.stdout.trim().split('\n').pop());
  } catch {
    return {
      supported: null,
      reason: `exit ${run.status} ${run.signal ?? ''}: ${run.stderr.slice(-800)}`,
    };
  }
}
const bytes = (at) =>
  readdirSync(at, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce(
      (sum, entry) =>
        sum + statSync(path.join(entry.parentPath, entry.name)).size,
      0,
    );

try {
  writeFileSync(
    path.join(dir, 'package.json'),
    '{"name":"clean-install","private":true,"type":"module"}',
  );
  execFileSync(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      ...tarballs.map((f) => (process.platform === 'win32' ? `"${f}"` : f)),
    ],
    { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' },
  );
  writeFileSync(path.join(dir, 'probe.mjs'), PROBE);
  writeFileSync(
    path.join(dir, 'harness.ts'),
    readFileSync(
      fileURLToPath(new URL('../test/harness.ts', import.meta.url)),
      'utf8',
    ).replace("'../src/index.ts'", "'@iwer/native-node'"),
  );

  const installed = readdirSync(modules).sort().join(', ');
  check(
    installed === `angle-${platform}, native, native-node`,
    `installs only this platform's packages, and no headset host (${installed})`,
  );
  const first = probe();
  const again = probe();
  check(
    first.supported === true && first.frames === FRAMES && first.error === 0,
    `draws and steps six WebGL 2 frames (${first.renderer ?? first.reason})`,
  );

  const angle = path.join(modules, `angle-${platform}`);
  const library = readdirSync(path.join(angle, 'bundle')).find((name) =>
    /^libGLESv2_angle\./.test(name),
  );
  appendFileSync(path.join(angle, 'bundle', library), 'x');
  const damaged = probe();
  check(
    damaged.supported === false && /reinstall/.test(damaged.reason),
    `a damaged library is named: ${damaged.reason}`,
  );
  mkdirSync(path.join(dir, 'aside'));
  renameSync(angle, path.join(dir, 'aside', 'angle'));
  const missing = probe();
  check(
    missing.supported === false && /--include=optional/.test(missing.reason),
    `a skipped optional package is named: ${missing.reason}`,
  );

  const report = {
    platform,
    node: process.versions.node,
    renderer: first.renderer,
    firstFrameMs: { cold: first.processMs, warm: again.processMs },
    packedBytes: Object.fromEntries(
      tarballs.map((file) => [path.basename(file), statSync(file).size]),
    ),
    installedBytes: {
      native: bytes(path.join(modules, 'native')),
      'native-node': bytes(path.join(modules, 'native-node')),
      angle: bytes(path.join(dir, 'aside', 'angle')) - 1,
    },
    problems,
  };
  console.log(JSON.stringify(report, null, 2));
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(problems.length ? 1 : 0);
