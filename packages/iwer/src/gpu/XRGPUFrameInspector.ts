/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { P_GPU_PROJECTION_LAYER } from '../private.js';
import type {
  XRGPUDeviceLike,
  XRGPUProjectionLayer,
  XRGPUTextureLike,
} from './XRGPUBinding.js';

/** WebGPU GPUBufferUsage flags for readback staging buffers. */
export const XRGPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  COPY_DST: 0x0008,
} as const;

export const XRGPU_MAP_MODE_READ = 0x0001;

/**
 * WGSL shader for compositing a 2-layer `texture_2d_array<f32>` XR projection
 * layer into a side-by-side stereo preview canvas (left half = layer 0, right half = layer 1).
 */
export const STEREO_ARRAY_BLIT_WGSL = /* wgsl */ `
struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vsMain(@builtin(vertex_index) vid: u32) -> VSOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  let p = positions[vid];
  var out: VSOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

@group(0) @binding(0) var stereoSampler: sampler;
@group(0) @binding(1) var stereoTex: texture_2d_array<f32>;

@fragment fn fsMain(input: VSOut) -> @location(0) vec4f {
  let isRight = input.uv.x >= 0.5;
  let eyeUv = vec2f(select(input.uv.x * 2.0, (input.uv.x - 0.5) * 2.0, isRight), input.uv.y);
  let layer = select(0, 1, isRight);
  return textureSample(stereoTex, stereoSampler, eyeUv, layer);
}
`;

/**
 * WGSL shader for compositing a side-by-side `texture_2d<f32>` XR projection
 * layer directly onto a stereo preview canvas.
 */
export const STEREO_2D_BLIT_WGSL = /* wgsl */ `
struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vsMain(@builtin(vertex_index) vid: u32) -> VSOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  let p = positions[vid];
  var out: VSOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

@group(0) @binding(0) var stereoSampler: sampler;
@group(0) @binding(1) var stereoTex: texture_2d<f32>;

@fragment fn fsMain(input: VSOut) -> @location(0) vec4f {
  return textureSample(stereoTex, stereoSampler, input.uv);
}
`;

export interface XRGPUStagingBufferLike {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

export interface XRGPUCommandEncoderLike {
  copyTextureToBuffer(
    source: {
      texture: XRGPUTextureLike;
      mipLevel?: number;
      origin?: { x?: number; y?: number; z?: number };
    },
    destination: {
      buffer: XRGPUStagingBufferLike;
      offset?: number;
      bytesPerRow: number;
      rowsPerImage?: number;
    },
    copySize: {
      width: number;
      height: number;
      depthOrArrayLayers?: number;
    },
  ): void;
  beginRenderPass?(descriptor: unknown): {
    setPipeline(pipeline: unknown): void;
    setBindGroup(index: number, bindGroup: unknown): void;
    draw(vertexCount: number): void;
    end(): void;
  };
  finish(): unknown;
}

export interface XRGPUCanvasContextLike {
  getCurrentTexture(): XRGPUTextureLike;
}

export interface EyePixelReadback {
  readonly eye: 'left' | 'right';
  readonly width: number;
  readonly height: number;
  readonly layerIndex: number;
  readonly pixels: Uint8ClampedArray;
  readonly totalPixels: number;
  readonly nonZeroPixels: number;
  readonly meanLuma: number;
  readonly alphaCoverage: number;
}

export interface StereoEyeComparison {
  readonly leftNonEmpty: boolean;
  readonly rightNonEmpty: boolean;
  readonly identicalEyes: boolean;
  readonly meanAbsDiff: number;
  readonly maxAbsDiff: number;
  readonly textureType: 'texture' | 'texture-array';
  readonly colorFormat: string;
  readonly depthStencilFormat: string | null;
  readonly multiview: boolean;
  readonly sampleCount: number;
  readonly left: EyePixelReadback;
  readonly right: EyePixelReadback;
}

/**
 * Aligns a byte row stride up to WebGPU's 256-byte `copyTextureToBuffer` requirement.
 */
export function alignBytesPerRow(width: number, bytesPerPixel = 4): number {
  const unaligned = width * bytesPerPixel;
  return Math.ceil(unaligned / 256) * 256;
}

/**
 * Inspects rendered `XRGPUProjectionLayer` eyes independently (per-eye pixel
 * readback, left-vs-right comparison, and side-by-side stereo preview blit)
 * so headless Puppeteer / Chromium WebGPU e2e tests can catch single-eye
 * blackouts, mono-copied eyes, wrong resolutions, and dropped effects.
 */
export class XRGPUFrameInspector {
  private readonly _device: XRGPUDeviceLike;
  private _previewPipelineCache = new Map<
    string,
    { pipeline: unknown; sampler: unknown }
  >();

  constructor(device: XRGPUDeviceLike) {
    if (!device || typeof device.createTexture !== 'function') {
      throw new TypeError('XRGPUFrameInspector requires a valid GPUDevice.');
    }
    this._device = device;
  }

  /**
   * Reads back RGBA8 pixels for one stereo eye (`'left'` or `'right'`) from an
   * `XRGPUProjectionLayer`. Automatically handles 256-byte row alignment and
   * `bgra8unorm*` channel swizzling.
   */
  async readEyePixels(
    layer: XRGPUProjectionLayer,
    eye: 'left' | 'right',
  ): Promise<EyePixelReadback> {
    const state = layer[P_GPU_PROJECTION_LAYER];
    if (state.destroyed) {
      throw new DOMException(
        'Cannot inspect a destroyed XRGPUProjectionLayer.',
        'InvalidStateError',
      );
    }
    if (
      typeof this._device.createCommandEncoder !== 'function' ||
      typeof this._device.createBuffer !== 'function' ||
      !this._device.queue
    ) {
      throw new Error(
        'GPUDevice must implement createCommandEncoder, createBuffer, and queue.submit for eye readback.',
      );
    }

    const arrayed = state.textureType === 'texture-array';
    const width = state.eyeWidth;
    const height = state.eyeHeight;
    const layerIndex = arrayed ? (eye === 'right' ? 1 : 0) : 0;
    const originX = !arrayed && eye === 'right' ? width : 0;
    const bytesPerRow = alignBytesPerRow(width, 4);
    const bufferSize = bytesPerRow * height;

    const staging = this._device.createBuffer({
      label: `IWER eye readback (${eye})`,
      size: bufferSize,
      usage: XRGPU_BUFFER_USAGE.MAP_READ | XRGPU_BUFFER_USAGE.COPY_DST,
    }) as XRGPUStagingBufferLike;

    const encoder = this._device.createCommandEncoder({
      label: `IWER eye readback encoder (${eye})`,
    }) as XRGPUCommandEncoderLike;

    encoder.copyTextureToBuffer(
      {
        texture: state.colorTexture,
        mipLevel: 0,
        origin: { x: originX, y: 0, z: layerIndex },
      },
      {
        buffer: staging,
        offset: 0,
        bytesPerRow,
        rowsPerImage: height,
      },
      { width, height, depthOrArrayLayers: 1 },
    );
    this._device.queue.submit([encoder.finish()]);

    const isBgra = state.colorFormat.toLowerCase().startsWith('bgra');
    const pixels = new Uint8ClampedArray(width * height * 4);
    let nonZeroPixels = 0;
    let lumaSum = 0;
    let alphaSum = 0;

    try {
      await staging.mapAsync(XRGPU_MAP_MODE_READ);
      const mapped = new Uint8Array(staging.getMappedRange(0, bufferSize));

      for (let row = 0; row < height; row++) {
        const srcRow = row * bytesPerRow;
        const dstRow = row * width * 4;
        for (let col = 0; col < width; col++) {
          const s = srcRow + col * 4;
          const d = dstRow + col * 4;
          const r = isBgra ? mapped[s + 2] : mapped[s];
          const g = mapped[s + 1];
          const b = isBgra ? mapped[s] : mapped[s + 2];
          const a = mapped[s + 3];
          pixels[d] = r;
          pixels[d + 1] = g;
          pixels[d + 2] = b;
          pixels[d + 3] = a;
          if ((r | g | b | a) !== 0) {
            nonZeroPixels++;
          }
          lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          alphaSum += a;
        }
      }
    } finally {
      staging.unmap();
      staging.destroy();
    }

    const totalPixels = width * height;
    return {
      eye,
      width,
      height,
      layerIndex,
      pixels,
      totalPixels,
      nonZeroPixels,
      meanLuma: totalPixels > 0 ? lumaSum / totalPixels : 0,
      alphaCoverage: totalPixels > 0 ? alphaSum / (totalPixels * 255) : 0,
    };
  }

  /**
   * Reads both left and right eyes independently and computes stereo divergence
   * metrics to catch single-eye blackouts and mono-duplicated eyes.
   */
  async compareStereoEyes(
    layer: XRGPUProjectionLayer,
  ): Promise<StereoEyeComparison> {
    const state = layer[P_GPU_PROJECTION_LAYER];
    const [left, right] = await Promise.all([
      this.readEyePixels(layer, 'left'),
      this.readEyePixels(layer, 'right'),
    ]);

    const len = Math.min(left.pixels.length, right.pixels.length);
    let diffSum = 0;
    let maxAbsDiff = 0;
    let identicalEyes = left.pixels.length === right.pixels.length;

    for (let i = 0; i < len; i++) {
      const diff = Math.abs(left.pixels[i] - right.pixels[i]);
      if (diff > 0) {
        identicalEyes = false;
        diffSum += diff;
        if (diff > maxAbsDiff) {
          maxAbsDiff = diff;
        }
      }
    }

    return {
      leftNonEmpty: left.nonZeroPixels > 0,
      rightNonEmpty: right.nonZeroPixels > 0,
      identicalEyes,
      meanAbsDiff: len > 0 ? diffSum / len : 0,
      maxAbsDiff,
      textureType: state.textureType,
      colorFormat: state.colorFormat,
      depthStencilFormat: state.depthStencilFormat,
      multiview: state.multiview,
      sampleCount: state.sampleCount,
      left,
      right,
    };
  }

  /**
   * Renders an `XRGPUProjectionLayer` (either a 2-layer `texture-array` or a
   * side-by-side `texture`) onto a WebGPU preview canvas (left eye on left half,
   * right eye on right half).
   */
  presentStereoPreview(
    layer: XRGPUProjectionLayer,
    context: XRGPUCanvasContextLike,
  ): void {
    const state = layer[P_GPU_PROJECTION_LAYER];
    if (state.destroyed) {
      throw new DOMException(
        'Cannot present a destroyed XRGPUProjectionLayer.',
        'InvalidStateError',
      );
    }
    if (
      typeof this._device.createCommandEncoder !== 'function' ||
      typeof this._device.createShaderModule !== 'function' ||
      typeof this._device.createRenderPipeline !== 'function' ||
      typeof this._device.createSampler !== 'function' ||
      typeof this._device.createBindGroup !== 'function' ||
      !this._device.queue
    ) {
      throw new Error(
        'GPUDevice must support WebGPU render pipelines to present stereo preview.',
      );
    }

    const arrayed = state.textureType === 'texture-array';
    const targetTex = context.getCurrentTexture();
    const targetFormat = targetTex.format;
    const cacheKey = `${state.textureType}:${targetFormat}`;
    let cached = this._previewPipelineCache.get(cacheKey);
    if (!cached) {
      const module = this._device.createShaderModule({
        label: `IWER stereo preview blit (${state.textureType})`,
        code: arrayed ? STEREO_ARRAY_BLIT_WGSL : STEREO_2D_BLIT_WGSL,
      });
      const pipeline = this._device.createRenderPipeline({
        label: `IWER stereo preview pipeline (${cacheKey})`,
        layout: 'auto',
        vertex: { module, entryPoint: 'vsMain' },
        fragment: {
          module,
          entryPoint: 'fsMain',
          targets: [{ format: targetFormat }],
        },
        primitive: { topology: 'triangle-list' },
      });
      const sampler = this._device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
      });
      cached = { pipeline, sampler };
      this._previewPipelineCache.set(cacheKey, cached);
    }

    const sourceView = arrayed
      ? state.colorTexture.createView({
          dimension: '2d-array',
          baseArrayLayer: 0,
          arrayLayerCount: state.colorTexture.depthOrArrayLayers,
        })
      : state.colorTexture.createView({
          dimension: '2d',
          baseArrayLayer: 0,
          arrayLayerCount: 1,
        });
    const pipelineWithLayout = cached.pipeline as {
      getBindGroupLayout?: (index: number) => unknown;
    };
    const bindGroup = this._device.createBindGroup({
      layout: pipelineWithLayout.getBindGroupLayout?.(0),
      entries: [
        { binding: 0, resource: cached.sampler },
        { binding: 1, resource: sourceView },
      ],
    });

    const encoder = this._device.createCommandEncoder({
      label: 'IWER stereo preview encoder',
    }) as XRGPUCommandEncoderLike;
    const pass = encoder.beginRenderPass!({
      colorAttachments: [
        {
          view: targetTex.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.setPipeline(cached.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    this._device.queue.submit([encoder.finish()]);
  }
}
