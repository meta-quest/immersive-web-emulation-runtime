/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {
  P_COMPOSITION_LAYER,
  P_DEVICE,
  P_FRAME,
  P_GPU_BINDING,
  P_GPU_LAYER,
  P_SESSION,
  P_VIEW,
} from '../private.js';
import type { XRSession } from '../session/XRSession.js';
import { XREye, XRView } from '../views/XRView.js';
import { XRViewport } from '../views/XRViewport.js';
import { XRProjectionLayer } from './XRProjectionLayer.js';

/*
 * WebXR/WebGPU binding (https://immersive-web.github.io/WebXR-WebGPU-Binding/)
 * for the emulator. A 'webgpu' session renders into the GPUTextures of an
 * XRGPUBinding projection layer; IWER draws those textures into a canvas of
 * its own (one eye or both side by side) after the page's frame callbacks,
 * where an XRWebGLLayer session draws straight into the page's canvas.
 *
 * IWER does not depend on @webgpu/types: the GPU objects are typed only as
 * far as this file uses them.
 */

type GPUTextureFormatName = string;
interface IWERGPUTexture {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormatName;
  createView(descriptor?: object): unknown;
  destroy(): void;
}
interface IWERGPUCommandEncoder {
  beginRenderPass(descriptor: object): {
    setPipeline(pipeline: unknown): void;
    setBindGroup(index: number, group: unknown): void;
    setViewport(
      x: number,
      y: number,
      w: number,
      h: number,
      minDepth: number,
      maxDepth: number,
    ): void;
    draw(vertexCount: number): void;
    end(): void;
  };
  finish(): unknown;
}
/** The parts of a GPUDevice IWER calls. */
export interface IWERGPUDevice {
  createTexture(descriptor: object): IWERGPUTexture;
  createShaderModule(descriptor: { code: string }): unknown;
  createRenderPipeline(descriptor: object): {
    getBindGroupLayout(index: number): unknown;
  };
  createBindGroup(descriptor: object): unknown;
  createCommandEncoder(descriptor?: object): IWERGPUCommandEncoder;
  readonly queue: { submit(commandBuffers: unknown[]): void };
}
interface IWERGPUCanvasContext {
  configure(configuration: object): void;
  unconfigure(): void;
  getCurrentTexture(): IWERGPUTexture;
}

/** GPUTextureUsage flags (WebGPU IDL), so IWER does not need the global. */
const TEXTURE_USAGE_COPY_SRC = 0x01;
const TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;

/** Projection layers always hold one array layer per eye. */
const VIEW_COUNT = 2;

/** `XRGPUProjectionLayerInit` (WebXR/WebGPU binding). */
export interface XRGPUProjectionLayerInit {
  colorFormat: GPUTextureFormatName;
  depthStencilFormat?: GPUTextureFormatName | null;
  textureUsage?: number;
  scaleFactor?: number;
}

function navigatorGPU():
  | { getPreferredCanvasFormat?: () => GPUTextureFormatName }
  | undefined {
  return (globalThis.navigator as { gpu?: any } | undefined)?.gpu;
}

function preferredCanvasFormat(): GPUTextureFormatName {
  return navigatorGPU()?.getPreferredCanvasFormat?.() ?? 'bgra8unorm';
}

/**
 * The colour formats a projection layer accepts, as a UA's compositor would:
 * the preferred canvas format, its sRGB variant and rgba16float.
 */
export function supportedColorFormats(): GPUTextureFormatName[] {
  const preferred = preferredCanvasFormat();
  return [preferred, `${preferred}-srgb`, 'rgba16float'];
}

// Only IWER constructs XRGPUSubImage; the interface has no constructor.
const SUB_IMAGE_TOKEN = Symbol('@iwer/xr-gpu-sub-image');

/**
 * Whether the emulator can grant the 'webgpu' session feature: the page has
 * WebGPU and IWER composites the layers itself (not host mode).
 */
export function supportsWebGPUSessions(hasHost: boolean): boolean {
  return !hasHost && navigatorGPU() !== undefined;
}

function hasStencil(format: GPUTextureFormatName): boolean {
  return format.includes('stencil');
}

/**
 * `XRGPUSubImage`: one view's region of a projection layer. The layer keeps
 * one per eye and hands out the same objects every frame. Unlike a UA's
 * swapchain, the textures stay valid after the frame (until the layer is
 * destroyed or its session ends); getViewSubImage itself is frame-checked.
 */
export class XRGPUSubImage {
  readonly colorTexture: IWERGPUTexture;
  readonly depthStencilTexture: IWERGPUTexture | null;
  readonly motionVectorTexture: IWERGPUTexture | null = null;
  readonly imageIndex: number;
  readonly viewport: XRViewport;
  readonly colorTextureWidth: number;
  readonly colorTextureHeight: number;
  private readonly viewDescriptor: Readonly<Record<string, unknown>>;

  constructor(
    token: symbol,
    colorTexture: IWERGPUTexture,
    depthStencilTexture: IWERGPUTexture | null,
    imageIndex: number,
    width: number,
    height: number,
  ) {
    if (token !== SUB_IMAGE_TOKEN) {
      throw new TypeError('Illegal constructor');
    }
    this.colorTexture = colorTexture;
    this.depthStencilTexture = depthStencilTexture;
    this.imageIndex = imageIndex;
    this.colorTextureWidth = width;
    this.colorTextureHeight = height;
    // every eye owns a whole array layer
    this.viewport = new XRViewport(0, 0, width, height);
    this.viewDescriptor = Object.freeze({
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: imageIndex,
      arrayLayerCount: 1,
    });
  }

  get depthStencilTextureWidth(): number | null {
    return this.depthStencilTexture ? this.colorTextureWidth : null;
  }

  get depthStencilTextureHeight(): number | null {
    return this.depthStencilTexture ? this.colorTextureHeight : null;
  }

  /** GPUTextureViewDescriptor selecting this view's array layer. */
  getViewDescriptor(): Readonly<Record<string, unknown>> {
    return this.viewDescriptor;
  }
}

// Draws one array layer of the projection layer into the presentation
// canvas. textureLoad (no sampler) works for filterable and unfilterable
// colour formats alike; the canvas is sized so texels map 1:1. -srgb layers
// load as linear values and rgba16float layers hold linear values: both are
// drawn through an sRGB view of the canvas, which encodes them again as a
// UA's compositor would.
const PRESENT_SHADER = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};
@vertex fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  var out: VertexOut;
  out.position = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}
@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(src));
  let texel = min(vec2u(in.uv * size), vec2u(size) - vec2u(1u));
  return textureLoad(src, texel, 0);
}
`;

/** Presents a projection layer into a canvas IWER puts on the page. */
class XRGPULayerPresenter {
  readonly canvas: HTMLCanvasElement;
  private context: IWERGPUCanvasContext | null = null;
  private pipeline: ReturnType<IWERGPUDevice['createRenderPipeline']> | null =
    null;
  private bindGroups: unknown[] = [];
  // the canvas format, or its sRGB variant for -srgb and float layers
  private viewFormat: GPUTextureFormatName = 'bgra8unorm';
  private readonly viewDescriptor = { format: 'bgra8unorm' };
  // reused render pass descriptors (only the view changes per frame)
  private readonly colorAttachment = {
    view: null as unknown,
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
    loadOp: 'clear',
    storeOp: 'store',
  };
  private readonly passDescriptor = {
    colorAttachments: [this.colorAttachment],
  };
  private stereoHintShown = false;

  constructor(
    private readonly device: IWERGPUDevice,
    private readonly layer: XRGPUProjectionLayer,
    // the device's stereo mode when the layer was created
    private readonly createdStereo: boolean,
  ) {
    this.canvas = document.createElement('canvas');
    this.canvas.dataset.iwerWebgpuLayer = 'true';
    // the canvas keeps the layer's pixel size; CSS fits it to the window
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.objectFit = 'contain';
  }

  private setup(): boolean {
    if (this.context) {
      return true;
    }
    const context = this.canvas.getContext(
      'webgpu' as any,
    ) as unknown as IWERGPUCanvasContext | null;
    if (!context) {
      console.warn(
        'IWER: cannot present XRGPUBinding layers: no webgpu canvas context.',
      );
      return false;
    }
    const canvasFormat = preferredCanvasFormat();
    this.viewFormat =
      this.layer[P_GPU_LAYER].colorFormat === canvasFormat
        ? canvasFormat
        : `${canvasFormat}-srgb`;
    this.viewDescriptor.format = this.viewFormat;
    context.configure({
      device: this.device,
      format: canvasFormat,
      viewFormats: this.viewFormat === canvasFormat ? [] : [this.viewFormat],
      // transparent pixels show the synthetic environment underneath (AR)
      alphaMode: 'premultiplied',
      usage: TEXTURE_USAGE_RENDER_ATTACHMENT,
    });
    const module = this.device.createShaderModule({ code: PRESENT_SHADER });
    this.pipeline = this.device.createRenderPipeline({
      label: 'IWER XRGPUBinding present',
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [{ format: this.viewFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const colorTexture = this.layer[P_GPU_LAYER].colorTexture;
    const bindGroupLayout = this.pipeline.getBindGroupLayout(0);
    for (let i = 0; i < VIEW_COUNT; i++) {
      this.bindGroups.push(
        this.device.createBindGroup({
          layout: bindGroupLayout,
          entries: [
            {
              binding: 0,
              resource: colorTexture.createView({
                dimension: '2d',
                baseArrayLayer: i,
                arrayLayerCount: 1,
                mipLevelCount: 1,
              }),
            },
          ],
        }),
      );
    }
    this.context = context;
    return true;
  }

  /**
   * Draws the layer's eyes (left only when mono) into the canvas.
   *
   * The per-eye texture size is fixed when the layer is created (half the
   * window width in stereo, the full width in mono), as on a real UA. If the
   * DevUI stereo toggle changes `stereo` afterwards, the eyes are still drawn
   * at that size: mono -> stereo shows two full-width eyes letterboxed to
   * half height, stereo -> mono shows one half-width eye pillarboxed. The
   * WebGL path re-splits the canvas every frame instead. Nothing is
   * distorted (the projection aspect follows the texture); recreating the
   * layer picks up the new size, so a one-time console hint says so.
   */
  present(stereo: boolean): void {
    if (!this.setup()) {
      return;
    }
    if (stereo !== this.createdStereo && !this.stereoHintShown) {
      this.stereoHintShown = true;
      console.info(
        `IWER: stereo was turned ${stereo ? 'on' : 'off'} after this XRGPUProjectionLayer was created, so its view is ${stereo ? 'letterboxed' : 'pillarboxed'}. Create a new projection layer to fill the window.`,
      );
    }
    const { textureWidth, textureHeight } = this.layer;
    const eyes = stereo ? VIEW_COUNT : 1;
    const width = textureWidth * eyes;
    if (this.canvas.width !== width || this.canvas.height !== textureHeight) {
      this.canvas.width = width;
      this.canvas.height = textureHeight;
    }
    this.colorAttachment.view = this.context!.getCurrentTexture().createView(
      this.viewDescriptor,
    );
    const encoder = this.device.createCommandEncoder({
      label: 'IWER XRGPUBinding present',
    });
    const pass = encoder.beginRenderPass(this.passDescriptor);
    pass.setPipeline(this.pipeline);
    for (let i = 0; i < eyes; i++) {
      pass.setViewport(i * textureWidth, 0, textureWidth, textureHeight, 0, 1);
      pass.setBindGroup(0, this.bindGroups[i]);
      pass.draw(3);
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    this.colorAttachment.view = null;
  }

  release(): void {
    this.context?.unconfigure();
    this.context = null;
    this.pipeline = null;
    this.bindGroups.length = 0;
  }
}

/** `XRProjectionLayer` created by an `XRGPUBinding`; backed by GPUTextures. */
export class XRGPUProjectionLayer extends XRProjectionLayer {
  [P_GPU_LAYER]: {
    binding: XRGPUBinding;
    device: IWERGPUDevice;
    colorFormat: GPUTextureFormatName;
    colorTexture: IWERGPUTexture;
    depthStencilTexture: IWERGPUTexture | null;
    depthStencilFormat: GPUTextureFormatName | null;
    subImages: [XRGPUSubImage, XRGPUSubImage];
    presenter: XRGPULayerPresenter;
    destroyed: boolean;
    clearPassDescriptors: object[] | null;
    /** Clears both eyes at the start of a frame. */
    clear: () => void;
    /** Draws the frame into the presentation canvas. */
    present: (stereo: boolean) => void;
    release: () => void;
  };

  constructor(
    binding: XRGPUBinding,
    session: XRSession,
    device: IWERGPUDevice,
    init: XRGPUProjectionLayerInit,
    size: { width: number; height: number; stereo: boolean },
  ) {
    super(
      session,
      {},
      { width: size.width, height: size.height, arraySize: VIEW_COUNT },
      'texture-array',
    );
    const textureSize = [size.width, size.height, VIEW_COUNT];
    const colorTexture = device.createTexture({
      label: 'IWER XRGPUBinding projection layer color',
      size: textureSize,
      format: init.colorFormat,
      dimension: '2d',
      // IWER samples the texture to present it
      usage:
        (init.textureUsage ?? TEXTURE_USAGE_RENDER_ATTACHMENT) |
        TEXTURE_USAGE_RENDER_ATTACHMENT |
        TEXTURE_USAGE_TEXTURE_BINDING |
        TEXTURE_USAGE_COPY_SRC,
    });
    const depthStencilFormat = init.depthStencilFormat ?? null;
    const depthStencilTexture = depthStencilFormat
      ? device.createTexture({
          label: 'IWER XRGPUBinding projection layer depth/stencil',
          size: textureSize,
          format: depthStencilFormat,
          dimension: '2d',
          // textureUsage describes the colour texture; depth formats cannot
          // take most of its flags (STORAGE_BINDING, for one)
          usage:
            TEXTURE_USAGE_RENDER_ATTACHMENT |
            ((init.textureUsage ?? 0) & TEXTURE_USAGE_TEXTURE_BINDING),
        })
      : null;
    const subImages: [XRGPUSubImage, XRGPUSubImage] = [
      new XRGPUSubImage(
        SUB_IMAGE_TOKEN,
        colorTexture,
        depthStencilTexture,
        0,
        size.width,
        size.height,
      ),
      new XRGPUSubImage(
        SUB_IMAGE_TOKEN,
        colorTexture,
        depthStencilTexture,
        1,
        size.width,
        size.height,
      ),
    ];
    this[P_GPU_LAYER] = {
      binding,
      device,
      colorFormat: init.colorFormat,
      colorTexture,
      depthStencilTexture,
      depthStencilFormat,
      subImages,
      presenter: new XRGPULayerPresenter(device, this, size.stereo),
      destroyed: false,
      clearPassDescriptors: null,
      clear: () => {
        const state = this[P_GPU_LAYER];
        if (state.destroyed) return;
        if (!state.clearPassDescriptors) {
          state.clearPassDescriptors = subImages.map((subImage) =>
            this.createClearPass(subImage),
          );
        }
        const encoder = device.createCommandEncoder({
          label: 'IWER XRGPUBinding frame clear',
        });
        for (const descriptor of state.clearPassDescriptors) {
          encoder.beginRenderPass(descriptor).end();
        }
        device.queue.submit([encoder.finish()]);
      },
      present: (stereo: boolean) => {
        if (this[P_GPU_LAYER].destroyed) return;
        this[P_GPU_LAYER].presenter.present(stereo);
      },
      release: () => {
        this[P_GPU_LAYER].presenter.release();
      },
    };
    // the session destroys its layers when it ends
    session[P_SESSION].gpuLayers.add(this);
  }

  private createClearPass(subImage: XRGPUSubImage): object {
    const { depthStencilTexture, depthStencilFormat } = this[P_GPU_LAYER];
    const viewDescriptor = subImage.getViewDescriptor();
    const descriptor: Record<string, unknown> = {
      colorAttachments: [
        {
          view: subImage.colorTexture.createView(viewDescriptor),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    };
    if (depthStencilTexture && depthStencilFormat) {
      const stencil = hasStencil(depthStencilFormat);
      descriptor.depthStencilAttachment = {
        view: depthStencilTexture.createView(viewDescriptor),
        depthClearValue: 1,
        depthLoadOp: depthStencilFormat === 'stencil8' ? undefined : 'clear',
        depthStoreOp: depthStencilFormat === 'stencil8' ? undefined : 'store',
        stencilClearValue: 0,
        stencilLoadOp: stencil ? 'clear' : undefined,
        stencilStoreOp: stencil ? 'store' : undefined,
      };
    }
    return descriptor;
  }

  /** The canvas IWER presents this layer in. */
  get presentationCanvas(): HTMLCanvasElement {
    return this[P_GPU_LAYER].presenter.canvas;
  }

  /** False only when the layer was created with a depth/stencil format. */
  get ignoreDepthValues(): boolean {
    return this[P_GPU_LAYER].depthStencilTexture === null;
  }

  destroy(): void {
    const state = this[P_GPU_LAYER];
    if (state.destroyed) return;
    state.destroyed = true;
    this[P_COMPOSITION_LAYER].session[P_SESSION].gpuLayers.delete(this);
    state.presenter.release();
    state.colorTexture.destroy();
    state.depthStencilTexture?.destroy();
  }
}

/** `XRGPUBinding` (WebXR/WebGPU binding) for emulated 'webgpu' sessions. */
export class XRGPUBinding {
  [P_GPU_BINDING]: {
    session: XRSession;
    device: IWERGPUDevice;
  };

  constructor(session: XRSession, device: IWERGPUDevice) {
    const sessionState = session?.[P_SESSION];
    if (!sessionState) {
      throw new TypeError(
        "Failed to construct 'XRGPUBinding': parameter 1 is not an IWER XRSession.",
      );
    }
    if (sessionState.ended) {
      throw new DOMException(
        'Cannot create an XRGPUBinding for an XRSession which has already ended.',
        'InvalidStateError',
      );
    }
    if (sessionState.mode === 'inline') {
      throw new DOMException(
        'Cannot create an XRGPUBinding for an inline XRSession.',
        'InvalidStateError',
      );
    }
    if (!sessionState.enabledFeatures.includes('webgpu')) {
      throw new DOMException(
        'Cannot create an XRGPUBinding with a WebGL-based XRSession.',
        'InvalidStateError',
      );
    }
    if (!device || typeof device.createTexture !== 'function') {
      throw new TypeError(
        "Failed to construct 'XRGPUBinding': parameter 2 is not a GPUDevice.",
      );
    }
    this[P_GPU_BINDING] = { session, device };
  }

  get nativeProjectionScaleFactor(): number {
    return 1;
  }

  /** The canvas' preferred format, so presenting needs no conversion. */
  getPreferredColorFormat(): GPUTextureFormatName {
    return preferredCanvasFormat();
  }

  createProjectionLayer(init: XRGPUProjectionLayerInit): XRProjectionLayer {
    const { session, device } = this[P_GPU_BINDING];
    if (session[P_SESSION].ended) {
      throw new DOMException(
        'Cannot create a layer for an XRSession which has already ended.',
        'InvalidStateError',
      );
    }
    if (!init || typeof init.colorFormat !== 'string') {
      throw new TypeError(
        "Failed to execute 'createProjectionLayer': colorFormat is required.",
      );
    }
    const formats = supportedColorFormats();
    if (!formats.includes(init.colorFormat)) {
      throw new TypeError(
        `Failed to execute 'createProjectionLayer': unsupported colorFormat '${init.colorFormat}' (supported: ${formats.join(', ')}).`,
      );
    }
    if (init.scaleFactor !== undefined && !Number.isFinite(init.scaleFactor)) {
      throw new TypeError(
        "Failed to execute 'createProjectionLayer': scaleFactor is not a finite number.",
      );
    }
    // Same per-eye size as an XRWebGLLayer in the emulator: the window,
    // split in two when stereo is on.
    const stereo = session[P_SESSION].device[P_DEVICE].stereoEnabled;
    const scale = Math.min(Math.max(init.scaleFactor ?? 1, 0.2), 1);
    const width = Math.max(
      1,
      Math.floor((stereo ? 0.5 : 1) * window.innerWidth * scale),
    );
    const height = Math.max(1, Math.floor(window.innerHeight * scale));
    return new XRGPUProjectionLayer(this, session, device, init, {
      width,
      height,
      stereo,
    });
  }

  createQuadLayer(): never {
    throw new DOMException(
      'IWER supports only projection layers for XRGPUBinding.',
      'NotSupportedError',
    );
  }

  createCylinderLayer(): never {
    return this.createQuadLayer();
  }

  createEquirectLayer(): never {
    return this.createQuadLayer();
  }

  createCubeLayer(): never {
    return this.createQuadLayer();
  }

  getSubImage(): never {
    return this.createQuadLayer();
  }

  getViewSubImage(layer: XRProjectionLayer, view: XRView): XRGPUSubImage {
    const { session } = this[P_GPU_BINDING];
    if (session[P_SESSION].ended) {
      throw new DOMException(
        'The XRSession has already ended.',
        'InvalidStateError',
      );
    }
    if (
      !(layer instanceof XRGPUProjectionLayer) ||
      layer[P_GPU_LAYER].binding !== this
    ) {
      throw new DOMException(
        'Layer was not created by this XRGPUBinding.',
        'InvalidStateError',
      );
    }
    if (layer[P_GPU_LAYER].destroyed) {
      throw new DOMException('Layer has been destroyed.', 'InvalidStateError');
    }
    if (!(view instanceof XRView) || view[P_VIEW].session !== session) {
      throw new DOMException(
        'View does not belong to the binding XRSession.',
        'InvalidStateError',
      );
    }
    // only inside the animation frame callback whose pose made the view
    const frame = session[P_SESSION].activeFrame;
    if (
      !frame ||
      !frame[P_FRAME].active ||
      !frame[P_FRAME].animationFrame ||
      (view[P_VIEW].frame !== null && view[P_VIEW].frame !== frame)
    ) {
      throw new DOMException(
        'getViewSubImage must be called with a view of the active animation frame.',
        'InvalidStateError',
      );
    }
    return layer[P_GPU_LAYER].subImages[view.eye === XREye.Right ? 1 : 0];
  }
}
