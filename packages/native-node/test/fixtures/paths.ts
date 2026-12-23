/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Child process of paths.test.ts: draws and stores with every folder the addon gets under <root>.
import path from 'node:path';
import { createTestRealm } from '../harness.ts';

const [root, storageDir] = process.argv.slice(2) as [string, string];
const realm = createTestRealm({
  storageDir,
  shaderCacheDir: path.join(root, 'cache'),
  canvas2dAssetRoot: path.join(root, 'assets'),
});
console.log(
  realm.run<string>(`(() => {
  localStorage.setItem('k', 'v');
  const text = new OffscreenCanvas(64, 32).getContext('2d');
  text.font = '24px sans-serif';
  text.fillText('Ag', 4, 24);
  const ink = text.getImageData(0, 0, 64, 32).data.some((v) => v !== 0);
  const gl = new OffscreenCanvas(4, 4).getContext('webgl2');
  const shader = (type, source) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, '#version 300 es\\nprecision highp float; ' + source);
    gl.compileShader(s);
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, shader(gl.VERTEX_SHADER, 'void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }'));
  gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'out vec4 c; void main() { c = vec4(0, 1, 0, 1); }'));
  gl.linkProgram(p);
  gl.useProgram(p);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const px = new Uint8Array(4);
  gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return JSON.stringify({ px: [...px], ink });
})()`),
);
process.exit(0);
