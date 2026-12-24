/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The addon against the real natives, through the preludes: WebGL 2 through the bundled ANGLE, WebP decode into an
// ImageBitmap uploaded to a texture (IWN_GL_WITH_IMAGE), Canvas 2D text with the bundled fonts, Web Audio decode of
// MP3 and Ogg Vorbis, and localStorage durable across processes.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  ANGLE_BUNDLE_FILES,
  angleBundle,
  loadAddon,
  nativeSupport,
  resolveNativeArtifacts,
} from '../src/index.ts';
import { createTestRealm } from './harness.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const audioFixtures = path.join(
  here,
  '../../native/runtime/audio/test/fixtures',
);
const support = nativeSupport();
const skip = support.supported ? false : `addon not built: ${support.reason}`;
const storageDir = mkdtempSync(path.join(tmpdir(), 'iwn-native-node-'));
const realm = skip ? null : createTestRealm({ storageDir });
after(() => realm?.close());

const toRealmBuffer = (bytes: Buffer) => {
  const out = new realm!.global.Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out.buffer;
};

test(
  'reports its build and registers every module into the realm that owns the global',
  { skip },
  () => {
    const addon = loadAddon();
    assert.deepEqual([...addon.modules].sort(), [
      'audio',
      'canvas2d',
      'gl',
      'image',
      'storage',
    ]);
    assert.equal(addon.nodeAbi, Number(process.versions.modules));
    const artifacts = resolveNativeArtifacts();
    assert.ok(artifacts.pagePreludes.some((p) => p.endsWith('webgl.min.js')));
    assert.ok(
      artifacts.workerPreludes.every((p) => artifacts.pagePreludes.includes(p)),
    );
    // Objects the natives create belong to the target realm, not to Node's main context.
    assert.equal(
      realm!.run('Object.getPrototypeOf(__iwn.gl) === Object.prototype'),
      true,
    );
  },
);

test(
  'renders WebGL through the bundled ANGLE, never the system GL',
  { skip },
  () => {
    const renderer = realm!.run<string>(`(() => {
    const gl = new OffscreenCanvas(4, 4).getContext('webgl2');
    return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
  })()`);
    assert.match(renderer, /^ANGLE \(/);
    const bundle = angleBundle();
    assert.ok(bundle.ok);
    // The libraries loaded into this process (every OS): the bundle's EGL, and no system GL or GL driver.
    const loaded = (
      process.report.getReport() as unknown as { sharedObjects: string[] }
    ).sharedObjects.map((p) => path.resolve(p).toLowerCase());
    const bundleEgl = path
      .resolve(bundle.dir, ANGLE_BUNDLE_FILES[process.platform]![0]!)
      .toLowerCase();
    assert.ok(loaded.includes(bundleEgl), "the bundle's EGL is loaded");
    const systemGl =
      /(^|[\\/])(libegl\.so\.1|libegl_mesa[^\\/]*|[^\\/]*_dri\.so|libegl\.dll|opengl32\.dll)$/;
    assert.deepEqual(
      loaded.filter((p) => systemGl.test(p)),
      [],
      'no system GL is loaded',
    );
  },
);

test(
  'says what is missing when the ANGLE bundle is incomplete',
  { skip },
  () => {
    // Another process: the GL of this one is already initialised. A copy of the bundle without one of its libraries.
    const files = ANGLE_BUNDLE_FILES[process.platform]!;
    const dropped = files[files.length - 1]!;
    const broken = mkdtempSync(path.join(tmpdir(), 'iwn-angle-broken-'));
    try {
      const bundle = angleBundle();
      assert.ok(bundle.ok);
      for (const f of files.filter((f) => f !== dropped)) {
        cpSync(path.join(bundle.dir, f), path.join(broken, f));
      }
      const script = `
      const { nativeSupport } = await import(${JSON.stringify(pathToFileURL(path.join(here, '../src/index.ts')).href)});
      const { createRequire } = await import('node:module');
      const out = { support: nativeSupport() };
      try { createRequire(import.meta.url)(${JSON.stringify(support.addonPath)}).configure({}); out.configure = 'ok'; }
      catch (error) { out.configure = error.message; }
      console.log(JSON.stringify(out));`;
      const result = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          env: { ...process.env, IWN_ANGLE_DIR: broken },
          encoding: 'utf8',
        })
          .trim()
          .split('\n')
          .pop()!,
      );
      const missing = dropped.replace(/[.]/g, '\\.');
      assert.equal(result.support.supported, false);
      assert.match(
        result.support.reason,
        new RegExp(`incomplete \\(missing ${missing}\\)`),
      );
      assert.match(
        result.configure,
        new RegExp(`^WebGL is unavailable: .*missing ${missing}`),
      );
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  },
);

test(
  'reports a bundle whose files differ from BUNDLE.files as damaged (size, then SHA-256)',
  { skip },
  () => {
    const bundle = angleBundle();
    assert.ok(bundle.ok);
    if (!existsSync(path.join(bundle.dir, 'BUNDLE.files'))) return; // a local build without a manifest
    const copy = mkdtempSync(path.join(tmpdir(), 'iwn-angle-damaged-'));
    const saved = process.env.IWN_ANGLE_DIR;
    try {
      cpSync(bundle.dir, copy, { recursive: true });
      process.env.IWN_ANGLE_DIR = copy;
      assert.deepEqual(angleBundle(), { ok: true, dir: copy });
      const lib = path.join(copy, ANGLE_BUNDLE_FILES[process.platform]![0]!);
      const bytes = readFileSync(lib);
      bytes[4096] ^= 0xff; // same size, one byte flipped
      writeFileSync(lib, bytes);
      const flipped = angleBundle();
      assert.equal(flipped.ok, false);
      assert.match(
        (flipped as { reason: string }).reason,
        /is damaged \(\S+ does not match its SHA-256 in BUNDLE\.files\)/,
      );
      writeFileSync(lib, bytes.subarray(0, 8192));
      assert.match(
        (angleBundle() as { reason: string }).reason,
        /is damaged \(\S+ is not the size the bundle recorded\)/,
      );
    } finally {
      if (saved === undefined) delete process.env.IWN_ANGLE_DIR;
      else process.env.IWN_ANGLE_DIR = saved;
      rmSync(copy, { recursive: true, force: true });
    }
  },
);

test(
  'loads no host Vulkan layer (an implicit layer under XDG_DATA_HOME stays out of the process)',
  { skip: skip || process.platform !== 'linux' },
  () => {
    // A fake implicit layer whose "library" is a copy of a bundle file under a unique name: if the loader honoured the
    // manifest, that path would be mapped into the process.
    const dir = mkdtempSync(path.join(tmpdir(), 'iwn-vk-layer-'));
    try {
      const bundle = angleBundle();
      assert.ok(bundle.ok);
      const fake = path.join(dir, 'libiwn_fake_layer.so');
      cpSync(path.join(bundle.dir, 'libEGL_angle.so'), fake);
      const manifests = path.join(dir, 'xdg', 'vulkan', 'implicit_layer.d');
      mkdirSync(manifests, { recursive: true });
      writeFileSync(
        path.join(manifests, 'iwn_fake.json'),
        JSON.stringify({
          file_format_version: '1.0.0',
          layer: {
            name: 'VK_LAYER_IWN_fake',
            type: 'GLOBAL',
            library_path: fake,
            api_version: '1.3.0',
            implementation_version: '1',
            description: 'iwn test layer',
            disable_environment: { IWN_DISABLE_FAKE_LAYER: '1' },
          },
        }),
      );
      const script = `
      const { createRequire } = await import('node:module');
      const out = {};
      try { out.configured = createRequire(import.meta.url)(${JSON.stringify(support.addonPath)}).configure({ glAngleDir: ${JSON.stringify(bundle.dir)} }); }
      catch (error) { out.configured = error.message; }
      out.loaded = process.report.getReport().sharedObjects.some((p) => p.includes('libiwn_fake_layer'));
      console.log(JSON.stringify(out));`;
      const result = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          env: { ...process.env, XDG_DATA_HOME: path.join(dir, 'xdg') },
          encoding: 'utf8',
        })
          .trim()
          .split('\n')
          .pop()!,
      );
      assert.deepEqual(result, { configured: true, loaded: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('WebGL 2 clears and reads back through ANGLE', { skip }, () => {
  const pixel = realm!.run<number[]>(`(() => {
    const canvas = new OffscreenCanvas(4, 4);
    const gl = canvas.getContext('webgl2');
    gl.clearColor(1, 0.5, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const px = new Uint8Array(4);
    gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return [...px];
  })()`);
  assert.equal(pixel[0], 255);
  assert.ok(Math.abs(pixel[1]! - 128) <= 1);
  assert.equal(pixel[2], 0);
});

test('shader variables nobody wrote read as zero', { skip }, () => {
  // WebGL requires it; ANGLE's plain contexts leave them undefined (an unwritten channel read 255 on an Apple M1).
  const pixel = realm!.run(`(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, 'void main() { gl_Position = vec4(0, 0, 0, 1); gl_PointSize = 64.0; }'],
      [gl.FRAGMENT_SHADER, \`precision mediump float;
        vec2 f() { vec2 r = vec2(0); r.x = r.y = 1.0; return r; }
        void main() { gl_FragColor.ga = f(); }\`],
    ]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    gl.viewport(0, 0, 16, 16);
    gl.drawArrays(gl.POINTS, 0, 1);
    const px = new Uint8Array(4);
    gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return [...px].join() + ' ' + gl.getError();
  })()`);
  assert.equal(pixel, '0,255,0,255 0');
});

test(
  'WebGL 2 draws with a linked program (shaders, attributes, draw validation)',
  { skip },
  () => {
    const result = JSON.parse(
      realm!.run<string>(`(() => {
    const gl = new OffscreenCanvas(16, 16).getContext('webgl2', { antialias: true });
    const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, '#version 300 es\\nin vec2 pos; void main() { gl_Position = vec4(pos, 0, 1); }'));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, '#version 300 es\\nprecision mediump float; out vec4 color; void main() { color = vec4(1, 0, 0, 1); }'));
    gl.bindAttribLocation(p, 0, 'pos');
    gl.linkProgram(p);
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.clearColor(0, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const px = new Uint8Array(4);
    gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return JSON.stringify({ linked: gl.getProgramParameter(p, gl.LINK_STATUS), error: gl.getError(), px: [...px] });
  })()`),
    );
    assert.deepEqual(result, { linked: true, error: 0, px: [255, 0, 0, 255] });
  },
);

test(
  'exits cleanly while image decodes are still completing (process.exit under load, 12 runs)',
  { skip },
  () => {
    // process.exit runs the C exit handlers: the image workers must stop before the GL is torn down, and nothing they
    // complete may reach state already destroyed (a SIGABRT at exit on macOS).
    const script = `
      import { readFileSync } from 'node:fs';
      import { createTestRealm } from './test/harness.ts';
      const realm = createTestRealm({ storageDir: process.env.IWN_TEST_STORAGE });
      const bytes = readFileSync('test/fixtures/red-green-8x4.webp');
      realm.global.__webp = new realm.global.Uint8Array(bytes);
      realm.run(\`(() => {
        const gl = new OffscreenCanvas(4, 4).getContext('webgl2');
        gl.clear(gl.COLOR_BUFFER_BIT);
        for (let i = 0; i < 400; i++) createImageBitmap(new Blob([__webp], { type: 'image/webp' })).catch(() => {});
      })()\`);
      setTimeout(() => process.exit(0), Number(process.env.IWN_EXIT_AFTER_MS));`;
    const dir = mkdtempSync(path.join(tmpdir(), 'iwn-native-node-exit-'));
    try {
      for (let run = 0; run < 12; run++) {
        const r = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', script],
          {
            env: {
              ...process.env,
              IWN_TEST_STORAGE: dir,
              IWN_EXIT_AFTER_MS: String(run % 4) /* 0..3 ms: mid-flight */,
            },
            cwd: path.join(here, '..'),
            encoding: 'utf8',
            timeout: 60_000,
          },
        );
        assert.deepEqual(
          { status: r.status, signal: r.signal },
          { status: 0, signal: null },
          `run ${run}: ${r.stderr.slice(-2000)}`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'decodes WebP into an ImageBitmap that uploads to a WebGL texture',
  { skip },
  async () => {
    realm!.global.__webp = toRealmBuffer(
      readFileSync(path.join(here, 'fixtures/red-green-8x4.webp')),
    );
    const result = JSON.parse(
      await realm!.run<Promise<string>>(`(async () => {
    const bitmap = await createImageBitmap(new Blob([__webp], { type: 'image/webp' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const gl = canvas.getContext('webgl2');
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const px = new Uint8Array(bitmap.width * bitmap.height * 4);
    gl.readPixels(0, 0, bitmap.width, bitmap.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return JSON.stringify({ w: bitmap.width, h: bitmap.height, left: [...px.slice(0, 4)], right: [...px.slice(28, 32)] });
  })()`),
    ) as { w: number; h: number; left: number[]; right: number[] };
    assert.deepEqual([result.w, result.h], [8, 4]);
    assert.deepEqual(result.left, [255, 0, 0, 255]);
    assert.deepEqual(result.right, [0, 255, 0, 255]);
  },
);

// 16x8 pixels, the left half red, the right half green: [what, MIME type, file as base64].
const IMAGES = [
  [
    'PNG, 8-bit RGBA',
    'image/png',
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAYAAADwdn+XAAAAHklEQVQoz2P8z8DwnwEPYMQry8DAxEAhGDVgMBgAAP+JAw65yVgoAAAAAElFTkSuQmCC',
  ],
  [
    'PNG, palette',
    'image/png',
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAIAQMAAADKuO3UAAAABlBMVEX/AAAA/wDSh+9xAAAADklEQVQI12Ng+M+ADQEAW7wH+aHHReoAAAAASUVORK5CYII=',
  ],
  [
    'PNG, 16 bits',
    'image/png',
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAIEAIAAAAvhDSDAAAAHklEQVQoz2P8/5+BJMDISJoOJtKMJx2MWjBqAeUAAMvkBA4jIms+AAAAAElFTkSuQmCC',
  ],
  [
    'PNG, interlaced',
    'image/png',
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAEIE9hWAAAANUlEQVQY02P4z8DA8J+BAUIx/mdgYGCAUigcJgYkAJXB5KCookwH6RIodhAjgdMkkq2mmgYAVuUODWkIR2EAAAAASUVORK5CYII=',
  ],
  [
    'JPEG',
    'image/jpeg',
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAIABADAREAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAACAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAACAkK/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AF4pr+KUC2wrv/9k=',
  ],
  [
    'JPEG, progressive',
    'image/jpeg',
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wgARCAAIABADAREAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAABwj/xAAWAQEBAQAAAAAAAAAAAAAAAAAHCAn/2gAMAwEAAhADEAAAARcpv6lC3Cv/xAAUEAEAAAAAAAAAAAAAAAAAAAAQ/9oACAEBAAEFAj//xAAUEQEAAAAAAAAAAAAAAAAAAAAQ/9oACAEDAQE/AT//xAAUEQEAAAAAAAAAAAAAAAAAAAAQ/9oACAECAQE/AT//xAAUEAEAAAAAAAAAAAAAAAAAAAAQ/9oACAEBAAY/Aj//xAAUEAEAAAAAAAAAAAAAAAAAAAAQ/9oACAEBAAE/IT//2gAMAwEAAgADAAAAEAP/xAAUEQEAAAAAAAAAAAAAAAAAAAAQ/9oACAEDAQE/ED//xAAUEQEAAAAAAAAAAAAAAAAAAAAQ/9oACAECAQE/ED//xAAUEAEAAAAAAAAAAAAAAAAAAAAQ/9oACAEBAAE/ED//2Q==',
  ],
  [
    'GIF',
    'image/gif',
    'R0lGODlhEAAIAPAAAP8AAAD/ACH5BAAAAAAAIf8LSW1hZ2VNYWdpY2sOZ2FtbWE9MC40NTQ1NDUALAAAAAAQAAgAAAIThG+hq4jM3IFLJhoswNly/XlYAQA7',
  ],
  [
    'BMP, 24-bit',
    'image/bmp',
    'Qk0KAgAAAAAAAIoAAAB8AAAAEAAAAAgAAAABABgAAAAAAIABAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAD/AAAAAAAA/0JHUnMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8AAAD/AAD/AAD/AAD/AAD/AAD/AAD/AAD/AP8AAP8AAP8AAP8AAP8AAP8AAP8AAP8A',
  ],
] as const;
for (const [what, type, base64] of IMAGES) {
  test(`decodes ${what}`, { skip }, async () => {
    realm!.global.__image = toRealmBuffer(Buffer.from(base64, 'base64'));
    const px = JSON.parse(
      await realm!.run<Promise<string>>(`(async () => {
    const bitmap = await createImageBitmap(new Blob([__image], { type: '${type}' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data];
    return JSON.stringify({ size: [bitmap.width, bitmap.height], left: at(3, 4), right: at(12, 4) });
  })()`),
    ) as { size: number[]; left: number[]; right: number[] };
    assert.deepEqual(px.size, [16, 8]);
    const near = (got: number[], want: number[]) =>
      assert.ok(
        got.every(
          (v, i) => Math.abs(v - want[i]!) <= (type === 'image/jpeg' ? 4 : 0),
        ),
        `${got.join()} is not ${want.join()}`,
      );
    near(px.left, [255, 0, 0, 255]);
    near(px.right, [0, 255, 0, 255]);
  });
}

test(
  'WebGL: many draws at once stay far below the memory mappings Linux allows a process',
  { skip: skip || (process.platform !== 'linux' && 'Linux only') },
  async () => {
    // The software driver keeps a mapping per queued draw; past 65530 (Linux's default) it crashed.
    const counter = new Worker(
      `const { parentPort } = require('node:worker_threads'); const { readFileSync } = require('node:fs');
       let peak = 0; parentPort.on('message', () => { parentPort.postMessage(peak); process.exit(); });
       setInterval(() => { peak = Math.max(peak, readFileSync('/proc/self/maps', 'latin1').split('\\n').length); }, 5);
       parentPort.postMessage('ready');`,
      { eval: true },
    );
    await once(counter, 'message');
    const pixel = realm!.run<string>(`(() => {
      const gl = new OffscreenCanvas(8, 8).getContext('webgl2');
      const program = gl.createProgram();
      for (const [type, source] of [
        [gl.VERTEX_SHADER, 'uniform vec4 at; attribute vec2 p; void main() { gl_Position = vec4(p, 0, 1) + at; }'],
        [gl.FRAGMENT_SHADER, 'void main() { gl_FragColor = vec4(0, 1, 0, 1); }'],
      ]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source); gl.compileShader(shader); gl.attachShader(program, shader);
      }
      gl.linkProgram(program); gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const at = gl.getUniformLocation(program, 'at');
      for (let i = 0; i < 40000; i++) { gl.uniform4f(at, 0, 0, i / 80000, 0); gl.drawArrays(gl.TRIANGLES, 0, 3); }
      const px = new Uint8Array(4);
      gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return [...px, gl.getError()].join();
    })()`);
    counter.postMessage('stop');
    const [peak] = (await once(counter, 'message')) as [number];
    assert.equal(pixel, '0,255,0,255,0');
    assert.ok(peak > 0 && peak < 25000, `${peak} mappings`);
  },
);

test('Canvas 2D draws text with the bundled fonts', { skip }, () => {
  const inked = realm!.run<number>(`(() => {
    const canvas = new OffscreenCanvas(64, 32);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.font = '20px Roboto';
    ctx.fillText('IWSDK', 2, 22);
    const data = ctx.getImageData(0, 0, 64, 32).data;
    let n = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) n++;
    return n;
  })()`);
  assert.ok(inked > 50, `expected glyph coverage, got ${inked} pixels`);
});

for (const fixture of ['mp3-44100-stereo-cbr.mp3', 'vorbis-22050-mono.ogg']) {
  test(`Web Audio decodes ${fixture}`, { skip }, async () => {
    realm!.global.__audio = toRealmBuffer(
      readFileSync(path.join(audioFixtures, fixture)),
    );
    const decoded = await realm!.run<
      Promise<{ duration: number; channels: number; peak: number }>
    >(`(async () => {
      const ctx = new AudioContext();
      const buffer = await ctx.decodeAudioData(__audio);
      await ctx.close();
      const data = buffer.getChannelData(0);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      return { duration: buffer.duration, channels: buffer.numberOfChannels, peak };
    })()`);
    assert.ok(decoded.duration > 0.1, `duration ${decoded.duration}`);
    assert.ok(decoded.peak > 0.01, `decoded silence (peak ${decoded.peak})`);
  });
}

test('localStorage is durable across processes', { skip }, () => {
  realm!.run(`localStorage.setItem('durable', 'yes')`);
  realm!.close();
  const dir = mkdtempSync(path.join(tmpdir(), 'iwn-native-node-ls-'));
  const child = (code: string) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, IWN_TEST_STORAGE: dir },
      cwd: path.join(here, '..'),
      encoding: 'utf8',
    });
  const script = (body: string) => `
    import { createTestRealm } from './test/harness.ts';
    const realm = createTestRealm({ storageDir: process.env.IWN_TEST_STORAGE });
    ${body}
    realm.close();`;
  child(script(`realm.run("localStorage.setItem('k', 'v1')");`));
  const out = child(
    script(`console.log(realm.run("localStorage.getItem('k')"));`),
  );
  assert.equal(out.trim(), 'v1');
});
