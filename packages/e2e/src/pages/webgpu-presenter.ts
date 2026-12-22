/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Page for webgpu-tests/xr-gpu-binding.spec.ts. It starts an emulated
 * 'webgpu' session on a real (SwiftShader) GPUDevice, clears a projection
 * layer of the requested format to a grey value for a few frames and leaves
 * IWER's presentation canvas on screen for the spec to screenshot.
 *
 * For webgpu-tests/capability.spec.ts it also reports what
 * `supportsWebGPUXR` says and whether the emulated sessions agree with it.
 */

import { XRDevice, XRGPUBinding as IWERGPUBinding, metaQuest3 } from 'iwer';

export type ColorFormatKind = 'preferred' | 'srgb' | 'float';

export interface StartResult {
  colorFormat?: string;
  canvasSize?: [number, number];
  error?: string;
  gpuErrors: string[];
}

export interface FinishResult {
  leftoverCanvas: boolean;
  gpuErrors: string[];
}

export interface CapabilityResult {
  /** `typeof XRGPUBinding` before IWER touches the page. */
  browserBinding: string;
  supportedBeforeInstall: boolean;
  /** installRuntime() without forceInstall, which keeps the browser's WebXR. */
  supportedAfterSkippedInstall: boolean;
  supported: boolean;
  /** Whose binding the page sees while the runtime is installed. */
  activeBinding: 'iwer' | 'other' | 'none';
  requiredSession: 'granted' | string;
  /** Whether a session with an optional 'webgpu' was granted it. */
  optionalGranted: boolean;
  /** Frames an ordinary XRWebGLLayer session ran. */
  webglFrames: number;
  supportedAfterUninstall: boolean;
  /** The page has its original XRGPUBinding global back. */
  restored: boolean;
}

declare global {
  interface Window {
    __WEBGPU_READY__: boolean;
    probeCapability: () => Promise<CapabilityResult>;
    startLayer: (kind: ColorFormatKind, value: number) => Promise<StartResult>;
    finishLayer: () => Promise<FinishResult>;
  }
}

const FRAMES = 5;

window.startLayer = async (kind, value) => {
  const gpuErrors: string[] = [];
  const gpu = (navigator as any).gpu;
  if (!gpu) return { error: 'navigator.gpu is missing', gpuErrors };
  const adapter = await gpu.requestAdapter();
  if (!adapter) return { error: 'requestAdapter() returned null', gpuErrors };
  const gpuDevice = await adapter.requestDevice();
  gpuDevice.addEventListener('uncapturederror', (e: any) =>
    gpuErrors.push(e.error.message),
  );

  // mono, so the presentation canvas is one eye filling the window
  const xrDevice = new XRDevice(metaQuest3, { stereoEnabled: false });
  xrDevice.installRuntime({ forceInstall: true });
  if (!xrDevice.supportsWebGPUXR) {
    return { error: 'IWER did not advertise its WebGPU binding', gpuErrors };
  }
  const session = await navigator.xr.requestSession('immersive-vr', {
    requiredFeatures: ['webgpu'],
  });
  const XRGPUBindingCtor = (globalThis as any).XRGPUBinding;
  const binding = new XRGPUBindingCtor(session, gpuDevice);
  const preferred: string = binding.getPreferredColorFormat();
  const colorFormat =
    kind === 'srgb'
      ? `${preferred}-srgb`
      : kind === 'float'
        ? 'rgba16float'
        : preferred;
  const layer = binding.createProjectionLayer({ colorFormat });
  session.updateRenderState({ layers: [layer] } as any);
  const space = await session.requestReferenceSpace('local');

  await new Promise<void>((resolve) => {
    let frames = 0;
    const onFrame: XRFrameRequestCallback = (_time, frame) => {
      const pose = frame.getViewerPose(space);
      const encoder = gpuDevice.createCommandEncoder();
      for (const view of pose!.views) {
        const sub = binding.getViewSubImage(layer, view);
        encoder
          .beginRenderPass({
            colorAttachments: [
              {
                view: sub.colorTexture.createView(sub.getViewDescriptor()),
                clearValue: { r: value, g: value, b: value, a: 1 },
                loadOp: 'clear',
                storeOp: 'store',
              },
            ],
          })
          .end();
      }
      gpuDevice.queue.submit([encoder.finish()]);
      if (++frames === FRAMES) resolve();
      if (!(session as any).ended) session.requestAnimationFrame(onFrame);
    };
    session.requestAnimationFrame(onFrame);
  });

  window.finishLayer = async () => {
    await session.end();
    const leftoverCanvas = !!document.querySelector(
      'canvas[data-iwer-webgpu-layer]',
    );
    return { leftoverCanvas, gpuErrors };
  };

  const canvas: HTMLCanvasElement = layer.presentationCanvas;
  return {
    colorFormat,
    canvasSize: [canvas.width, canvas.height],
    gpuErrors,
  };
};

window.probeCapability = async () => {
  const globals = globalThis as any;
  const original = globals.XRGPUBinding;
  const xrDevice = new XRDevice(metaQuest3);
  const supportedBeforeInstall = xrDevice.supportsWebGPUXR;
  xrDevice.installRuntime();
  const supportedAfterSkippedInstall = xrDevice.supportsWebGPUXR;
  xrDevice.installRuntime({ forceInstall: true });
  const supported = xrDevice.supportsWebGPUXR;
  const active = globals.XRGPUBinding;

  const xr = navigator.xr!;
  let requiredSession: string;
  try {
    const session = await xr.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });
    requiredSession = 'granted';
    await session.end();
  } catch (err) {
    requiredSession = (err as DOMException).name;
  }

  const optional = await xr.requestSession('immersive-vr', {
    optionalFeatures: ['webgpu'],
  });
  const optionalGranted = !!optional.enabledFeatures?.includes('webgpu');
  await optional.end();

  const session = await xr.requestSession('immersive-vr');
  const gl = document.createElement('canvas').getContext('webgl2')!;
  session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
  const space = await session.requestReferenceSpace('local');
  let webglFrames = 0;
  await new Promise<void>((resolve) => {
    const onFrame: XRFrameRequestCallback = (_time, frame) => {
      if (frame.getViewerPose(space)?.views.length === 2) webglFrames++;
      if (webglFrames === FRAMES) resolve();
      else session.requestAnimationFrame(onFrame);
    };
    session.requestAnimationFrame(onFrame);
  });
  await session.end();

  xrDevice.uninstallRuntime();
  return {
    browserBinding: typeof original,
    supportedBeforeInstall,
    supportedAfterSkippedInstall,
    supported,
    activeBinding: !active
      ? 'none'
      : active === IWERGPUBinding
        ? 'iwer'
        : 'other',
    requiredSession,
    optionalGranted,
    webglFrames,
    supportedAfterUninstall: xrDevice.supportsWebGPUXR,
    restored: globals.XRGPUBinding === original,
  };
};

window.__WEBGPU_READY__ = true;
