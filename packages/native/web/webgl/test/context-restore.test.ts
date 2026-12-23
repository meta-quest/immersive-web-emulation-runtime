/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// WEBGL_lose_context on a real driver: after loseContext() and restoreContext(), a page that re-creates its
// resources (as three.js does on webglcontextrestored) draws the same pixels as before. Skipped when the host GL
// addon is not built.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realInstall, SKIP_REAL } from './real-gl.ts';

type GL = Record<string, (...a: any[]) => any> & Record<string, number>;

/** A textured full-screen triangle (re-created from scratch on every call); returns the centre pixel. */
function drawTextured(gl: GL): number[] {
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(
    p,
    shader(
      gl.VERTEX_SHADER,
      '#version 300 es\nin vec2 a; out vec2 uv; void main() { uv = a * 0.5 + 0.5; gl_Position = vec4(a, 0.0, 1.0); }',
    ),
  );
  gl.attachShader(
    p,
    shader(
      gl.FRAGMENT_SHADER,
      '#version 300 es\nprecision highp float; in vec2 uv; uniform sampler2D t; out vec4 o; void main() { o = texture(t, uv); }',
    ),
  );
  gl.bindAttribLocation(p, 0, 'a');
  gl.linkProgram(p);
  assert.equal(gl.getProgramParameter(p, gl.LINK_STATUS), true);
  gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]),
    gl.STATIC_DRAW,
  );
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([10, 200, 30, 255]),
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.uniform1i(gl.getUniformLocation(p, 't'), 0);
  gl.clearColor(0, 0, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const px = new Uint8Array(4);
  gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  assert.equal(gl.getError(), 0);
  return Array.from(px);
}

test(
  'a restored context draws what the lost one drew',
  { skip: SKIP_REAL },
  async () => {
    const inst = realInstall()!;
    const events: string[] = [];
    const canvas = {
      width: 8,
      height: 8,
      dispatchEvent(ev: { type: string; preventDefault?: () => void }) {
        events.push(ev.type);
        if (ev.type === 'webglcontextlost') ev.preventDefault?.(); // ask for a restore, as three.js does
        return true;
      },
    };
    const gl = inst.createContext(canvas, 'webgl2', {}) as unknown as GL;
    const before = drawTextured(gl);
    assert.deepEqual(before, [10, 200, 30, 255]);

    const ext = gl.getExtension('WEBGL_lose_context') as unknown as {
      loseContext(): void;
      restoreContext(): void;
    };
    ext.loseContext();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(gl.isContextLost(), true);
    ext.restoreContext();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(events, ['webglcontextlost', 'webglcontextrestored']);
    assert.equal(gl.isContextLost(), false);
    assert.deepEqual(drawTextured(gl), before);
  },
);
