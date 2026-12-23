/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Child process of shader-cache-exit.test.ts: exits while its programs are still linking.
//   node exit-while-linking.ts <storage dir> <shader cache dir> <programs>
import { createTestRealm } from '../harness.ts';

const [storageDir, shaderCacheDir, programs] = process.argv.slice(2);
const realm = createTestRealm({
  storageDir: storageDir!,
  shaderCacheDir: shaderCacheDir!,
});
// Large enough that the driver is still compiling when the process exits.
const body = Array.from(
  { length: 60 },
  (_, i) => `x = sin(x * ${i}.7 + v.yzxw) + texture(t, x.xy * ${i}.1);`,
).join(' ');
const link = (count: number, seed: number) =>
  realm.run(`(() => {
  const gl = (globalThis.gl ??= new OffscreenCanvas(8, 8).getContext('webgl2'));
  const shader = (type, source) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, '#version 300 es\\nprecision highp float; ' + source);
    gl.compileShader(s);
    return s;
  };
  for (let i = 0; i < ${count}; i++) {
    const n = ${seed} + i;
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, 'out vec4 v; void main() { v = vec4(' + n + '.5); gl_Position = v * float(gl_VertexID); }'));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'uniform sampler2D t; in vec4 v; out vec4 c; void main() { vec4 x = v * ' + n + '.25; ${body} c = x; }'));
    gl.linkProgram(p); // not waited for: no status query
    globalThis.last = p;
  }
})()`);
// A first program, waited for, so the cache has been written once when the process exits.
link(1, 1000);
realm.run('gl.getProgramParameter(last, gl.LINK_STATUS)');
link(Number(programs), 0);
process.exit(0);
