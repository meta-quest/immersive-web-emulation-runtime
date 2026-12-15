/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {
  P_COMPOSITION_LAYER,
  P_FRAME,
  P_GPU_BINDING,
  P_GPU_PROJECTION_LAYER,
  P_SESSION,
  P_VIEW,
} from '../private.js';
import {
  XRCompositionLayer,
  type XRTextureType,
} from '../layers/XRProjectionLayer.js';
import { XREye, type XRView } from '../views/XRView.js';
import { XRViewport } from '../views/XRViewport.js';

import type { XRSession } from '../session/XRSession.js';

/** WebGPU GPUTextureUsage flags used by WebXR WebGPU Binding. */
export const XRGPU_TEXTURE_USAGE = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
} as const;

export interface XRGPUTextureViewDescriptorLike {
  format?: string;
  dimension?: '1d' | '2d' | '2d-array' | 'cube' | 'cube-array' | '3d';
  aspect?: 'all' | 'stencil-only' | 'depth-only';
  baseMipLevel?: number;
  mipLevelCount?: number;
  baseArrayLayer?: number;
  arrayLayerCount?: number;
  label?: string;
}

export interface XRGPUTextureLike {
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
  readonly format: string;
  readonly sampleCount?: number;
  readonly usage?: number;
  createView(descriptor?: XRGPUTextureViewDescriptorLike): unknown;
  destroy(): void;
}

export interface XRGPUTextureDescriptorLike {
  label?: string;
  size: {
    width: number;
    height: number;
    depthOrArrayLayers?: number;
  };
  mipLevelCount?: number;
  sampleCount?: number;
  dimension?: '1d' | '2d' | '3d';
  format: string;
  usage: number;
}

export interface XRGPUDeviceLike {
  readonly features?: { has(feature: string): boolean };
  readonly limits?: { readonly maxTextureDimension2D?: number };
  createTexture(descriptor: XRGPUTextureDescriptorLike): XRGPUTextureLike;
  createCommandEncoder?(descriptor?: { label?: string }): unknown;
  createBuffer?(descriptor: {
    label?: string;
    size: number;
    usage: number;
  }): unknown;
  createShaderModule?(descriptor: { label?: string; code: string }): unknown;
  createRenderPipeline?(descriptor: unknown): unknown;
  createSampler?(descriptor?: unknown): unknown;
  createBindGroup?(descriptor?: unknown): unknown;
  readonly queue?: {
    submit(commandBuffers: unknown[]): void;
  };
}

/** WebXR WebGPU Binding `XRGPUProjectionLayerInit`. */
export interface XRGPUProjectionLayerInit {
  colorFormat?: string;
  depthStencilFormat?: string | null;
  textureUsage?: number;
  textureType?: XRTextureType;
  scaleFactor?: number;
  clearOnAccess?: boolean;
  /** Request multiview (single-pass stereo) presentation when supported. */
  multiview?: boolean;
  /** Request multisample count (e.g. 4); clamped to 1 when unsupported. */
  sampleCount?: number;
}

const DEFAULT_EYE_WIDTH = 1280;
const DEFAULT_EYE_HEIGHT = 1280;
const DEFAULT_DEPTH_STENCIL_FORMAT = 'depth24plus-stencil8';

const LAYOUT_OF: Readonly<Record<XRTextureType, string>> = {
  'texture-array': 'default',
  texture: 'stereo',
};

/**
 * WebXR WebGPU Binding `XRGPUSubImage`.
 * Returned by {@link XRGPUBinding.getViewSubImage} for a view in an active XRFrame.
 */
export class XRGPUSubImage {
  readonly colorTexture: XRGPUTextureLike;
  readonly depthStencilTexture: XRGPUTextureLike | null;
  readonly motionVectorTexture: XRGPUTextureLike | null = null;
  readonly viewport: XRViewport;
  private readonly _viewDescriptor: XRGPUTextureViewDescriptorLike;

  constructor(
    colorTexture: XRGPUTextureLike,
    depthStencilTexture: XRGPUTextureLike | null,
    viewport: XRViewport,
    viewDescriptor: XRGPUTextureViewDescriptorLike,
  ) {
    this.colorTexture = colorTexture;
    this.depthStencilTexture = depthStencilTexture;
    this.viewport = viewport;
    this._viewDescriptor = { ...viewDescriptor };
  }

  get colorTextureWidth(): number {
    return this.colorTexture.width;
  }

  get colorTextureHeight(): number {
    return this.colorTexture.height;
  }

  getViewDescriptor(): XRGPUTextureViewDescriptorLike {
    return { ...this._viewDescriptor };
  }
}

/**
 * WebXR WebGPU Binding `XRProjectionLayer` backed by real `GPUTexture`s.
 */
export class XRGPUProjectionLayer extends XRCompositionLayer {
  [P_GPU_PROJECTION_LAYER]: {
    binding: XRGPUBinding;
    device: XRGPUDeviceLike;
    textureType: XRTextureType;
    colorFormat: string;
    depthStencilFormat: string | null;
    textureUsage: number;
    scaleFactor: number;
    eyeWidth: number;
    eyeHeight: number;
    viewCount: number;
    multiview: boolean;
    sampleCount: number;
    colorTexture: XRGPUTextureLike;
    depthStencilTexture: XRGPUTextureLike | null;
    msaaColorTexture: XRGPUTextureLike | null;
    msaaDepthStencilTexture: XRGPUTextureLike | null;
    subImages: [XRGPUSubImage, XRGPUSubImage];
    multiviewSubImage: XRGPUSubImage;
    fixedFoveation: number | null;
    destroyed: boolean;
  };

  constructor(
    session: XRSession,
    binding: XRGPUBinding,
    device: XRGPUDeviceLike,
    options: {
      textureType: XRTextureType;
      colorFormat: string;
      depthStencilFormat: string | null;
      textureUsage: number;
      scaleFactor: number;
      eyeWidth: number;
      eyeHeight: number;
      viewCount: number;
      multiview: boolean;
      sampleCount: number;
    },
  ) {
    super({ session, layout: LAYOUT_OF[options.textureType] });
    const arrayed = options.textureType === 'texture-array';
    const texWidth = arrayed
      ? options.eyeWidth
      : options.eyeWidth * options.viewCount;
    const texHeight = options.eyeHeight;
    const arrayLength = arrayed ? options.viewCount : 1;

    const colorUsage =
      options.textureUsage |
      XRGPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
      XRGPU_TEXTURE_USAGE.TEXTURE_BINDING |
      XRGPU_TEXTURE_USAGE.COPY_SRC;

    const colorTexture = device.createTexture({
      label: `IWER XRGPUProjectionLayer color (${options.textureType})`,
      size: {
        width: texWidth,
        height: texHeight,
        depthOrArrayLayers: arrayLength,
      },
      dimension: '2d',
      mipLevelCount: 1,
      sampleCount: 1,
      format: options.colorFormat,
      usage: colorUsage,
    });

    const depthStencilTexture =
      options.depthStencilFormat !== null
        ? device.createTexture({
            label: `IWER XRGPUProjectionLayer depth (${options.textureType})`,
            size: {
              width: texWidth,
              height: texHeight,
              depthOrArrayLayers: arrayLength,
            },
            dimension: '2d',
            mipLevelCount: 1,
            sampleCount: 1,
            format: options.depthStencilFormat,
            usage:
              XRGPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
              XRGPU_TEXTURE_USAGE.TEXTURE_BINDING,
          })
        : null;

    const msaaArrayLayers =
      arrayed && device.features?.has('multisample-array') ? arrayLength : 1;
    const msaaColorTexture =
      options.sampleCount > 1
        ? device.createTexture({
            label: `IWER XRGPUProjectionLayer MSAA color (${options.sampleCount}x)`,
            size: {
              width: texWidth,
              height: texHeight,
              depthOrArrayLayers: msaaArrayLayers,
            },
            dimension: '2d',
            mipLevelCount: 1,
            sampleCount: options.sampleCount,
            format: options.colorFormat,
            usage: XRGPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
          })
        : null;

    const msaaDepthStencilTexture =
      options.sampleCount > 1 && options.depthStencilFormat !== null
        ? device.createTexture({
            label: `IWER XRGPUProjectionLayer MSAA depth (${options.sampleCount}x)`,
            size: {
              width: texWidth,
              height: texHeight,
              depthOrArrayLayers: msaaArrayLayers,
            },
            dimension: '2d',
            mipLevelCount: 1,
            sampleCount: options.sampleCount,
            format: options.depthStencilFormat,
            usage: XRGPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
          })
        : null;

    const buildSubImage = (eyeIndex: 0 | 1): XRGPUSubImage => {
      const clampedIndex = Math.min(eyeIndex, Math.max(0, arrayLength - 1));
      const viewport = arrayed
        ? new XRViewport(0, 0, options.eyeWidth, options.eyeHeight)
        : new XRViewport(
            eyeIndex === 0 ? 0 : options.eyeWidth,
            0,
            options.eyeWidth,
            options.eyeHeight,
          );
      return new XRGPUSubImage(colorTexture, depthStencilTexture, viewport, {
        dimension: '2d',
        baseMipLevel: 0,
        mipLevelCount: 1,
        baseArrayLayer: arrayed ? clampedIndex : 0,
        arrayLayerCount: 1,
      });
    };

    const multiviewSubImage = new XRGPUSubImage(
      colorTexture,
      depthStencilTexture,
      new XRViewport(0, 0, options.eyeWidth, options.eyeHeight),
      {
        dimension: arrayed ? '2d-array' : '2d',
        baseMipLevel: 0,
        mipLevelCount: 1,
        baseArrayLayer: 0,
        arrayLayerCount: arrayed ? arrayLength : 1,
      },
    );

    this[P_GPU_PROJECTION_LAYER] = {
      binding,
      device,
      textureType: options.textureType,
      colorFormat: options.colorFormat,
      depthStencilFormat: options.depthStencilFormat,
      textureUsage: colorUsage,
      scaleFactor: options.scaleFactor,
      eyeWidth: options.eyeWidth,
      eyeHeight: options.eyeHeight,
      viewCount: options.viewCount,
      multiview: options.multiview,
      sampleCount: options.sampleCount,
      colorTexture,
      depthStencilTexture,
      msaaColorTexture,
      msaaDepthStencilTexture,
      subImages: [buildSubImage(0), buildSubImage(1)],
      multiviewSubImage,
      fixedFoveation: 0,
      destroyed: false,
    };
  }

  get textureWidth(): number {
    return this[P_GPU_PROJECTION_LAYER].colorTexture.width;
  }

  get textureHeight(): number {
    return this[P_GPU_PROJECTION_LAYER].colorTexture.height;
  }

  get textureArrayLength(): number {
    return this[P_GPU_PROJECTION_LAYER].colorTexture.depthOrArrayLayers;
  }

  get textureType(): XRTextureType {
    return this[P_GPU_PROJECTION_LAYER].textureType;
  }

  get colorFormat(): string {
    return this[P_GPU_PROJECTION_LAYER].colorFormat;
  }

  get depthStencilFormat(): string | null {
    return this[P_GPU_PROJECTION_LAYER].depthStencilFormat;
  }

  get ignoreDepthValues(): boolean {
    return this[P_GPU_PROJECTION_LAYER].depthStencilTexture === null;
  }

  get fixedFoveation(): number | null {
    return this[P_GPU_PROJECTION_LAYER].fixedFoveation;
  }

  set fixedFoveation(value: number | null) {
    this[P_GPU_PROJECTION_LAYER].fixedFoveation =
      value === null ? null : Math.max(0, Math.min(1, value));
  }

  get scaleFactor(): number {
    return this[P_GPU_PROJECTION_LAYER].scaleFactor;
  }

  get multiview(): boolean {
    return this[P_GPU_PROJECTION_LAYER].multiview;
  }

  get sampleCount(): number {
    return this[P_GPU_PROJECTION_LAYER].sampleCount;
  }

  get msaaColorTexture(): XRGPUTextureLike | null {
    return this[P_GPU_PROJECTION_LAYER].msaaColorTexture;
  }

  get msaaDepthStencilTexture(): XRGPUTextureLike | null {
    return this[P_GPU_PROJECTION_LAYER].msaaDepthStencilTexture;
  }

  override destroy(): void {
    const state = this[P_GPU_PROJECTION_LAYER];
    if (state.destroyed) {
      return;
    }
    state.destroyed = true;
    state.colorTexture.destroy();
    state.depthStencilTexture?.destroy();
    state.msaaColorTexture?.destroy();
    state.msaaDepthStencilTexture?.destroy();
  }
}

/**
 * WebXR WebGPU Binding `XRGPUBinding`.
 * Allocates WebGPU projection layers sized from the active emulated headset's
 * recommended per-eye resolution and serves per-view `XRGPUSubImage` handles.
 */
export class XRGPUBinding {
  [P_GPU_BINDING]: {
    session: XRSession;
    device: XRGPUDeviceLike;
  };

  readonly nativeProjectionScaleFactor = 1.0;
  readonly usesDepthValues = false;

  constructor(session: XRSession, device: XRGPUDeviceLike) {
    if (!session || !(P_SESSION in session)) {
      throw new TypeError('XRGPUBinding requires a valid XRSession.');
    }
    if (session[P_SESSION].ended) {
      throw new DOMException(
        'Cannot create XRGPUBinding for an ended XRSession.',
        'InvalidStateError',
      );
    }
    if (session[P_SESSION].mode === 'inline') {
      throw new DOMException(
        'XRGPUBinding is only supported for immersive XR sessions.',
        'InvalidStateError',
      );
    }
    if (!device || typeof device.createTexture !== 'function') {
      throw new TypeError('XRGPUBinding requires a valid GPUDevice.');
    }
    this[P_GPU_BINDING] = { session, device };
  }

  get supportsMultiview(): boolean {
    const { session, device } = this[P_GPU_BINDING];
    return Boolean(
      device.features?.has('view-instancing') ||
      session[P_SESSION].device.emulateMultiview,
    );
  }

  get supportsMultiviewMSAA(): boolean {
    const { session, device } = this[P_GPU_BINDING];
    return Boolean(
      device.features?.has('multisample-array') ||
      session[P_SESSION].device.emulateMultiviewMSAA,
    );
  }

  getPreferredColorFormat(): string {
    const nav = globalThis.navigator as
      | (Navigator & { gpu?: { getPreferredCanvasFormat?: () => string } })
      | undefined;
    if (typeof nav?.gpu?.getPreferredCanvasFormat === 'function') {
      return nav.gpu.getPreferredCanvasFormat();
    }
    return 'rgba8unorm';
  }

  createProjectionLayer(
    init: XRGPUProjectionLayerInit = {},
  ): XRGPUProjectionLayer {
    const { session, device } = this[P_GPU_BINDING];
    if (session[P_SESSION].ended) {
      throw new DOMException(
        'XRSession has already ended.',
        'InvalidStateError',
      );
    }

    const xrDevice = session[P_SESSION].device;
    const recommended = xrDevice.recommendedEyeResolution;
    const baseWidth = recommended?.width ?? DEFAULT_EYE_WIDTH;
    const baseHeight = recommended?.height ?? DEFAULT_EYE_HEIGHT;

    const rawScale = init.scaleFactor ?? 1.0;
    if (!Number.isFinite(rawScale) || rawScale <= 0) {
      throw new TypeError('scaleFactor must be a positive finite number.');
    }
    const scaleFactor = Math.max(0.25, Math.min(2.0, rawScale));
    const viewCount = 2;
    const textureType: XRTextureType = init.textureType ?? 'texture-array';
    let eyeWidth = Math.max(1, Math.round(baseWidth * scaleFactor));
    let eyeHeight = Math.max(1, Math.round(baseHeight * scaleFactor));
    const maxDim = device.limits?.maxTextureDimension2D;
    if (typeof maxDim === 'number' && Number.isFinite(maxDim) && maxDim > 0) {
      const maxEyeWidth =
        textureType === 'texture-array'
          ? maxDim
          : Math.floor(maxDim / viewCount);
      if (eyeWidth > maxEyeWidth || eyeHeight > maxDim) {
        const clampRatio = Math.min(maxEyeWidth / eyeWidth, maxDim / eyeHeight);
        eyeWidth = Math.max(1, Math.floor(eyeWidth * clampRatio));
        eyeHeight = Math.max(1, Math.floor(eyeHeight * clampRatio));
      }
    }
    const colorFormat = init.colorFormat ?? this.getPreferredColorFormat();
    const depthStencilFormat =
      init.depthStencilFormat === undefined
        ? DEFAULT_DEPTH_STENCIL_FORMAT
        : init.depthStencilFormat;
    const textureUsage =
      init.textureUsage ?? XRGPU_TEXTURE_USAGE.RENDER_ATTACHMENT;
    const multiview = Boolean(
      init.multiview &&
      textureType === 'texture-array' &&
      this.supportsMultiview,
    );
    const requestedSamples = init.sampleCount ?? 1;
    const sampleCount =
      requestedSamples > 1 && (!multiview || this.supportsMultiviewMSAA)
        ? Math.min(4, requestedSamples)
        : 1;

    return new XRGPUProjectionLayer(session, this, device, {
      textureType,
      colorFormat,
      depthStencilFormat,
      textureUsage,
      scaleFactor,
      eyeWidth,
      eyeHeight,
      viewCount,
      multiview,
      sampleCount,
    });
  }

  getMultiviewSubImage(layer: XRGPUProjectionLayer): XRGPUSubImage {
    const { session } = this[P_GPU_BINDING];
    if (!this.supportsMultiview) {
      throw new DOMException(
        'Multiview is not supported on this XRGPUBinding.',
        'NotSupportedError',
      );
    }
    if (session[P_SESSION].ended) {
      throw new DOMException(
        'XRSession has already ended.',
        'InvalidStateError',
      );
    }
    const frame = session[P_SESSION].activeFrame;
    if (!frame || !frame[P_FRAME].active || !frame[P_FRAME].animationFrame) {
      throw new DOMException(
        'getMultiviewSubImage may only be called inside an active XRFrame callback.',
        'InvalidStateError',
      );
    }
    if (
      !(layer instanceof XRGPUProjectionLayer) ||
      layer[P_COMPOSITION_LAYER].session !== session ||
      layer[P_GPU_PROJECTION_LAYER].binding !== this
    ) {
      throw new DOMException(
        'Layer was not created by this XRGPUBinding.',
        'InvalidStateError',
      );
    }
    if (layer[P_GPU_PROJECTION_LAYER].destroyed) {
      throw new DOMException('Layer has been destroyed.', 'InvalidStateError');
    }
    if (layer[P_GPU_PROJECTION_LAYER].textureType !== 'texture-array') {
      throw new DOMException(
        'getMultiviewSubImage requires a texture-array projection layer.',
        'InvalidStateError',
      );
    }
    return layer[P_GPU_PROJECTION_LAYER].multiviewSubImage;
  }

  getViewSubImage(layer: XRGPUProjectionLayer, view: XRView): XRGPUSubImage {
    const { session } = this[P_GPU_BINDING];
    if (session[P_SESSION].ended) {
      throw new DOMException(
        'XRSession has already ended.',
        'InvalidStateError',
      );
    }
    const frame = session[P_SESSION].activeFrame;
    if (!frame || !frame[P_FRAME].active || !frame[P_FRAME].animationFrame) {
      throw new DOMException(
        'getViewSubImage may only be called inside an active XRFrame callback.',
        'InvalidStateError',
      );
    }
    if (
      !(layer instanceof XRGPUProjectionLayer) ||
      layer[P_COMPOSITION_LAYER].session !== session ||
      layer[P_GPU_PROJECTION_LAYER].binding !== this
    ) {
      throw new DOMException(
        'Layer was not created by this XRGPUBinding.',
        'InvalidStateError',
      );
    }
    if (layer[P_GPU_PROJECTION_LAYER].destroyed) {
      throw new DOMException('Layer has been destroyed.', 'InvalidStateError');
    }
    const eye = view[P_VIEW].eye;
    const index: 0 | 1 = eye === XREye.Right ? 1 : 0;
    return layer[P_GPU_PROJECTION_LAYER].subImages[index];
  }
}

export function getActiveGPUProjectionLayer(
  session: XRSession,
): XRGPUProjectionLayer | null {
  const layers = session[P_SESSION].renderState.layers;
  if (!layers) {
    return null;
  }
  for (let i = 0; i < layers.length; i++) {
    if (layers[i] instanceof XRGPUProjectionLayer) {
      return layers[i] as XRGPUProjectionLayer;
    }
  }
  return null;
}
