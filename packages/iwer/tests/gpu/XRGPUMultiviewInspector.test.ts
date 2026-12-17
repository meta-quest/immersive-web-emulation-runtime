/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { mat4 } from 'gl-matrix';
import {
  STEREO_2D_BLIT_WGSL,
  STEREO_ARRAY_BLIT_WGSL,
  XRDevice,
  XRGPUBinding,
  XRGPUFrameInspector,
  alignBytesPerRow,
  computeAsymmetricProjectionMatrix,
  metaQuest3,
  metaVRGlasses,
  oculusQuest1,
  type XRDeviceConfig,
  type XRGPUCanvasContextLike,
  type XRGPUDeviceLike,
  type XRGPUTextureDescriptorLike,
  type XRGPUTextureLike,
} from '../../src/index.js';
import { XRReferenceSpaceType } from '../../src/spaces/XRReferenceSpace.js';
import { XREye } from '../../src/views/XRView.js';

const degrees = (value: number): number => (value * Math.PI) / 180;

/** Representative asymmetric canted-optics profile (wider temporal than nasal FOV). */
const asymmetricStereoConfig: XRDeviceConfig = {
  ...oculusQuest1,
  name: 'Asymmetric Stereo Test Headset',
  visibilityMask: {
    left: {
      angleLeft: degrees(52),
      angleRight: degrees(42),
      angleUp: degrees(45),
      angleDown: degrees(48),
    },
    right: {
      angleLeft: degrees(42),
      angleRight: degrees(52),
      angleUp: degrees(45),
      angleDown: degrees(48),
    },
  },
};

interface SyntheticTexture extends XRGPUTextureLike {
  readonly descriptor: XRGPUTextureDescriptorLike;
  readonly layers: Uint8Array[];
  destroyed: boolean;
}

function createSyntheticGPUDevice(features: string[] = []): {
  device: XRGPUDeviceLike;
  textures: SyntheticTexture[];
  drawCalls: number[];
  shaderSources: string[];
} {
  const featureSet = new Set(features);
  const textures: SyntheticTexture[] = [];
  const drawCalls: number[] = [];
  const shaderSources: string[] = [];

  const device: XRGPUDeviceLike = {
    features: { has: (name: string) => featureSet.has(name) },
    createTexture(descriptor: XRGPUTextureDescriptorLike): XRGPUTextureLike {
      const layerCount = descriptor.size.depthOrArrayLayers ?? 1;
      const bytesPerLayer = descriptor.size.width * descriptor.size.height * 4;
      const layers = Array.from(
        { length: layerCount },
        () => new Uint8Array(bytesPerLayer),
      );
      const tex: SyntheticTexture = {
        descriptor,
        layers,
        width: descriptor.size.width,
        height: descriptor.size.height,
        depthOrArrayLayers: layerCount,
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
    createBuffer(desc) {
      const storage = new ArrayBuffer(desc.size);
      return {
        _storage: storage,
        async mapAsync() {},
        getMappedRange(offset = 0, size = desc.size) {
          return storage.slice(offset, offset + size);
        },
        unmap() {},
        destroy() {},
      };
    },
    createCommandEncoder() {
      const ops: Array<() => void> = [];
      return {
        copyTextureToBuffer(src: any, dst: any, copySize: any) {
          ops.push(() => {
            const tex = src.texture as SyntheticTexture;
            const z = src.origin?.z ?? 0;
            const originX = src.origin?.x ?? 0;
            const originY = src.origin?.y ?? 0;
            const srcBuf = tex.layers[z];
            const dstView = new Uint8Array(dst.buffer._storage);
            for (let row = 0; row < copySize.height; row++) {
              const srcStart = ((originY + row) * tex.width + originX) * 4;
              const dstStart = row * dst.bytesPerRow;
              dstView.set(
                srcBuf.subarray(srcStart, srcStart + copySize.width * 4),
                dstStart,
              );
            }
          });
        },
        beginRenderPass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            draw(vertexCount: number) {
              ops.push(() => drawCalls.push(vertexCount));
            },
            end() {},
          };
        },
        finish() {
          return ops;
        },
      };
    },
    createShaderModule(desc) {
      shaderSources.push(desc.code);
      return { code: desc.code };
    },
    createRenderPipeline() {
      return {
        getBindGroupLayout: () => ({}),
      };
    },
    createSampler() {
      return {};
    },
    createBindGroup() {
      return {};
    },
    queue: {
      submit(commandBuffers: unknown[]) {
        for (const ops of commandBuffers as Array<Array<() => void>>) {
          for (const op of ops) {
            op();
          }
        }
      },
    },
  };

  return { device, textures, drawCalls, shaderSources };
}

function fillLayerRGBA(
  tex: SyntheticTexture,
  layerIdx: number,
  rgba: [number, number, number, number],
): void {
  const buf = tex.layers[layerIdx];
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = rgba[0];
    buf[i + 1] = rgba[1];
    buf[i + 2] = rgba[2];
    buf[i + 3] = rgba[3];
  }
}

describe('Asymmetric per-eye frustums, WebGPU multiview, and XRGPUFrameInspector', () => {
  test('computeAsymmetricProjectionMatrix produces accurate off-axis matrices for both [-1, 1] and [0, 1] depth ranges', () => {
    const leftGl = mat4.create();
    const rightGl = mat4.create();
    computeAsymmetricProjectionMatrix(
      leftGl,
      asymmetricStereoConfig.visibilityMask!.left,
      0.1,
      100,
      'negative-one-to-one',
    );
    computeAsymmetricProjectionMatrix(
      rightGl,
      asymmetricStereoConfig.visibilityMask!.right,
      0.1,
      100,
      'negative-one-to-one',
    );
    // Horizontal off-axis shift m[8] is mirrored between left and right eyes
    expect(leftGl[8]).toBeCloseTo(-rightGl[8], 5);
    expect(Math.abs(leftGl[8])).toBeGreaterThan(0.05);

    const glClipDepth = (m: mat4, z: number) =>
      (m[10] * z + m[14]) / (m[11] * z + m[15]);
    expect(glClipDepth(leftGl, -0.1)).toBeCloseTo(-1, 4);
    expect(glClipDepth(leftGl, -100)).toBeCloseTo(1, 4);

    // WebGPU [0, 1] NDC depth matches OpenXR / WebXR-WebGPU spec
    const leftGpu = mat4.create();
    const rightGpu = mat4.create();
    computeAsymmetricProjectionMatrix(
      leftGpu,
      asymmetricStereoConfig.visibilityMask!.left,
      0.1,
      100,
      'zero-to-one',
    );
    computeAsymmetricProjectionMatrix(
      rightGpu,
      asymmetricStereoConfig.visibilityMask!.right,
      0.1,
      100,
      'zero-to-one',
    );
    expect(leftGpu[0]).toBeCloseTo(leftGl[0], 5);
    expect(leftGpu[5]).toBeCloseTo(leftGl[5], 5);
    expect(leftGpu[8]).toBeCloseTo(-rightGpu[8], 5);
    expect(glClipDepth(leftGpu, -0.1)).toBeCloseTo(0, 4);
    expect(glClipDepth(leftGpu, -100)).toBeCloseTo(1, 4);

    // Meta VR Glasses has vertically asymmetric bounds (25 deg up vs 43 deg down)
    const glassesMat = mat4.create();
    computeAsymmetricProjectionMatrix(
      glassesMat,
      metaVRGlasses.visibilityMask!.left,
      0.1,
      100,
      'zero-to-one',
    );
    expect(glassesMat[9]).toBeLessThan(-0.1);
  });

  test('XRSession emits asymmetric [0, 1] per-eye projection matrices for WebGPU projection layers', async () => {
    const device = new XRDevice(asymmetricStereoConfig);
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice } = createSyntheticGPUDevice();
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });
    const binding = new XRGPUBinding(session as any, gpuDevice);
    const layer = binding.createProjectionLayer({ scaleFactor: 0.25 });
    session.updateRenderState({
      layers: [layer as any],
      depthNear: 0.1,
      depthFar: 50,
    });
    const refSpace = await session.requestReferenceSpace(
      XRReferenceSpaceType.Local,
    );

    const { leftProj, rightProj } = await new Promise<{
      leftProj: Float32Array;
      rightProj: Float32Array;
    }>((resolve, reject) => {
      session.requestAnimationFrame((_t, frame) => {
        try {
          const pose = frame.getViewerPose(refSpace)!;
          const left = pose.views.find((v) => v.eye === XREye.Left)!;
          const right = pose.views.find((v) => v.eye === XREye.Right)!;
          resolve({
            leftProj: new Float32Array(left.projectionMatrix),
            rightProj: new Float32Array(right.projectionMatrix),
          });
        } catch (err) {
          reject(err);
        }
      });
    });

    expect(leftProj[8]).toBeCloseTo(-rightProj[8], 5);
    expect(Math.abs(leftProj[8])).toBeGreaterThan(0.05);
    // Verify [0, 1] WebGPU depth range on both eyes
    const clipDepth = (p: Float32Array, z: number) =>
      (p[10] * z + p[14]) / (p[11] * z + p[15]);
    expect(clipDepth(leftProj, -0.1)).toBeCloseTo(0, 4);
    expect(clipDepth(leftProj, -50)).toBeCloseTo(1, 4);
    expect(clipDepth(rightProj, -0.1)).toBeCloseTo(0, 4);
    expect(clipDepth(rightProj, -50)).toBeCloseTo(1, 4);

    layer.destroy();
    await session.end();
    device.uninstallRuntime();
  });

  test('multiview and MSAA capability emulation, resolve-safe colorTexture, and getMultiviewSubImage', async () => {
    const device = new XRDevice(metaQuest3, {
      emulateMultiview: true,
      emulateMultiviewMSAA: true,
    });
    device.installRuntime({ polyfillLayers: false });
    const { device: gpuDevice, textures } = createSyntheticGPUDevice();
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });
    const binding = new XRGPUBinding(session as any, gpuDevice);

    expect(binding.supportsMultiview).toBe(true);
    expect(binding.supportsMultiviewMSAA).toBe(true);

    const layer = binding.createProjectionLayer({
      textureType: 'texture-array',
      multiview: true,
      sampleCount: 4,
      scaleFactor: 0.25,
    });
    expect(layer.multiview).toBe(true);
    expect(layer.sampleCount).toBe(4);
    // Resolve/readback colorTexture stays sampleCount=1 for WebGPU COPY_SRC + TEXTURE_BINDING validity
    expect(textures[0].sampleCount).toBe(1);
    expect(layer.msaaColorTexture?.sampleCount).toBe(4);
    expect(layer.msaaDepthStencilTexture?.sampleCount).toBe(4);

    session.updateRenderState({ layers: [layer as any] });
    const mvSubDesc = await new Promise<{
      dimension?: string;
      baseArrayLayer?: number;
      arrayLayerCount?: number;
    }>((resolve, reject) => {
      session.requestAnimationFrame(() => {
        try {
          const mv = binding.getMultiviewSubImage(layer);
          resolve(mv.getViewDescriptor());
        } catch (err) {
          reject(err);
        }
      });
    });

    expect(mvSubDesc.dimension).toBe('2d-array');
    expect(mvSubDesc.baseArrayLayer).toBe(0);
    expect(mvSubDesc.arrayLayerCount).toBe(2);

    // Without emulateMultiviewMSAA, multiview clamps sampleCount back to 1
    device.emulateMultiviewMSAA = false;
    expect(binding.supportsMultiviewMSAA).toBe(false);
    const noMsaaLayer = binding.createProjectionLayer({
      textureType: 'texture-array',
      multiview: true,
      sampleCount: 4,
      scaleFactor: 0.25,
    });
    expect(noMsaaLayer.multiview).toBe(true);
    expect(noMsaaLayer.sampleCount).toBe(1);
    expect(noMsaaLayer.msaaColorTexture).toBeNull();

    // Without multiview, getMultiviewSubImage throws NotSupportedError
    device.emulateMultiview = false;
    expect(() => binding.getMultiviewSubImage(layer)).toThrow('not supported');

    const msaaColor = layer.msaaColorTexture as SyntheticTexture;
    const msaaDepth = layer.msaaDepthStencilTexture as SyntheticTexture;
    layer.destroy();
    expect(msaaColor.destroyed).toBe(true);
    expect(msaaDepth.destroyed).toBe(true);

    noMsaaLayer.destroy();
    await session.end();
    device.uninstallRuntime();
  });

  test('XRGPUFrameInspector catches single-eye blackout, catches mono duplication, swizzles BGRA, and blits stereo preview', async () => {
    expect(alignBytesPerRow(1)).toBe(256);
    expect(alignBytesPerRow(64)).toBe(256);
    expect(alignBytesPerRow(65)).toBe(512);
    expect(STEREO_ARRAY_BLIT_WGSL).toContain('texture_2d_array<f32>');
    expect(STEREO_2D_BLIT_WGSL).toContain('texture_2d<f32>');

    const device = new XRDevice(oculusQuest1, { emulateMultiview: true });
    device.installRuntime({ polyfillLayers: false });
    const {
      device: gpuDevice,
      textures,
      drawCalls,
      shaderSources,
    } = createSyntheticGPUDevice();
    const session = await navigator.xr!.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });
    const binding = new XRGPUBinding(session as any, gpuDevice);

    const layer = binding.createProjectionLayer({
      textureType: 'texture-array',
      colorFormat: 'bgra8unorm',
      scaleFactor: 0.25,
      multiview: true,
    });
    const colorTex = textures[0];
    const inspector = device.createGPUInspector(gpuDevice);
    expect(inspector).toBeInstanceOf(XRGPUFrameInspector);

    // 1. Distinct stereo eyes (BGRA bytes: left=[B=20,G=100,R=200,A=255], right=[B=220,G=100,R=40,A=255])
    fillLayerRGBA(colorTex, 0, [20, 100, 200, 255]);
    fillLayerRGBA(colorTex, 1, [220, 100, 40, 255]);

    const stereo = await inspector.compareStereoEyes(layer);
    expect(stereo.leftNonEmpty).toBe(true);
    expect(stereo.rightNonEmpty).toBe(true);
    expect(stereo.identicalEyes).toBe(false);
    expect(stereo.meanAbsDiff).toBeGreaterThan(50);
    // Verify BGRA -> RGBA channel swizzle
    expect(stereo.left.pixels[0]).toBe(200);
    expect(stereo.left.pixels[1]).toBe(100);
    expect(stereo.left.pixels[2]).toBe(20);
    expect(stereo.right.pixels[0]).toBe(40);
    expect(stereo.right.pixels[2]).toBe(220);

    // 2. Single-eye blackout (right eye zeroed)
    fillLayerRGBA(colorTex, 1, [0, 0, 0, 0]);
    const blackout = await inspector.compareStereoEyes(layer);
    expect(blackout.leftNonEmpty).toBe(true);
    expect(blackout.rightNonEmpty).toBe(false);

    // 3. Mono-duplicated eyes (right eye identical to left eye)
    fillLayerRGBA(colorTex, 1, [20, 100, 200, 255]);
    const mono = await inspector.compareStereoEyes(layer);
    expect(mono.leftNonEmpty).toBe(true);
    expect(mono.rightNonEmpty).toBe(true);
    expect(mono.identicalEyes).toBe(true);
    expect(mono.meanAbsDiff).toBe(0);

    // 4. Side-by-side stereo preview blit for both texture-array and 2D texture layouts
    const mockCanvasCtx: XRGPUCanvasContextLike = {
      getCurrentTexture() {
        return gpuDevice.createTexture({
          size: { width: 608, height: 336 },
          format: 'bgra8unorm',
          usage: 0x10,
        });
      },
    };
    inspector.presentStereoPreview(layer, mockCanvasCtx);
    expect(drawCalls).toEqual([3]);
    expect(shaderSources[0]).toContain('texture_2d_array<f32>');

    const flatLayer = binding.createProjectionLayer({
      textureType: 'texture',
      colorFormat: 'rgba8unorm',
      scaleFactor: 0.25,
    });
    inspector.presentStereoPreview(flatLayer, mockCanvasCtx);
    expect(drawCalls).toEqual([3, 3]);
    expect(shaderSources[1]).toContain('texture_2d<f32>');

    flatLayer.destroy();
    layer.destroy();
    await session.end();
    device.uninstallRuntime();
  });
});
