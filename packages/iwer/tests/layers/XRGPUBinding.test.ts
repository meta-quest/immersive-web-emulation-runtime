/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {
  XRDevice,
  XRDeviceConfig,
  XRDeviceOptions,
} from '../../src/device/XRDevice';
import {
  XREnvironmentBlendMode,
  XRInteractionMode,
  XRSession,
} from '../../src/session/XRSession';
import { XRSystem } from '../../src/initialization/XRSystem';
import { XRWebGLLayer } from '../../src/layers/XRWebGLLayer';
import { XRWebGLBinding } from '../../src/depth/XRWebGLBinding';
import {
  XRGPUBinding,
  XRGPUProjectionLayer,
  XRGPUSubImage,
} from '../../src/layers/XRGPUBinding';
import {
  XRReferenceSpace,
  XRReferenceSpaceType,
} from '../../src/spaces/XRReferenceSpace';
import { XRFrame } from '../../src/frameloop/XRFrame';
import { XRView } from '../../src/views/XRView';
import { metaQuestTouchPlus } from '../../src/device/configs/controller/meta';

// silence console logs
console.log = () => {};

const testDeviceConfig: XRDeviceConfig = {
  name: 'Test Device',
  controllerConfig: metaQuestTouchPlus,
  supportedSessionModes: ['inline', 'immersive-vr', 'immersive-ar'],
  supportedFeatures: ['viewer', 'local'],
  supportedFrameRates: [72, 90],
  isSystemKeyboardSupported: true,
  internalNominalFrameRate: 90,
  environmentBlendModes: {
    'immersive-vr': XREnvironmentBlendMode.Opaque,
    'immersive-ar': XREnvironmentBlendMode.AlphaBlend,
  },
  interactionMode: XRInteractionMode.WorldSpace,
  userAgent: 'Test user agent',
};

const RENDER_ATTACHMENT = 0x10;
const TEXTURE_BINDING = 0x04;
const STORAGE_BINDING = 0x08;

/** A GPUDevice double that records what IWER asks of it. */
function createMockGPUDevice() {
  const textures: any[] = [];
  const passes: any[] = [];
  const device = {
    textures,
    passes,
    createTexture: jest.fn((descriptor: any) => {
      const [width, height, depthOrArrayLayers] = descriptor.size;
      const texture: any = {
        width,
        height,
        depthOrArrayLayers,
        format: descriptor.format,
        usage: descriptor.usage,
        createView: jest.fn((view?: object) => ({ texture, view })),
        destroy: jest.fn(),
      };
      textures.push(texture);
      return texture;
    }),
    createShaderModule: jest.fn(() => ({})),
    createRenderPipeline: jest.fn(() => ({
      getBindGroupLayout: jest.fn(() => ({})),
    })),
    createBindGroup: jest.fn((descriptor: any) => ({ descriptor })),
    createCommandEncoder: jest.fn((descriptor?: any) => ({
      label: descriptor?.label,
      beginRenderPass: jest.fn((pass: any) => {
        const record = {
          label: descriptor?.label,
          // the presenter reuses its descriptor, so snapshot the view
          views: pass.colorAttachments.map((a: any) => a.view),
          depth: pass.depthStencilAttachment,
          setPipeline: jest.fn(),
          setBindGroup: jest.fn(),
          setViewport: jest.fn(),
          draw: jest.fn(),
          end: jest.fn(),
        };
        passes.push(record);
        return record;
      }),
      finish: jest.fn(() => ({})),
    })),
    queue: { submit: jest.fn() },
  };
  return device;
}

type MockGPUDevice = ReturnType<typeof createMockGPUDevice>;

function createMockCanvasContext() {
  const createView = jest.fn(() => ({ canvasView: true }));
  return {
    createView,
    configure: jest.fn(),
    unconfigure: jest.fn(),
    getCurrentTexture: jest.fn(() => ({ createView })),
  };
}

let canvasContext: ReturnType<typeof createMockCanvasContext>;
let gpuDescriptor: PropertyDescriptor | undefined;
let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

function installNavigatorGPU(preferredFormat = 'bgra8unorm') {
  Object.defineProperty(navigator, 'gpu', {
    value: { getPreferredCanvasFormat: () => preferredFormat },
    configurable: true,
  });
}

function removeNavigatorGPU() {
  if (Object.getOwnPropertyDescriptor(navigator, 'gpu')?.configurable) {
    delete (navigator as { gpu?: unknown }).gpu;
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  gpuDescriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  installNavigatorGPU();
  canvasContext = createMockCanvasContext();
  originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type: string) {
    return type === 'webgpu' ? canvasContext : null;
  } as any;
  Object.defineProperty(window, 'innerWidth', {
    value: 1000,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: 500,
    configurable: true,
  });
});

afterEach(() => {
  jest.useRealTimers();
  removeNavigatorGPU();
  if (gpuDescriptor) {
    Object.defineProperty(navigator, 'gpu', gpuDescriptor);
  }
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

async function startWebGPUSession(
  options: Partial<XRDeviceOptions> = {},
  mode: XRSessionMode = 'immersive-vr',
): Promise<{ device: XRDevice; session: XRSession; gpu: MockGPUDevice }> {
  const device = new XRDevice(testDeviceConfig, options);
  const system = new XRSystem(device);
  const session = await system.requestSession(mode, {
    requiredFeatures: ['webgpu'],
  });
  return { device, session, gpu: createMockGPUDevice() };
}

/** Run `count` device frames, keeping an app frame callback registered. */
function runFrames(
  session: XRSession,
  count: number,
  onFrame: (time: number, frame: XRFrame) => void = () => {},
) {
  const callback = (time: number, frame: XRFrame) => {
    onFrame(time, frame);
    session.requestAnimationFrame(callback);
  };
  session.requestAnimationFrame(callback as any);
  for (let i = 0; i < count; i++) {
    jest.advanceTimersToNextTimer();
  }
}

describe("the 'webgpu' session feature", () => {
  test('is granted when the page has WebGPU, whatever the device lists', async () => {
    const { session } = await startWebGPUSession();
    expect(session.enabledFeatures).toContain('webgpu');
    session.end();
  });

  test('a required webgpu feature is rejected without navigator.gpu', async () => {
    removeNavigatorGPU();
    const system = new XRSystem(new XRDevice(testDeviceConfig));
    await expect(
      system.requestSession('immersive-vr', { requiredFeatures: ['webgpu'] }),
    ).rejects.toThrow('One or more required features are not supported');
  });

  test('an optional webgpu feature is dropped without navigator.gpu', async () => {
    removeNavigatorGPU();
    const system = new XRSystem(new XRDevice(testDeviceConfig));
    const session = await system.requestSession('immersive-vr', {
      optionalFeatures: ['webgpu'],
    });
    expect(session.enabledFeatures).not.toContain('webgpu');
    session.end();
  });

  test('is not offered for inline sessions', async () => {
    const system = new XRSystem(new XRDevice(testDeviceConfig));
    await expect(
      system.requestSession('inline', { requiredFeatures: ['webgpu'] }),
    ).rejects.toThrow('One or more required features are not supported');
  });

  test('a webgpu session cannot create an XRWebGLLayer', async () => {
    const { session } = await startWebGPUSession();
    expect(() => new XRWebGLLayer(session, {} as any)).toThrow(
      'Cannot create an XRWebGLLayer with a WebGPU-based XRSession.',
    );
    session.end();
  });

  test('a webgpu session cannot create an XRWebGLBinding', async () => {
    const { session } = await startWebGPUSession();
    expect(() => new XRWebGLBinding(session, {} as any)).toThrow(
      'Cannot create an XRWebGLBinding with a WebGPU-based XRSession.',
    );
    session.end();
  });

  describe("with 'layers' (device config lists it)", () => {
    const layersConfig: XRDeviceConfig = {
      ...testDeviceConfig,
      supportedFeatures: ['viewer', 'local', 'layers'],
    };

    test('an optional layers feature is dropped from a webgpu session', async () => {
      const system = new XRSystem(new XRDevice(layersConfig));
      const session = await system.requestSession('immersive-vr', {
        requiredFeatures: ['webgpu'],
        optionalFeatures: ['layers'],
      });
      expect(session.enabledFeatures).toContain('webgpu');
      expect(session.enabledFeatures).not.toContain('layers');
      session.end();
    });

    test('requiring both layers and webgpu is rejected', async () => {
      const system = new XRSystem(new XRDevice(layersConfig));
      await expect(
        system.requestSession('immersive-vr', {
          requiredFeatures: ['webgpu', 'layers'],
        }),
      ).rejects.toThrow('One or more required features are not supported');
    });

    test('required layers with optional webgpu gives a WebGL session with layers', async () => {
      const system = new XRSystem(new XRDevice(layersConfig));
      const session = await system.requestSession('immersive-vr', {
        requiredFeatures: ['layers'],
        optionalFeatures: ['webgpu'],
      });
      expect(session.enabledFeatures).toContain('layers');
      expect(session.enabledFeatures).not.toContain('webgpu');
      expect(() => new XRGPUBinding(session, createMockGPUDevice())).toThrow(
        'Cannot create an XRGPUBinding with a WebGL-based XRSession.',
      );
      session.end();
    });

    test('optional layers and optional webgpu grant webgpu and drop layers', async () => {
      const system = new XRSystem(new XRDevice(layersConfig));
      const session = await system.requestSession('immersive-vr', {
        optionalFeatures: ['layers', 'webgpu'],
      });
      expect(session.enabledFeatures).toContain('webgpu');
      expect(session.enabledFeatures).not.toContain('layers');
      session.end();
    });

    test('a WebGL session still gets layers', async () => {
      const system = new XRSystem(new XRDevice(layersConfig));
      const session = await system.requestSession('immersive-vr', {
        requiredFeatures: ['layers'],
      });
      expect(session.enabledFeatures).toContain('layers');
      expect(session.enabledFeatures).not.toContain('webgpu');
      session.end();
    });
  });
});

describe('XRGPUBinding', () => {
  test('rejects sessions without the webgpu feature', async () => {
    const system = new XRSystem(new XRDevice(testDeviceConfig));
    const session = await system.requestSession('immersive-vr');
    expect(() => new XRGPUBinding(session, createMockGPUDevice())).toThrow(
      'Cannot create an XRGPUBinding with a WebGL-based XRSession.',
    );
    session.end();
  });

  test('rejects ended sessions, non-sessions and non-devices', async () => {
    const { session, gpu } = await startWebGPUSession();
    expect(() => new XRGPUBinding({} as any, gpu)).toThrow(TypeError);
    expect(() => new XRGPUBinding(session, {} as any)).toThrow(TypeError);
    session.end();
    expect(() => new XRGPUBinding(session, gpu)).toThrow(
      'Cannot create an XRGPUBinding for an XRSession which has already ended.',
    );
  });

  test('prefers the canvas format', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    expect(binding.getPreferredColorFormat()).toBe('bgra8unorm');
    expect(binding.nativeProjectionScaleFactor).toBe(1);
    session.end();
  });

  test('createProjectionLayer makes a two-layer texture array, one eye per layer', async () => {
    const { session, gpu } = await startWebGPUSession({ stereoEnabled: true });
    const binding = new XRGPUBinding(session, gpu);
    const layer = binding.createProjectionLayer({
      colorFormat: 'bgra8unorm',
    }) as XRGPUProjectionLayer;

    expect(layer).toBeInstanceOf(XRGPUProjectionLayer);
    expect(layer.textureType).toBe('texture-array');
    // stereo: each eye gets half the window
    expect(layer.textureWidth).toBe(500);
    expect(layer.textureHeight).toBe(500);
    expect(layer.textureArrayLength).toBe(2);
    expect(layer.ignoreDepthValues).toBe(true);
    expect(gpu.createTexture).toHaveBeenCalledTimes(1);
    const descriptor = gpu.createTexture.mock.calls[0][0] as any;
    expect(descriptor.size).toEqual([500, 500, 2]);
    expect(descriptor.format).toBe('bgra8unorm');
    expect(descriptor.usage & RENDER_ATTACHMENT).toBeTruthy();
    // IWER samples the layer to present it
    expect(descriptor.usage & TEXTURE_BINDING).toBeTruthy();
    session.end();
  });

  test('mono layers take the whole window width', async () => {
    const { session, gpu } = await startWebGPUSession({ stereoEnabled: false });
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
      scaleFactor: 0.5,
    });
    expect(layer.textureWidth).toBe(500);
    expect(layer.textureHeight).toBe(250);
    session.end();
  });

  test('a depthStencilFormat adds a depth texture array', async () => {
    const { session, gpu } = await startWebGPUSession();
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
      depthStencilFormat: 'depth24plus-stencil8',
    });
    expect(layer.ignoreDepthValues).toBe(false);
    expect(gpu.textures).toHaveLength(2);
    expect(gpu.textures[1].format).toBe('depth24plus-stencil8');
    expect(gpu.textures[1].depthOrArrayLayers).toBe(2);
    session.end();
  });

  test('rejects missing and unsupported colour formats synchronously', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    expect(() => binding.createProjectionLayer({} as any)).toThrow(TypeError);
    for (const colorFormat of ['rgba8unorm', 'rgba8uint', 'r8unorm', 'foo']) {
      expect(() => binding.createProjectionLayer({ colorFormat })).toThrow(
        TypeError,
      );
    }
    expect(gpu.createTexture).not.toHaveBeenCalled();
    expect(() => binding.createQuadLayer()).toThrow('only projection layers');
    session.end();
  });

  test('follows an rgba8unorm preferred canvas format', async () => {
    installNavigatorGPU('rgba8unorm');
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    expect(binding.getPreferredColorFormat()).toBe('rgba8unorm');
    expect(() =>
      binding.createProjectionLayer({ colorFormat: 'rgba8unorm-srgb' }),
    ).not.toThrow();
    expect(() =>
      binding.createProjectionLayer({ colorFormat: 'bgra8unorm' }),
    ).toThrow(TypeError);
    session.end();
  });

  test('rejects a non-finite scaleFactor', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    for (const scaleFactor of [NaN, Infinity]) {
      expect(() =>
        binding.createProjectionLayer({
          colorFormat: 'bgra8unorm',
          scaleFactor,
        }),
      ).toThrow(TypeError);
    }
    session.end();
  });

  test('ignores a textureType member, as a UA ignores unknown members', async () => {
    const { session, gpu } = await startWebGPUSession();
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
      textureType: 'texture',
    } as any);
    expect(layer.textureType).toBe('texture-array');
    session.end();
  });

  test('textureUsage applies to the colour texture only', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    binding.createProjectionLayer({
      colorFormat: 'bgra8unorm',
      depthStencilFormat: 'depth24plus',
      textureUsage: RENDER_ATTACHMENT | STORAGE_BINDING,
    });
    expect(gpu.textures[0].usage & STORAGE_BINDING).toBeTruthy();
    expect(gpu.textures[1].usage).toBe(RENDER_ATTACHMENT);
    binding.createProjectionLayer({
      colorFormat: 'bgra8unorm',
      depthStencilFormat: 'depth24plus',
      textureUsage: RENDER_ATTACHMENT | TEXTURE_BINDING,
    });
    expect(gpu.textures[3].usage).toBe(RENDER_ATTACHMENT | TEXTURE_BINDING);
    session.end();
  });

  test('XRGPUSubImage cannot be constructed by pages', () => {
    expect(() => new (XRGPUSubImage as any)({}, null, 0, 1, 1)).toThrow(
      'Illegal constructor',
    );
  });

  test('getViewSubImage maps each eye to its array layer', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    const layer = binding.createProjectionLayer({ colorFormat: 'bgra8unorm' });
    session.updateRenderState({ layers: [layer] });
    const refSpace: XRReferenceSpace = await session.requestReferenceSpace(
      XRReferenceSpaceType.Local,
    );

    const seen: XRGPUSubImage[][] = [];
    runFrames(session, 2, (_time, frame) => {
      const pose = frame.getViewerPose(refSpace)!;
      seen.push(pose.views.map((view) => binding.getViewSubImage(layer, view)));
    });

    expect(seen).toHaveLength(2);
    const [left, right] = seen[0];
    expect(left).toBeInstanceOf(XRGPUSubImage);
    expect(left.imageIndex).toBe(0);
    expect(right.imageIndex).toBe(1);
    expect(left.colorTexture).toBe(gpu.textures[0]);
    expect(right.colorTexture).toBe(gpu.textures[0]);
    expect(left.depthStencilTexture).toBeNull();
    expect(left.colorTextureWidth).toBe(layer.textureWidth);
    // every eye covers a whole layer
    expect([
      right.viewport.x,
      right.viewport.y,
      right.viewport.width,
      right.viewport.height,
    ]).toEqual([0, 0, layer.textureWidth, layer.textureHeight]);
    expect(right.getViewDescriptor()).toEqual({
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: 1,
      arrayLayerCount: 1,
    });
    // the same sub images every frame (no per-frame allocation)
    expect(seen[1][0]).toBe(left);
    expect(seen[1][1]).toBe(right);
    session.end();
  });

  test('getViewSubImage throws outside the frame of its view', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    const layer = binding.createProjectionLayer({ colorFormat: 'bgra8unorm' });
    session.updateRenderState({ layers: [layer] });
    const refSpace = await session.requestReferenceSpace(
      XRReferenceSpaceType.Local,
    );
    const views: XRView[] = [];
    const errors: unknown[] = [];
    runFrames(session, 2, (_time, frame) => {
      const view = frame.getViewerPose(refSpace)!.views[0];
      if (views.length > 0) {
        // a view kept from the previous frame
        try {
          binding.getViewSubImage(layer, views[0]);
        } catch (err) {
          errors.push(err);
        }
      }
      // the frame's own view works
      expect(binding.getViewSubImage(layer, view).imageIndex).toBe(0);
      views.push(view);
    });
    expect(views).toHaveLength(2);
    expect(errors).toHaveLength(1);
    // outside any frame (a setTimeout, say)
    try {
      binding.getViewSubImage(layer, views[1]);
    } catch (err) {
      errors.push(err);
    }
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect((error as DOMException).name).toBe('InvalidStateError');
      expect(String(error)).toContain('view of the active animation frame');
    }
    session.end();
  });

  test('getViewSubImage rejects layers from another binding', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    const other = new XRGPUBinding(session, gpu);
    const layer = other.createProjectionLayer({ colorFormat: 'bgra8unorm' });
    session.updateRenderState({ layers: [layer] });
    const refSpace = await session.requestReferenceSpace(
      XRReferenceSpaceType.Local,
    );
    let error: unknown;
    runFrames(session, 1, (_time, frame) => {
      try {
        binding.getViewSubImage(layer, frame.getViewerPose(refSpace)!.views[0]);
      } catch (err) {
        error = err;
      }
    });
    expect(String(error)).toContain('not created by this XRGPUBinding');
    session.end();
  });
});

describe('XRGPUBinding layers in the emulated frame loop', () => {
  test('frames wait for a layer, then clear, run callbacks and present', async () => {
    const { session, gpu } = await startWebGPUSession({ stereoEnabled: true });
    let frames = 0;
    runFrames(session, 2, () => frames++);
    // no layer yet: like a session without a base layer, no frames run
    expect(frames).toBe(0);

    const binding = new XRGPUBinding(session, gpu);
    const layer = binding.createProjectionLayer({
      colorFormat: 'bgra8unorm',
    }) as XRGPUProjectionLayer;
    session.updateRenderState({ layers: [layer] });
    expect(session.renderState.layers).toBeUndefined(); // pending until the next frame
    jest.advanceTimersToNextTimer();
    expect(frames).toBe(1);
    expect(session.renderState.layers).toEqual([layer]);

    // the presentation canvas is on the page, sized to both eyes
    const canvas = layer.presentationCanvas;
    expect(document.body.contains(canvas)).toBe(true);
    expect(canvas.width).toBe(1000);
    expect(canvas.height).toBe(500);
    expect(canvasContext.configure).toHaveBeenCalledWith(
      expect.objectContaining({ device: gpu, format: 'bgra8unorm' }),
    );

    // one frame: clear both eyes, then present both eyes side by side
    const clears = gpu.passes.filter(
      (p) => p.label === 'IWER XRGPUBinding frame clear',
    );
    expect(clears).toHaveLength(2);
    expect(clears[1].views[0].view.baseArrayLayer).toBe(1);
    const presents = gpu.passes.filter(
      (p) => p.label === 'IWER XRGPUBinding present',
    );
    expect(presents).toHaveLength(1);
    expect(presents[0].draw).toHaveBeenCalledTimes(2);
    expect(presents[0].setViewport).toHaveBeenNthCalledWith(
      2,
      500,
      0,
      500,
      500,
      0,
      1,
    );
    // the clear goes in before the frame callbacks, the present after
    expect(gpu.queue.submit).toHaveBeenCalledTimes(2);

    // projection matrices use the per-eye texture aspect (1:1 here)
    const refSpace = await session.requestReferenceSpace(
      XRReferenceSpaceType.Local,
    );
    let projection: Float32Array | undefined;
    runFrames(session, 1, (_time, frame) => {
      projection = frame.getViewerPose(refSpace)!.views[0].projectionMatrix;
    });
    expect(projection![0]).toBeCloseTo(projection![5]);

    session.end();
    expect(canvasContext.unconfigure).toHaveBeenCalled();
    expect(document.body.contains(canvas)).toBe(false);
  });

  test('mono presents only the left eye', async () => {
    const { session, gpu } = await startWebGPUSession({ stereoEnabled: false });
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
    }) as XRGPUProjectionLayer;
    session.updateRenderState({ layers: [layer] });
    runFrames(session, 1);
    const present = gpu.passes.find(
      (p) => p.label === 'IWER XRGPUBinding present',
    );
    expect(present.draw).toHaveBeenCalledTimes(1);
    expect(layer.presentationCanvas.width).toBe(1000);
    session.end();
  });

  test('toggling stereo after creation keeps the layer size and hints once', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    const { device, session, gpu } = await startWebGPUSession({
      stereoEnabled: false,
    });
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
    }) as XRGPUProjectionLayer;
    session.updateRenderState({ layers: [layer] });
    runFrames(session, 1);
    expect(info).not.toHaveBeenCalled();
    device.stereoEnabled = true;
    runFrames(session, 2);
    // two full-width eyes side by side; CSS letterboxes the canvas
    expect(layer.textureWidth).toBe(1000);
    expect(layer.presentationCanvas.width).toBe(2000);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toContain('letterboxed');
    session.end();
    info.mockRestore();
  });

  test('frameClearEnabled = false skips the layer clear', async () => {
    const { session, gpu } = await startWebGPUSession({
      frameClearEnabled: false,
    });
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
      depthStencilFormat: 'depth32float',
    });
    session.updateRenderState({ layers: [layer] });
    runFrames(session, 2);
    expect(
      gpu.passes.some((p) => p.label === 'IWER XRGPUBinding frame clear'),
    ).toBe(false);
    session.end();
  });

  test('layers must be XRGPUBinding layers of this session', async () => {
    const { session, gpu } = await startWebGPUSession();
    const { session: otherSession } = await startWebGPUSession();
    const foreign = new XRGPUBinding(otherSession, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
    });
    expect(() => session.updateRenderState({ layers: [{} as any] })).toThrow(
      TypeError,
    );
    expect(() => session.updateRenderState({ layers: [foreign] })).toThrow(
      'belongs to another XRSession',
    );
    session.end();
    otherSession.end();
  });

  test('destroy releases the GPU textures', async () => {
    const { session, gpu } = await startWebGPUSession();
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
      depthStencilFormat: 'depth24plus',
    });
    layer.destroy();
    expect(gpu.textures[0].destroy).toHaveBeenCalled();
    expect(gpu.textures[1].destroy).toHaveBeenCalled();
    session.end();
  });

  test.each([
    ['bgra8unorm', 'bgra8unorm'],
    ['bgra8unorm-srgb', 'bgra8unorm-srgb'],
    ['rgba16float', 'bgra8unorm-srgb'],
  ])(
    'a %s layer is drawn through a %s view of the canvas',
    async (colorFormat, viewFormat) => {
      const { session, gpu } = await startWebGPUSession();
      const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
        colorFormat,
      });
      expect(gpu.textures[0].format).toBe(colorFormat);
      session.updateRenderState({ layers: [layer] });
      runFrames(session, 1);
      // the canvas keeps the preferred format; sRGB views encode linear values
      expect(canvasContext.configure).toHaveBeenCalledWith(
        expect.objectContaining({
          format: 'bgra8unorm',
          viewFormats: viewFormat === 'bgra8unorm' ? [] : [viewFormat],
        }),
      );
      const pipeline = gpu.createRenderPipeline.mock.calls[0] as any[];
      expect(pipeline[0].fragment.targets[0].format).toBe(viewFormat);
      expect(canvasContext.createView).toHaveBeenCalledWith({
        format: viewFormat,
      });
      session.end();
    },
  );

  test('the session destroys every layer it created when it ends', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    const shown = binding.createProjectionLayer({
      colorFormat: 'bgra8unorm',
      depthStencilFormat: 'depth24plus',
    });
    // never presented
    binding.createProjectionLayer({ colorFormat: 'bgra8unorm' });
    session.updateRenderState({ layers: [shown] });
    runFrames(session, 1);
    expect(gpu.textures).toHaveLength(3);
    session.end();
    for (const texture of gpu.textures) {
      expect(texture.destroy).toHaveBeenCalledTimes(1);
    }
    expect(() => binding.getViewSubImage(shown, {} as any)).toThrow(
      DOMException,
    );
  });

  test('switching to another layer swaps the presentation canvas', async () => {
    const { session, gpu } = await startWebGPUSession();
    const binding = new XRGPUBinding(session, gpu);
    const first = binding.createProjectionLayer({
      colorFormat: 'bgra8unorm',
    }) as XRGPUProjectionLayer;
    const second = binding.createProjectionLayer({
      colorFormat: 'bgra8unorm-srgb',
    }) as XRGPUProjectionLayer;
    session.updateRenderState({ layers: [first] });
    runFrames(session, 1);
    const container = first.presentationCanvas.parentElement!;
    expect(document.body.contains(container)).toBe(true);

    session.updateRenderState({ layers: [second] });
    jest.advanceTimersToNextTimer();
    expect(session.renderState.layers).toEqual([second]);
    expect(first.presentationCanvas.isConnected).toBe(false);
    expect(second.presentationCanvas.parentElement).toBe(container);
    // the old layer's canvas was unconfigured, the new one presents
    expect(canvasContext.unconfigure).toHaveBeenCalledTimes(1);
    const presents = gpu.passes.filter(
      (p) => p.label === 'IWER XRGPUBinding present',
    );
    expect(presents.length).toBeGreaterThanOrEqual(2);

    session.end();
    expect(second.presentationCanvas.isConnected).toBe(false);
    expect(container.isConnected).toBe(false);
  });

  test('session end removes the presentation canvas and leaves the page canvas alone', async () => {
    const pageCanvas = document.createElement('canvas');
    pageCanvas.width = 320;
    pageCanvas.height = 240;
    const parent = document.createElement('div');
    parent.appendChild(pageCanvas);
    document.body.appendChild(parent);
    const bodyChildren = document.body.children.length;

    const { session, gpu } = await startWebGPUSession();
    const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
      colorFormat: 'bgra8unorm',
    }) as XRGPUProjectionLayer;
    session.updateRenderState({ layers: [layer] });
    runFrames(session, 1);
    expect(layer.presentationCanvas.isConnected).toBe(true);
    expect(pageCanvas.parentElement).toBe(parent);

    session.end();
    expect(layer.presentationCanvas.isConnected).toBe(false);
    expect(pageCanvas.parentElement).toBe(parent);
    expect([pageCanvas.width, pageCanvas.height]).toEqual([320, 240]);
    expect(document.body.children.length).toBe(bodyChildren);
    parent.remove();
  });

  test('a second session after the first ends presents again', async () => {
    const device = new XRDevice(testDeviceConfig);
    const system = new XRSystem(device);
    const gpu = createMockGPUDevice();
    const canvases: HTMLCanvasElement[] = [];
    for (let i = 0; i < 2; i++) {
      const session = await system.requestSession('immersive-vr', {
        requiredFeatures: ['webgpu'],
      });
      const layer = new XRGPUBinding(session, gpu).createProjectionLayer({
        colorFormat: 'bgra8unorm',
      }) as XRGPUProjectionLayer;
      session.updateRenderState({ layers: [layer] });
      let frames = 0;
      runFrames(session, 2, () => frames++);
      expect(frames).toBeGreaterThan(0);
      expect(layer.presentationCanvas.isConnected).toBe(true);
      canvases.push(layer.presentationCanvas);
      await session.end();
      expect(layer.presentationCanvas.isConnected).toBe(false);
    }
    expect(canvases[0]).not.toBe(canvases[1]);
    expect(canvasContext.configure).toHaveBeenCalledTimes(2);
  });

  test('WebGL sessions still ignore layers and keep renderState.layers undefined', async () => {
    const system = new XRSystem(new XRDevice(testDeviceConfig));
    const session = await system.requestSession('immersive-vr');
    session.updateRenderState({ layers: [] });
    jest.advanceTimersToNextTimer();
    expect(session.renderState.layers).toBeUndefined();
    session.end();
  });
});

describe('installRuntime and XRGPUBinding', () => {
  let navXrDescriptor: PropertyDescriptor | undefined;
  let userAgentDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    navXrDescriptor = Object.getOwnPropertyDescriptor(navigator, 'xr');
    userAgentDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'userAgent',
    );
  });

  afterEach(() => {
    if (Object.getOwnPropertyDescriptor(navigator, 'xr')?.configurable) {
      delete (navigator as { xr?: unknown }).xr;
    }
    if (navXrDescriptor) {
      Object.defineProperty(navigator, 'xr', navXrDescriptor);
    }
    if (userAgentDescriptor) {
      Object.defineProperty(navigator, 'userAgent', userAgentDescriptor);
    } else if (
      Object.getOwnPropertyDescriptor(navigator, 'userAgent')?.configurable
    ) {
      delete (navigator as { userAgent?: unknown }).userAgent;
    }
  });

  test("replaces a browser's own XRGPUBinding with IWER's", () => {
    class NativeXRGPUBinding {}
    const globalObject: Record<string, unknown> = {
      XRGPUBinding: NativeXRGPUBinding,
    };
    const device = new XRDevice(testDeviceConfig);
    device.installRuntime({ globalObject, forceInstall: true });
    expect(device.supportsWebGPUXR).toBe(true);
    expect(globalObject.XRGPUBinding).toBe(XRGPUBinding);
    expect(globalObject.XRGPUSubImage).toBe(XRGPUSubImage);
    device.uninstallRuntime();
    expect(device.supportsWebGPUXR).toBe(false);
    expect(globalObject.XRGPUBinding).toBe(NativeXRGPUBinding);
  });

  test('only reports support while its own binding and XR system are active', () => {
    const globalObject: Record<string, unknown> = { XRGPUBinding: class {} };
    const device = new XRDevice(testDeviceConfig);
    expect(device.supportsWebGPUXR).toBe(false);
    device.installRuntime({ globalObject, forceInstall: true });
    try {
      expect(device.supportsWebGPUXR).toBe(true);
      globalObject.XRGPUBinding = class {};
      expect(device.supportsWebGPUXR).toBe(false);
      globalObject.XRGPUBinding = XRGPUBinding;
      removeNavigatorGPU();
      expect(device.supportsWebGPUXR).toBe(false);
      installNavigatorGPU();
      expect(device.supportsWebGPUXR).toBe(true);
      Object.defineProperty(navigator, 'xr', { value: {}, configurable: true });
      expect(device.supportsWebGPUXR).toBe(false);
    } finally {
      device.uninstallRuntime();
    }
  });

  test('hides XRGPUBinding when the page has no WebGPU', () => {
    removeNavigatorGPU();
    const globalObject: Record<string, unknown> = {
      XRGPUBinding: class {},
    };
    const device = new XRDevice(testDeviceConfig);
    device.installRuntime({ globalObject, forceInstall: true });
    expect(globalObject.XRGPUBinding).toBeUndefined();
    expect(device.supportsWebGPUXR).toBe(false);
    device.uninstallRuntime();
  });
});
