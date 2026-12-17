/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {
  XRCompositionLayer,
  XRDevice,
  XRGPUBinding,
  XRGPUProjectionLayer,
  XRGPUSubImage,
  XRGPU_TEXTURE_USAGE,
  metaQuest2,
  metaQuest3,
  metaQuestPro,
  oculusQuest1,
  type XRGPUDeviceLike,
  type XRGPUTextureDescriptorLike,
  type XRGPUTextureLike,
} from '../../src/index.js';
import { XRReferenceSpaceType } from '../../src/spaces/XRReferenceSpace.js';
import { XREye } from '../../src/views/XRView.js';

interface MockTexture extends XRGPUTextureLike {
  readonly descriptor: XRGPUTextureDescriptorLike;
  destroyed: boolean;
}

function createMockGPUDevice(limits?: {
  readonly maxTextureDimension2D?: number;
}): {
  device: XRGPUDeviceLike;
  textures: MockTexture[];
} {
  const textures: MockTexture[] = [];
  const device: XRGPUDeviceLike = {
    limits,
    createTexture(descriptor: XRGPUTextureDescriptorLike): XRGPUTextureLike {
      const tex: MockTexture = {
        descriptor,
        width: descriptor.size.width,
        height: descriptor.size.height,
        depthOrArrayLayers: descriptor.size.depthOrArrayLayers ?? 1,
        format: descriptor.format,
        sampleCount: descriptor.sampleCount ?? 1,
        usage: descriptor.usage,
        destroyed: false,
        createView(viewDesc) {
          return { texture: tex, viewDesc };
        },
        destroy() {
          tex.destroyed = true;
        },
      };
      textures.push(tex);
      return tex;
    },
  };
  return { device, textures };
}

async function flushAnimationFrame(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe('XRGPUBinding and XRGPUProjectionLayer', () => {
  test('installRuntime exposes XRGPUBinding and XRGPUSubImage and uninstallRuntime restores them', () => {
    const globalObj: Record<string, unknown> = {};
    const device = new XRDevice(metaQuest3);
    device.installRuntime({ globalObject: globalObj, polyfillLayers: false });

    expect(globalObj.XRGPUBinding).toBe(XRGPUBinding);
    expect(globalObj.XRGPUSubImage).toBe(XRGPUSubImage);
    expect(globalObj.XRGPUProjectionLayer).toBe(XRGPUProjectionLayer);
    expect(globalObj.XRCompositionLayer).toBe(XRCompositionLayer);

    device.uninstallRuntime();
    expect('XRGPUBinding' in globalObj).toBe(false);
    expect('XRGPUSubImage' in globalObj).toBe(false);
    expect('XRGPUProjectionLayer' in globalObj).toBe(false);
  });

  test('grants webgpu feature for immersive sessions and rejects it for inline sessions', async () => {
    const device = new XRDevice(metaQuest3);
    device.installRuntime({ polyfillLayers: false });

    await expect(
      navigator.xr!.requestSession('inline', { requiredFeatures: ['webgpu'] }),
    ).rejects.toThrow();

    await expect(
      navigator.xr!.requestSession('inline', {
        requiredFeatures: ['webgpu', 'layers'],
      }),
    ).rejects.toThrow();

    // Non-host WebGL sessions must still reject 'layers' because XRWebGLBinding
    // does not expose createProjectionLayer outside host mode.
    await expect(
      navigator.xr!.requestSession('immersive-vr', {
        requiredFeatures: ['layers'],
      }),
    ).rejects.toThrow();

    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu', 'layers'],
    });
    expect(session.enabledFeatures).toContain('webgpu');
    expect(session.enabledFeatures).toContain('layers');
    await session.end();

    const optSession = await navigator.xr!.requestSession('immersive-vr', {
      optionalFeatures: ['webgpu', 'layers'],
    });
    expect(optSession.enabledFeatures).toContain('webgpu');
    expect(optSession.enabledFeatures).toContain('layers');
    await optSession.end();

    device.uninstallRuntime();
  });

  test('clamps projection layer dimensions to device.limits.maxTextureDimension2D', async () => {
    const device = new XRDevice(metaQuest3);
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice } = createMockGPUDevice({
      maxTextureDimension2D: 8192,
    });
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu', 'layers'],
    });
    const binding = new XRGPUBinding(session as any, gpuDevice);

    // metaQuest3 at scaleFactor 2.0 is 4128x4416 per eye -> 8256x4416 side-by-side,
    // which exceeds maxTextureDimension2D=8192 and must clamp proportionally to 8192x4381.
    const sideBySide = binding.createProjectionLayer({
      textureType: 'texture',
      scaleFactor: 2.0,
    });
    expect(sideBySide.textureWidth).toBeLessThanOrEqual(8192);
    expect(sideBySide.textureWidth).toBe(8192);
    expect(sideBySide.textureHeight).toBeLessThanOrEqual(8192);
    expect(sideBySide.textureHeight).toBe(Math.floor(4416 * (4096 / 4128)));
    sideBySide.destroy();

    // texture-array clamps per eye against maxTextureDimension2D directly.
    const { device: smallGpuDevice } = createMockGPUDevice({
      maxTextureDimension2D: 2048,
    });
    const smallBinding = new XRGPUBinding(session as any, smallGpuDevice);
    const arrayed = smallBinding.createProjectionLayer({
      textureType: 'texture-array',
      scaleFactor: 1.0,
    });
    expect(arrayed.textureWidth).toBeLessThanOrEqual(2048);
    expect(arrayed.textureHeight).toBe(2048);
    expect(arrayed.textureArrayLength).toBe(2);
    arrayed.destroy();

    await session.end();
    device.uninstallRuntime();
  });

  test('rejects inline sessions, ended sessions, and invalid GPUDevice', async () => {
    const device = new XRDevice(metaQuest3);
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice } = createMockGPUDevice();

    const inlineSession = await navigator.xr!.requestSession('inline');
    expect(() => new XRGPUBinding(inlineSession as any, gpuDevice)).toThrow(
      'immersive',
    );
    await inlineSession.end();

    const vrSession = await navigator.xr!.requestSession('immersive-vr');
    expect(() => new XRGPUBinding(vrSession as any, {} as any)).toThrow(
      TypeError,
    );
    await vrSession.end();
    expect(() => new XRGPUBinding(vrSession as any, gpuDevice)).toThrow(
      'ended',
    );

    device.uninstallRuntime();
  });

  test.each([
    { config: oculusQuest1, width: 1216, height: 1344 },
    { config: metaQuest2, width: 1440, height: 1584 },
    { config: metaQuestPro, width: 1536, height: 1584 },
    { config: metaQuest3, width: 2064, height: 2208 },
  ])(
    'creates 2-layer texture-array projection layer sized from $config.name recommended eye resolution',
    async ({ config, width, height }) => {
      const device = new XRDevice(config);
      device.installRuntime({ polyfillLayers: false });
      const { device: gpuDevice, textures } = createMockGPUDevice();
      const session = await navigator.xr!.requestSession('immersive-vr', {
        requiredFeatures: ['webgpu'],
      });

      const binding = new XRGPUBinding(session as any, gpuDevice);
      expect(binding.nativeProjectionScaleFactor).toBe(1.0);
      expect(binding.usesDepthValues).toBe(false);
      expect(typeof binding.getPreferredColorFormat()).toBe('string');

      const layer = binding.createProjectionLayer({
        textureType: 'texture-array',
        colorFormat: 'bgra8unorm',
        depthStencilFormat: 'depth24plus-stencil8',
        scaleFactor: 0.5,
      });

      expect(layer).toBeInstanceOf(XRCompositionLayer);
      expect(layer.textureType).toBe('texture-array');
      expect(layer.textureWidth).toBe(Math.round(width * 0.5));
      expect(layer.textureHeight).toBe(Math.round(height * 0.5));
      expect(layer.textureArrayLength).toBe(2);
      expect(layer.colorFormat).toBe('bgra8unorm');
      expect(layer.depthStencilFormat).toBe('depth24plus-stencil8');
      expect(layer.ignoreDepthValues).toBe(false);
      expect(textures).toHaveLength(2);
      expect(
        textures[0].usage! & XRGPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
      ).toBeTruthy();
      expect(textures[0].usage! & XRGPU_TEXTURE_USAGE.COPY_SRC).toBeTruthy();

      layer.destroy();
      expect(textures[0].destroyed).toBe(true);
      expect(textures[1].destroyed).toBe(true);

      await session.end();
      device.uninstallRuntime();
    },
  );

  test('falls back to 1280x1280 when device config omits recommendedEyeWidth/Height', async () => {
    const device = new XRDevice({
      ...metaQuest3,
      recommendedEyeWidth: undefined,
      recommendedEyeHeight: undefined,
    });
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice } = createMockGPUDevice();
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });
    const binding = new XRGPUBinding(session as any, gpuDevice);
    const layer = binding.createProjectionLayer();

    expect(layer.textureWidth).toBe(1280);
    expect(layer.textureHeight).toBe(1280);

    layer.destroy();
    await session.end();
    device.uninstallRuntime();
  });

  test('supports side-by-side texture layout, depthStencilFormat=null, and fixedFoveation clamping', async () => {
    const device = new XRDevice(oculusQuest1);
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice, textures } = createMockGPUDevice();
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });

    const binding = new XRGPUBinding(session as any, gpuDevice);
    const layer = binding.createProjectionLayer({
      textureType: 'texture',
      colorFormat: 'rgba8unorm',
      depthStencilFormat: null,
      scaleFactor: 0.5,
    });

    expect(layer.textureType).toBe('texture');
    expect(layer.textureArrayLength).toBe(1);
    expect(layer.textureWidth).toBe(608 * 2);
    expect(layer.textureHeight).toBe(672);
    expect(layer.depthStencilFormat).toBeNull();
    expect(layer.ignoreDepthValues).toBe(true);
    expect(textures).toHaveLength(1);

    layer.fixedFoveation = 1.5;
    expect(layer.fixedFoveation).toBe(1);
    layer.fixedFoveation = -0.5;
    expect(layer.fixedFoveation).toBe(0);
    layer.fixedFoveation = null;
    expect(layer.fixedFoveation).toBeNull();

    layer.destroy();
    await session.end();
    device.uninstallRuntime();
  });

  test('drives XRFrame callbacks with WebGPU [0, 1] clip-depth projection matrices and per-eye XRGPUSubImage', async () => {
    const device = new XRDevice(oculusQuest1);
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice } = createMockGPUDevice();
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });

    const binding = new XRGPUBinding(session as any, gpuDevice);
    const layer = binding.createProjectionLayer({
      textureType: 'texture-array',
      colorFormat: 'bgra8unorm',
      scaleFactor: 0.5,
    });

    expect(() =>
      session.updateRenderState({
        layers: [layer as any],
        baseLayer: {} as any,
      }),
    ).toThrow(TypeError);

    session.updateRenderState({
      layers: [layer as any],
      depthNear: 0.1,
      depthFar: 100.0,
    });
    const refSpace = await session.requestReferenceSpace(
      XRReferenceSpaceType.Local,
    );

    const frameResult = await new Promise<{
      leftLayer: number;
      rightLayer: number;
      leftViewportWidth: number;
      rightViewportWidth: number;
      sameColorTexture: boolean;
      nearClipDepth: number;
      farClipDepth: number;
      outsideFrameThrew: boolean;
    }>((resolve, reject) => {
      let capturedView: any = null;
      session.requestAnimationFrame((_time, frame) => {
        try {
          const pose = frame.getViewerPose(refSpace);
          expect(pose).not.toBeNull();
          expect(pose!.views).toHaveLength(2);
          const leftView = pose!.views.find((v) => v.eye === XREye.Left)!;
          const rightView = pose!.views.find((v) => v.eye === XREye.Right)!;
          capturedView = leftView;

          const leftSub = binding.getViewSubImage(layer, leftView as any);
          const rightSub = binding.getViewSubImage(layer, rightView as any);

          const p = leftView.projectionMatrix;
          const clipDepth = (z: number) =>
            (p[10] * z + p[14]) / (p[11] * z + p[15]);
          const nearClipDepth = clipDepth(-0.1);
          const farClipDepth = clipDepth(-100.0);

          setTimeout(() => {
            let outsideFrameThrew = false;
            try {
              binding.getViewSubImage(layer, capturedView);
            } catch {
              outsideFrameThrew = true;
            }
            resolve({
              leftLayer: leftSub.getViewDescriptor().baseArrayLayer ?? -1,
              rightLayer: rightSub.getViewDescriptor().baseArrayLayer ?? -1,
              leftViewportWidth: leftSub.viewport.width,
              rightViewportWidth: rightSub.viewport.width,
              sameColorTexture: leftSub.colorTexture === rightSub.colorTexture,
              nearClipDepth,
              farClipDepth,
              outsideFrameThrew,
            });
          }, 0);
        } catch (err) {
          reject(err);
        }
      });
    });

    await flushAnimationFrame();
    expect(frameResult.leftLayer).toBe(0);
    expect(frameResult.rightLayer).toBe(1);
    expect(frameResult.leftViewportWidth).toBe(608);
    expect(frameResult.rightViewportWidth).toBe(608);
    expect(frameResult.sameColorTexture).toBe(true);
    // WebGPU clip-space Z maps -depthNear -> 0 and -depthFar -> 1
    expect(frameResult.nearClipDepth).toBeCloseTo(0, 4);
    expect(frameResult.farClipDepth).toBeCloseTo(1, 4);
    expect(frameResult.outsideFrameThrew).toBe(true);

    layer.destroy();
    await session.end();
    device.uninstallRuntime();
  });
});
