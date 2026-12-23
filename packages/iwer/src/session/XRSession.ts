/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { NativeMesh, XRMesh } from '../meshes/XRMesh.js';
import { NativePlane, XRPlane, planeOrientation } from '../planes/XRPlane.js';
import {
  P_ANCHOR,
  P_COMPOSITION_LAYER,
  P_DEVICE,
  P_FRAME,
  P_GAMEPAD,
  P_GPU_LAYER,
  P_HIT_TEST,
  P_HOST_INPUT,
  P_MESH,
  P_PLANE,
  P_SESSION,
  P_SPACE,
  P_WEBGL_LAYER,
} from '../private.js';
import {
  XRCPUDepthInformation,
  XRDepthDataFormat,
  XRDepthStateInit,
  XRDepthUsage,
} from '../depth/XRDepthInformation.js';
import { XRWebGLDepthInformation } from '../depth/XRWebGLBinding.js';
import type {
  WebXRFeature,
  XRDeviceBase as XRDevice,
} from '../device/XRDeviceBase.js';
import { XRAnchor, XRAnchorSet, XRAnchorUtils } from '../anchors/XRAnchor.js';
import {
  XRHitTestOptionsInit,
  XRHitTestResult,
  XRHitTestSource,
  XRTransientInputHitTestOptionsInit,
  XRTransientInputHitTestSource,
} from '../hittest/XRHitTest.js';
import { XRInputSource, XRInputSourceArray } from '../input/XRInputSource.js';
import {
  XRInputSourcesChangeEvent,
  XRInputSourcesChangeEventHandler,
} from '../events/XRInputSourcesChangeEvent.js';
import {
  XRReferenceSpace,
  XRReferenceSpaceType,
} from '../spaces/XRReferenceSpace.js';
import { XRRenderState, XRRenderStateInit } from './XRRenderState.js';
import {
  XRSessionEvent,
  XRSessionEventHandler,
} from '../events/XRSessionEvent.js';
import { XRSpace, XRSpaceUtils } from '../spaces/XRSpace.js';

import { XREye } from '../views/XRView.js';
import { XRRigidTransform } from '../primitives/XRRigidTransform.js';
import { XRFrame } from '../frameloop/XRFrame.js';
import {
  XRInputSourceEvent,
  XRInputSourceEventHandler,
} from '../events/XRInputSourceEvent.js';
import { edgeEventTypes, resetButton } from '../gamepad/button-edges.js';
import { GamepadButton } from '../gamepad/Gamepad.js';
import { XRHostSession } from '../host/XRHostSession.js';
import { negotiateHostDepth } from '../host/depth.js';
import { truncateArray } from '../utils/arrays.js';
import { XRCompositionLayer } from '../layers/XRProjectionLayer.js';
import { XRGPUProjectionLayer } from '../layers/XRGPUBinding.js';
import { mat4 } from 'gl-matrix';

export type XRVisibilityState = 'visible' | 'visible-blurred' | 'hidden';

export type XRSessionMode = 'inline' | 'immersive-vr' | 'immersive-ar';

export type XRSessionInit = {
  requiredFeatures?: WebXRFeature[];
  optionalFeatures?: WebXRFeature[];
  depthSensing?: XRDepthStateInit;
};

export enum XREnvironmentBlendMode {
  Opaque = 'opaque',
  AlphaBlend = 'alpha-blend',
  Additive = 'additive',
}

export enum XRInteractionMode {
  ScreenSpace = 'screen-space',
  WorldSpace = 'world-space',
}

type XRFrameRequestCallback = (
  time: DOMHighResTimeStamp,
  frame: XRFrame,
) => void;

type CallbackData = {
  handle: number;
  callback: XRFrameRequestCallback;
  cancelled: boolean;
};

/**
 * Brings `activeInputSources` in line with the device's input sources and
 * reports what changed (WebXR "update the input sources").
 */
function diffActiveInputSources(session: XRSession): void {
  const handTrackingOn =
    session[P_SESSION].enabledFeatures.includes('hand-tracking');
  const gazeTrackingOn = session[P_SESSION].hasGazeTracking;
  const prevInputs = session[P_SESSION].activeInputSources;
  const currInputs = session[P_SESSION].device.inputSources.filter(
    (inputSource) =>
      (!inputSource.hand || handTrackingOn) &&
      (inputSource.targetRayMode !== 'gaze' || gazeTrackingOn),
  );

  const added = currInputs.filter((item) => !prevInputs.includes(item));
  const removed = prevInputs.filter((item) => !currInputs.includes(item));

  session[P_SESSION].activeInputSources = currInputs;

  // A source that goes away mid-press ends its action without
  // completing it (`selectend`/`squeezeend` alone), on this frame and
  // before the source change is announced. Sources hidden by a
  // visibility change are cleared silently instead, as the native
  // override does, so becoming visible again can't produce a click.
  const visible =
    session[P_SESSION].device[P_DEVICE].visibilityState === 'visible';
  for (const inputSource of removed) {
    for (const button of inputSource.gamepad?.buttons ?? []) {
      if (!(button instanceof GamepadButton)) {
        continue;
      }
      const trigger = button[P_GAMEPAD].eventTrigger;
      const frame = session[P_SESSION].activeFrame;
      if (visible && trigger && frame && button[P_GAMEPAD].lastFramePressed) {
        for (const type of edgeEventTypes('cancel', trigger)) {
          session.dispatchEvent(
            new XRInputSourceEvent(type, { frame, inputSource }),
          );
        }
      }
      resetButton(button);
    }
  }

  if (added.length > 0 || removed.length > 0) {
    session.dispatchEvent(
      new XRInputSourcesChangeEvent('inputsourceschange', {
        session,
        added,
        removed,
      }),
    );
  }
}

/**
 * WebXR's "report the exception" for a throwing animation frame callback:
 * `reportError()` fires the global `error` event (and logs it as uncaught when
 * nothing handles it), as a browser's XR frame loop does. Without
 * `reportError()` the exception goes to `console.error`.
 */
function reportException(error: unknown): void {
  const report = (globalThis as { reportError?: (error: unknown) => void })
    .reportError;
  if (typeof report === 'function') {
    try {
      report.call(globalThis, error);
      return;
    } catch {
      // A host whose reportError throws: fall back to the console.
    }
  }
  console.error(error);
}

function assertDepthEnabled(session: XRSession): void {
  if (!session[P_SESSION].hasDepth) {
    throw new DOMException(
      'depth-sensing feature is not enabled on this session.',
      'InvalidStateError',
    );
  }
}

export class XRSession extends EventTarget {
  [P_SESSION]: {
    device: XRDevice;
    enabledFeatures: Array<string>;
    // feature flags derived once from enabledFeatures for per-frame reuse
    hasAnchors: boolean;
    hasPlanes: boolean;
    hasMeshes: boolean;
    hasDepth: boolean;
    hasHitTest: boolean;
    hasGazeTracking: boolean;
    // WebXR/WebGPU binding: the session renders through XRGPUBinding layers
    isWebGPU: boolean;
    // the XRGPUBinding projection layer IWER presents (webgpu sessions only)
    gpuLayer: XRGPUProjectionLayer | null;
    // every XRGPUBinding layer created for this session, destroyed at end
    gpuLayers: Set<XRGPUProjectionLayer>;
    // cached immutable copy of device.supportedFrameRates
    supportedFrameRates: Float32Array;
    isSystemKeyboardSupported: boolean;
    mode: XRSessionMode;
    ended: boolean;
    referenceSpaceIsSupported: (
      referenceSpaceType: XRReferenceSpaceType,
    ) => boolean;
    // projection matrices
    projectionMatrices: { [key in XREye]: mat4 };
    getProjectionMatrix: (eye: XREye) => mat4;
    // XRFrames produced by this session
    frameHandle: number;
    frameCallbacks: CallbackData[];
    currentFrameCallbacks: CallbackData[] | null;
    // actual frameloop of the device this is running on
    onDeviceFrame: () => void;
    // picks the XRGPUBinding layer to present from renderState.layers
    applyGPULayer: () => void;
    shouldDrawEnvironment: () => boolean;
    deviceFrameHandle?: number;
    // render state
    renderState: XRRenderState;
    pendingRenderState: XRRenderState | null;
    // framerate
    nominalFrameRate: number;
    // reference spaces
    referenceSpaces: XRReferenceSpace[];
    // tracked inputs
    inputSourceArray: XRInputSourceArray;
    activeInputSources: XRInputSource[];
    updateActiveInputSources: () => void;
    // tracked anchors
    trackedAnchors: XRAnchorSet;
    persistentAnchors: Map<string, XRAnchor>;
    newAnchors: Map<
      XRAnchor,
      {
        resolve: (value: XRAnchor | PromiseLike<XRAnchor>) => void;
        reject: (reason?: any) => void;
      }
    >;
    frameTrackedAnchors: XRAnchorSet; // https://immersive-web.github.io/anchors/#anchor-updates specifies same object
    updateTrackedAnchors: () => void;
    // tracked planes
    trackedPlanes: Map<NativePlane, XRPlane>;
    updateTrackedPlanes: (frame: XRFrame) => void;
    // tracked meshes
    trackedMeshes: Map<NativeMesh, XRMesh>;
    updateTrackedMeshes: (frame: XRFrame) => void;
    // hit-test
    hitTestSources: Set<XRHitTestSource>;
    transientHitTestSources: Set<XRTransientInputHitTestSource>;
    computeHitTestResults: (frame: XRFrame) => void;
    // depth sensing
    depthSensingUsage: XRDepthUsage;
    depthSensingDataFormat: XRDepthDataFormat;
    /** XRDepthStateInit.matchDepthView (host mode): depth laid out in the render views. */
    depthMatchView: boolean;
    depthTexture: WebGLTexture | null;
    depthTextureWidth: number;
    depthTextureHeight: number;
    // reusable scratch buffer for the GPU depth vertical-flip path,
    // reallocated only when width*height changes
    depthFlipScratch: Float32Array | null;
    depthFlipScratchSize: number;
    computeDepthSensing: (frame: XRFrame) => void;
    activeFrame: XRFrame | null;
    // host mode (host/types.ts): the host drives frames; null when emulating
    host: XRHostSession | null;
    // per-session teardown shared by end() and a host-initiated end
    teardown: () => void;
    // event handlers
    onend: XRSessionEventHandler | null;
    oninputsourceschange: XRInputSourcesChangeEventHandler | null;
    onselect: XRInputSourceEventHandler | null;
    onselectstart: XRInputSourceEventHandler | null;
    onselectend: XRInputSourceEventHandler | null;
    onsqueeze: XRInputSourceEventHandler | null;
    onsqueezestart: XRInputSourceEventHandler | null;
    onsqueezeend: XRInputSourceEventHandler | null;
    onvisibilitychange: XRSessionEventHandler | null;
    onframeratechange: XRSessionEventHandler | null;
  };

  constructor(
    device: XRDevice,
    mode: XRSessionMode,
    enabledFeatures: string[],
    _depthSensing?: XRDepthStateInit,
  ) {
    super();
    this[P_SESSION] = {
      device,
      mode,
      renderState: new XRRenderState(),
      pendingRenderState: null,
      enabledFeatures: enabledFeatures,
      hasAnchors: enabledFeatures.includes('anchors'),
      hasPlanes: enabledFeatures.includes('plane-detection'),
      hasMeshes: enabledFeatures.includes('mesh-detection'),
      hasDepth: enabledFeatures.includes('depth-sensing'),
      hasHitTest: enabledFeatures.includes('hit-test'),
      hasGazeTracking:
        enabledFeatures.includes('gaze-tracking') ||
        enabledFeatures.includes('eye-tracking'),
      isWebGPU: enabledFeatures.includes('webgpu'),
      gpuLayer: null,
      gpuLayers: new Set(),
      supportedFrameRates: new Float32Array(device.supportedFrameRates),
      isSystemKeyboardSupported: false,
      ended: false,
      projectionMatrices: {
        [XREye.Left]: mat4.create(),
        [XREye.Right]: mat4.create(),
        [XREye.None]: mat4.create(),
      },
      getProjectionMatrix: (eye: XREye) => {
        return this[P_SESSION].projectionMatrices[eye];
      },
      referenceSpaceIsSupported: (referenceSpaceType: XRReferenceSpaceType) => {
        if (!this[P_SESSION].enabledFeatures.includes(referenceSpaceType)) {
          return false;
        }
        switch (referenceSpaceType) {
          case XRReferenceSpaceType.Viewer:
            return true;
          case XRReferenceSpaceType.Local:
          case XRReferenceSpaceType.LocalFloor:
          case XRReferenceSpaceType.BoundedFloor:
          case XRReferenceSpaceType.Unbounded:
            return this[P_SESSION].mode != 'inline';
        }
      },
      frameHandle: 0,
      frameCallbacks: [],
      currentFrameCallbacks: null,
      onDeviceFrame: () => {
        if (this[P_SESSION].ended) {
          return;
        }

        this[P_SESSION].deviceFrameHandle = globalThis.requestAnimationFrame(
          this[P_SESSION].onDeviceFrame,
        );

        if (this[P_SESSION].pendingRenderState != null) {
          this[P_SESSION].renderState = this[P_SESSION].pendingRenderState;
          this[P_SESSION].pendingRenderState = null;
          this[P_SESSION].device[P_DEVICE].onBaseLayerSet(
            this[P_SESSION].renderState.baseLayer,
          );
          this[P_SESSION].applyGPULayer();
        }

        const baseLayer = this[P_SESSION].renderState.baseLayer;
        const gpuLayer = this[P_SESSION].gpuLayer;
        if (baseLayer === null && gpuLayer === null) {
          return;
        }

        /**
         * This code snippet is designed to clear the buffers attached to an opaque framebuffer
         * at the beginning of each XR animation frame, but it only applies to immersive XR sessions.
         * The process is as follows:
         *
         * 1. Check if the session is immersive: It verifies if `session.immersive` is true.
         *    This ensures that the buffer clearing operations are only performed for immersive
         *    sessions, which have exclusive access to the XR device's display.
         *
         * 2. Save current clear values: The current clear values for the color, depth, and
         *    stencil buffers are stored. These values need to be restored after clearing the
         *    buffers to maintain the application's rendering state as expected.
         *
         * 3. Set clear values to defaults: The clear color is set to transparent black, the
         *    clear depth to the maximum depth value (1.0), and the clear stencil to 0. This
         *    ensures that the buffers are reset to a known state, free from any residual data.
         *
         * 4. Clear the buffers: The depth, color, and stencil buffers are cleared, removing
         *    any content from previous frames and preparing them for new rendering operations.
         *
         * 5. Restore previous clear values: The original clear values are reinstated to return
         *    the WebGL context to its state prior to this operation, allowing subsequent rendering
         *    to proceed without interference.
         *
         * This clearing process is crucial for some XR devices to function correctly and to
         * prevent rendering artifacts from past frames. It ensures that each new frame starts
         * with a clean slate.
         *
         * Hosts that render on demand can turn it off with `XRDevice.frameClearEnabled`; see
         * that property for when this is safe.
         */
        if (
          baseLayer &&
          this[P_SESSION].mode != 'inline' &&
          this[P_SESSION].device.frameClearEnabled
        ) {
          const context = baseLayer.context;
          const currentClearColor = context.getParameter(
            context.COLOR_CLEAR_VALUE,
          );
          const currentClearDepth = context.getParameter(
            context.DEPTH_CLEAR_VALUE,
          );
          const currentClearStencil = context.getParameter(
            context.STENCIL_CLEAR_VALUE,
          );
          context.clearColor(0.0, 0.0, 0.0, 0.0);
          context.clearDepth(1);
          context.clearStencil(0.0);
          context.clear(
            context.DEPTH_BUFFER_BIT |
              context.COLOR_BUFFER_BIT |
              context.STENCIL_BUFFER_BIT,
          );
          context.clearColor(
            currentClearColor[0],
            currentClearColor[1],
            currentClearColor[2],
            currentClearColor[3],
          );
          context.clearDepth(currentClearDepth);
          context.clearStencil(currentClearStencil);
        } else if (gpuLayer && this[P_SESSION].device.frameClearEnabled) {
          // the same clear for an XRGPUBinding layer (immersive only)
          gpuLayer[P_GPU_LAYER].clear();
        }

        // Calculate projection matrices
        const { depthNear, depthFar } = this[P_SESSION].renderState;
        // an XRGPUBinding layer gives each eye a texture of its own
        const width = baseLayer
          ? baseLayer.context.canvas.width
          : gpuLayer!.textureWidth;
        const height = baseLayer
          ? baseLayer.context.canvas.height
          : gpuLayer!.textureHeight;
        if (this[P_SESSION].mode !== 'inline') {
          const aspect =
            (width *
              (baseLayer && this[P_SESSION].device.stereoEnabled ? 0.5 : 1.0)) /
            height;
          mat4.perspective(
            this[P_SESSION].projectionMatrices[XREye.Left],
            this[P_SESSION].device.fovy,
            aspect,
            depthNear,
            depthFar,
          );
          mat4.copy(
            this[P_SESSION].projectionMatrices[XREye.Right],
            this[P_SESSION].projectionMatrices[XREye.Left],
          );
        } else {
          const aspect = width / height;
          mat4.perspective(
            this[P_SESSION].projectionMatrices[XREye.None],
            this[P_SESSION].renderState.inlineVerticalFieldOfView!,
            aspect,
            depthNear,
            depthFar,
          );
        }

        const now = performance.now();
        const frame = new XRFrame(
          this,
          this[P_SESSION].frameHandle,
          true,
          true,
          now,
        );

        const devui = this[P_SESSION].device[P_DEVICE].devui;
        if (devui) {
          devui.render(now);
        }

        // The synthetic environment updates before the app's callbacks, which
        // read its planes, meshes, hit tests and depth. A module that can draw
        // separately is drawn after them, so the host can skip the draw on
        // frames the app does not draw (XRDevice.shouldDrawEnvironment).
        const sem =
          this[P_SESSION].mode === 'immersive-ar'
            ? this[P_SESSION].device[P_DEVICE].sem
            : undefined;
        const drawSemAfterCallbacks = !!sem?.update && !!sem.draw;
        if (sem) {
          if (drawSemAfterCallbacks) {
            sem.update!(now);
          } else {
            sem.render(now);
          }
        }

        if (this[P_SESSION].hasAnchors) {
          this[P_SESSION].updateTrackedAnchors();
        }
        if (this[P_SESSION].hasPlanes) {
          this[P_SESSION].updateTrackedPlanes(frame);
        }
        if (this[P_SESSION].hasMeshes) {
          this[P_SESSION].updateTrackedMeshes(frame);
        }
        if (this[P_SESSION].hasDepth) {
          this[P_SESSION].computeDepthSensing(frame);
        }
        if (this[P_SESSION].hasHitTest) {
          this[P_SESSION].computeHitTestResults(frame);
        }

        this[P_SESSION].activeFrame = frame;
        this[P_SESSION].device[P_DEVICE].onFrameStart(frame);
        this[P_SESSION].updateActiveInputSources();

        /*
         * For each entry in callbacks, in order:
         * - If the entry’s cancelled boolean is true, continue to the next entry.
         * - Invoke the Web IDL callback function, passing now and frame as the arguments.
         * - If an exception is thrown, report the exception.
         */
        // - Let callbacks be a list of the entries in session’s list of animation frame
        //   callback, in the order in which they were added to the list.
        const callbacks = (this[P_SESSION].currentFrameCallbacks =
          this[P_SESSION].frameCallbacks);
        // - Set session’s list of animation frame callbacks to the empty list.
        this[P_SESSION].frameCallbacks = [];
        for (let i = 0; i < callbacks.length; i++) {
          try {
            if (!callbacks[i].cancelled) {
              callbacks[i].callback(now, frame);
            }
          } catch (err) {
            reportException(err);
          }
        }
        this[P_SESSION].currentFrameCallbacks = null;

        if (drawSemAfterCallbacks && this[P_SESSION].shouldDrawEnvironment()) {
          sem!.draw!();
        }

        // XRGPUBinding: show what the callbacks rendered into the layer
        if (gpuLayer && !this[P_SESSION].ended) {
          try {
            gpuLayer[P_GPU_LAYER].present(this[P_SESSION].device.stereoEnabled);
          } catch (err) {
            console.error(err);
          }
        }

        // - Set frame’s active boolean to false.
        frame[P_FRAME].active = false;
        this[P_SESSION].activeFrame = null;
      },
      applyGPULayer: () => {
        const session = this[P_SESSION];
        if (!session.isWebGPU) return;
        const layers = session.renderState.layers;
        let gpuLayer: XRGPUProjectionLayer | null = null;
        if (layers) {
          for (let i = 0; i < layers.length; i++) {
            const layer = layers[i];
            if (layer instanceof XRGPUProjectionLayer) {
              gpuLayer = layer;
              break;
            }
          }
        }
        if (gpuLayer === session.gpuLayer) return;
        session.gpuLayer?.[P_GPU_LAYER].release();
        session.gpuLayer = gpuLayer;
        session.device[P_DEVICE].onPresentationCanvasSet(
          gpuLayer ? gpuLayer.presentationCanvas : null,
        );
      },
      shouldDrawEnvironment: () => {
        // A callback that ended the session has no environment left to show.
        if (this[P_SESSION].ended) {
          return false;
        }
        const shouldDraw = this[P_SESSION].device.shouldDrawEnvironment;
        if (!shouldDraw) {
          return true;
        }
        try {
          return shouldDraw() !== false;
        } catch (err) {
          console.error(err);
          return true;
        }
      },
      nominalFrameRate: device.internalNominalFrameRate,
      referenceSpaces: [],
      inputSourceArray: new XRInputSourceArray(),
      activeInputSources: [],
      updateActiveInputSources: () => {
        // Host input lists sources in a stable array and bumps a version when
        // they change; skip the diff (and its arrays) while it is unchanged.
        const hostInput = this[P_SESSION].device[P_DEVICE].hostInput;
        if (hostInput && hostInput[P_HOST_INPUT].unchangedFor(this)) {
          return;
        }
        // The diff lives in its own function: its filter callbacks capture
        // locals, and V8 allocates the context for captured locals on entry
        // to the function that declares them, early return or not.
        diffActiveInputSources(this);
      },
      trackedAnchors: new XRAnchorSet(),
      persistentAnchors: new Map(),
      newAnchors: new Map(),
      frameTrackedAnchors: new XRAnchorSet(),
      updateTrackedAnchors: () => {
        if (this[P_SESSION].enabledFeatures.includes('anchors')) {
          this[P_SESSION].frameTrackedAnchors.clear();
          Array.from(this[P_SESSION].trackedAnchors).forEach((anchor) => {
            if (anchor[P_ANCHOR].deleted) {
              this[P_SESSION].trackedAnchors.delete(anchor);
              if (this[P_SESSION].newAnchors.has(anchor)) {
                const { reject } = this[P_SESSION].newAnchors.get(anchor)!;
                reject(
                  new DOMException(
                    'Anchor is no longer tracked',
                    'InvalidStateError',
                  ),
                );
              }
            } else {
              this[P_SESSION].frameTrackedAnchors.add(anchor);
              if (this[P_SESSION].newAnchors.has(anchor)) {
                const { resolve } = this[P_SESSION].newAnchors.get(anchor)!;
                resolve(anchor);
                this[P_SESSION].newAnchors.delete(anchor);
              }
            }
          });
        }
      },
      trackedPlanes: new Map(),
      updateTrackedPlanes: (frame: XRFrame) => {
        const sem = this[P_SESSION].device[P_DEVICE].sem;
        if (!sem) {
          return;
        }
        const trackedPlanes = Array.from(this[P_SESSION].trackedPlanes.keys());
        trackedPlanes.forEach((plane) => {
          if (!sem.trackedPlanes.has(plane)) {
            this[P_SESSION].trackedPlanes.delete(plane);
          }
        });
        sem.trackedPlanes.forEach((plane) => {
          let xrPlane = this[P_SESSION].trackedPlanes.get(plane);
          if (!xrPlane) {
            const planeSpace = new XRSpace(
              this[P_SESSION].device[P_DEVICE].globalSpace,
              plane.transform.matrix,
            );
            xrPlane = new XRPlane(
              plane,
              planeSpace,
              plane.polygon,
              plane.semanticLabel,
            );
            xrPlane[P_PLANE].lastChangedTime = frame.predictedDisplayTime;
            this[P_SESSION].trackedPlanes.set(plane, xrPlane);
          } else {
            // Pose is not a plane attribute, so moving planes update their
            // space without bumping lastChangedTime, unless they turn between
            // horizontal and vertical.
            XRSpaceUtils.updateOffsetMatrix(
              xrPlane.planeSpace,
              plane.transform.matrix,
            );
            const orientation = planeOrientation(plane, plane.semanticLabel);
            if (orientation !== xrPlane[P_PLANE].orientation) {
              xrPlane[P_PLANE].orientation = orientation;
              xrPlane[P_PLANE].lastChangedTime = frame.predictedDisplayTime;
            }
          }
          xrPlane[P_PLANE].frame = frame;
          frame[P_FRAME].detectedPlanes.add(xrPlane);
        });
      },
      trackedMeshes: new Map(),
      updateTrackedMeshes: (frame: XRFrame) => {
        const sem = this[P_SESSION].device[P_DEVICE].sem;
        if (!sem) {
          return;
        }
        const trackedMeshes = Array.from(this[P_SESSION].trackedMeshes.keys());
        trackedMeshes.forEach((mesh) => {
          if (!sem.trackedMeshes.has(mesh)) {
            this[P_SESSION].trackedMeshes.delete(mesh);
          }
        });
        sem.trackedMeshes.forEach((mesh) => {
          let xrMesh = this[P_SESSION].trackedMeshes.get(mesh);
          if (!xrMesh) {
            const meshSpace = new XRSpace(
              this[P_SESSION].device[P_DEVICE].globalSpace,
              mesh.transform.matrix,
            );
            xrMesh = new XRMesh(
              mesh,
              meshSpace,
              mesh.vertices,
              mesh.indices,
              mesh.semanticLabel,
            );
            xrMesh[P_MESH].lastChangedTime = frame.predictedDisplayTime;
            this[P_SESSION].trackedMeshes.set(mesh, xrMesh);
          } else {
            XRSpaceUtils.updateOffsetMatrix(
              xrMesh.meshSpace,
              mesh.transform.matrix,
            );
          }
          xrMesh[P_MESH].frame = frame;
          frame[P_FRAME].detectedMeshes.add(xrMesh);
        });
      },
      depthSensingUsage: (_depthSensing?.usagePreference?.[0] ??
        'cpu-optimized') as XRDepthUsage,
      depthSensingDataFormat: 'float32' as XRDepthDataFormat,
      depthMatchView: _depthSensing?.matchDepthView !== false,
      depthTexture: null,
      depthTextureWidth: 0,
      depthTextureHeight: 0,
      depthFlipScratch: null,
      depthFlipScratchSize: 0,
      activeFrame: null,
      computeDepthSensing: (frame: XRFrame) => {
        const sem = this[P_SESSION].device[P_DEVICE].sem;
        if (!sem) return;

        const { depthNear, depthFar } = this[P_SESSION].renderState;
        const baseLayer = this[P_SESSION].renderState.baseLayer;
        if (!baseLayer) return;
        const canvas = baseLayer.context.canvas;
        const depthWidth = Math.max(1, Math.floor(canvas.width / 4));
        const depthHeight = Math.max(1, Math.floor(canvas.height / 4));

        const eyes =
          this[P_SESSION].mode === 'inline'
            ? [XREye.None]
            : [XREye.Left, XREye.Right];

        const isGpuOptimized =
          this[P_SESSION].depthSensingUsage === 'gpu-optimized';

        for (const eye of eyes) {
          const projectionMatrix = this[P_SESSION].getProjectionMatrix(eye);
          const viewSpace = this[P_SESSION].device.viewSpaces[eye];
          const viewGlobalMatrix =
            XRSpaceUtils.calculateGlobalOffsetMatrix(viewSpace);
          const viewMatrix = mat4.create();
          mat4.invert(viewMatrix, viewGlobalMatrix);

          const result = sem.computeDepthBuffer(
            viewMatrix,
            projectionMatrix,
            depthWidth,
            depthHeight,
            depthNear,
            depthFar,
          );
          if (result) {
            if (isGpuOptimized) {
              // Provide GPU depth data (inverse depth in texture)
              const gl = baseLayer.context as WebGL2RenderingContext;
              const { width: dw, height: dh } = result;
              const numLayers = 2;

              if (
                !this[P_SESSION].depthTexture ||
                this[P_SESSION].depthTextureWidth !== dw ||
                this[P_SESSION].depthTextureHeight !== dh
              ) {
                if (this[P_SESSION].depthTexture) {
                  gl.deleteTexture(this[P_SESSION].depthTexture);
                }
                this[P_SESSION].depthTexture = gl.createTexture();
                gl.bindTexture(
                  gl.TEXTURE_2D_ARRAY,
                  this[P_SESSION].depthTexture,
                );
                gl.texStorage3D(
                  gl.TEXTURE_2D_ARRAY,
                  1,
                  gl.R32F,
                  dw,
                  dh,
                  numLayers,
                );
                gl.texParameteri(
                  gl.TEXTURE_2D_ARRAY,
                  gl.TEXTURE_MIN_FILTER,
                  gl.NEAREST,
                );
                gl.texParameteri(
                  gl.TEXTURE_2D_ARRAY,
                  gl.TEXTURE_MAG_FILTER,
                  gl.NEAREST,
                );
                gl.texParameteri(
                  gl.TEXTURE_2D_ARRAY,
                  gl.TEXTURE_WRAP_S,
                  gl.CLAMP_TO_EDGE,
                );
                gl.texParameteri(
                  gl.TEXTURE_2D_ARRAY,
                  gl.TEXTURE_WRAP_T,
                  gl.CLAMP_TO_EDGE,
                );
                this[P_SESSION].depthTextureWidth = dw;
                this[P_SESSION].depthTextureHeight = dh;
              } else {
                gl.bindTexture(
                  gl.TEXTURE_2D_ARRAY,
                  this[P_SESSION].depthTexture,
                );
              }

              const srcData = new Float32Array(result.data);
              const flipSize = dw * dh;
              if (
                !this[P_SESSION].depthFlipScratch ||
                this[P_SESSION].depthFlipScratchSize !== flipSize
              ) {
                this[P_SESSION].depthFlipScratch = new Float32Array(flipSize);
                this[P_SESSION].depthFlipScratchSize = flipSize;
              }
              const flippedData = this[P_SESSION].depthFlipScratch;
              for (let row = 0; row < dh; row++) {
                const srcRow = dh - 1 - row;
                for (let col = 0; col < dw; col++) {
                  const depthM = srcData[srcRow * dw + col];
                  flippedData[row * dw + col] =
                    depthM > 0 ? 1 - depthNear / depthM : 0;
                }
              }

              const prevFlipY = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
              const prevPremultiply = gl.getParameter(
                gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
              );
              gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
              gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

              const layerIndex = eye === XREye.Right ? 1 : 0;
              gl.texSubImage3D(
                gl.TEXTURE_2D_ARRAY,
                0,
                0,
                0,
                layerIndex,
                dw,
                dh,
                1,
                gl.RED,
                gl.FLOAT,
                flippedData,
              );

              gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY);
              gl.pixelStorei(
                gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
                prevPremultiply,
              );

              const gpuDepthInfo = new XRWebGLDepthInformation(
                this[P_SESSION].depthTexture!,
                dw,
                dh,
                new XRRigidTransform(),
                result.rawValueToMeters,
                depthNear,
                depthFar,
                'texture-array',
                layerIndex,
              );
              frame[P_FRAME].gpuDepthDataMap.set(eye, gpuDepthInfo);
            } else {
              // Provide CPU depth data.
              const cpuDepthInfo = new XRCPUDepthInformation(
                result.data,
                result.width,
                result.height,
                new XRRigidTransform(),
                result.rawValueToMeters,
                this[P_SESSION].depthSensingDataFormat,
              );
              frame[P_FRAME].depthDataMap.set(eye, cpuDepthInfo);
            }
          }
        }
      },
      hitTestSources: new Set(),
      transientHitTestSources: new Set(),
      computeHitTestResults: (frame) => {
        const sem = this[P_SESSION].device[P_DEVICE].sem;
        if (!sem) return;
        const globalSpace = this[P_SESSION].device[P_DEVICE].globalSpace;
        this[P_SESSION].hitTestSources.forEach((hitTestSource) => {
          const sourceSpace = hitTestSource[P_HIT_TEST].space;
          const sourceGlobalOffset =
            XRSpaceUtils.calculateGlobalOffsetMatrix(sourceSpace);
          const rayLocalOffset = hitTestSource[P_HIT_TEST].offsetRay.matrix;
          const rayGlobalOffset = mat4.create();
          mat4.multiply(rayGlobalOffset, sourceGlobalOffset, rayLocalOffset);
          const hitTestResults: XRHitTestResult[] = [];
          sem.computeHitTestResults(rayGlobalOffset).forEach((matrix) => {
            const offsetSpace = new XRSpace(globalSpace, matrix);
            const hitTestResult = new XRHitTestResult(frame, offsetSpace);
            hitTestResults.push(hitTestResult);
          });
          frame[P_FRAME].hitTestResultsMap.set(hitTestSource, hitTestResults);
        });
      },
      onend: null,
      oninputsourceschange: null,
      onselect: null,
      onselectstart: null,
      onselectend: null,
      onsqueeze: null,
      onsqueezestart: null,
      onsqueezeend: null,
      onvisibilitychange: null,
      onframeratechange: null,
      host: null,
      teardown: () => {
        const session = this[P_SESSION];
        session.device[P_DEVICE].onSessionEnd();
        session.gpuLayer?.[P_GPU_LAYER].release();
        session.gpuLayer = null;
        // a layer's textures do not outlive its session
        for (const layer of [...session.gpuLayers]) {
          layer.destroy();
        }
        session.gpuLayers.clear();
        // Tear down per-session state so it doesn't dangle after end.
        session.frameCallbacks.length = 0;
        session.currentFrameCallbacks = null;
        session.activeFrame = null;
        session.referenceSpaces.length = 0;
        session.hitTestSources.clear();
        session.transientHitTestSources.clear();
        session.trackedPlanes.clear();
        session.trackedMeshes.clear();
        // Per-session tracked anchors only; persistentAnchors survive by design.
        session.trackedAnchors.clear();
        session.frameTrackedAnchors.clear();
        // Reject any pending anchor-creation promises so they don't dangle.
        session.newAnchors.forEach(({ reject: rejectAnchor }) => {
          rejectAnchor(
            new DOMException(
              'XRSession has ended before the anchor was resolved.',
              'InvalidStateError',
            ),
          );
        });
        session.newAnchors.clear();
        // Release the depth texture via the base layer context, if any.
        if (session.depthTexture) {
          const depthContext = session.renderState.baseLayer?.context;
          depthContext?.deleteTexture(session.depthTexture);
          session.depthTexture = null;
        }
      },
    };

    const hostBackend = device[P_DEVICE].host;
    if (hostBackend) {
      const depthChoice =
        this[P_SESSION].hasDepth && hostBackend.depthSensing
          ? negotiateHostDepth(_depthSensing, hostBackend.depthSensing)
          : null;
      if (depthChoice) {
        this[P_SESSION].depthSensingUsage = depthChoice.usage;
        this[P_SESSION].depthSensingDataFormat = depthChoice.dataFormat;
      }
      // host mode: the host pushes frames through XRDevice.runHostFrame
      this[P_SESSION].host = new XRHostSession(this, hostBackend);
      this[P_SESSION].renderState = new XRRenderState({ layers: [] });
      return;
    }

    XRAnchorUtils.recoverPersistentAnchorsFromStorage(this);

    // start the frameloop
    this[P_SESSION].onDeviceFrame();
  }

  get visibilityState(): XRVisibilityState {
    return this[P_SESSION].device.visibilityState;
  }

  get frameRate(): number | undefined {
    const host = this[P_SESSION].host;
    if (host) {
      return host.frameRate > 0 ? host.frameRate : undefined;
    }
    return this[P_SESSION].nominalFrameRate;
  }

  get supportedFrameRates(): Float32Array | undefined {
    return this[P_SESSION].host
      ? this[P_SESSION].host.supportedFrameRates
      : this[P_SESSION].supportedFrameRates;
  }

  get renderState(): XRRenderState {
    return this[P_SESSION].renderState;
  }

  get inputSources(): XRInputSourceArray {
    // [SameObject]: one array, refilled on every read, without allocating:
    // an index loop rather than push(...list) (spreading allocates an
    // argument list), and truncateArray rather than `length = 0`.
    const state = this[P_SESSION];
    const array = state.inputSourceArray;
    if (state.ended || state.mode === 'inline') {
      truncateArray(array, 0);
      return array;
    }
    const active = state.activeInputSources;
    const count = active.length;
    for (let i = 0; i < count; i++) {
      array[i] = active[i];
    }
    truncateArray(array, count);
    return array;
  }

  // all tracked sources (the input sources here: one per hand)
  get trackedSources(): XRInputSourceArray {
    return this.inputSources;
  }

  get enabledFeatures(): Array<string> {
    return this[P_SESSION].enabledFeatures;
  }

  get isSystemKeyboardSupported(): boolean {
    return this[P_SESSION].isSystemKeyboardSupported;
  }

  get environmentBlendMode(): XREnvironmentBlendMode {
    return (
      this[P_SESSION].device[P_DEVICE].environmentBlendModes[
        this[P_SESSION].mode
      ] ?? XREnvironmentBlendMode.Opaque
    );
  }

  get interactionMode(): XRInteractionMode {
    return this[P_SESSION].device[P_DEVICE].interactionMode;
  }

  // WebXR Depth Sensing: reading either attribute on a session without depth
  // sensing enabled throws InvalidStateError (pages feature-detect with them)
  get depthUsage(): XRDepthUsage {
    assertDepthEnabled(this);
    return this[P_SESSION].depthSensingUsage;
  }

  get depthDataFormat(): XRDepthDataFormat {
    assertDepthEnabled(this);
    return this[P_SESSION].depthSensingDataFormat;
  }

  updateRenderState(state: XRRenderStateInit = {}): void {
    if (this[P_SESSION].ended) {
      throw new DOMException(
        'XRSession has already ended.',
        'InvalidStateError',
      );
    }

    if (state.baseLayer && state.baseLayer[P_WEBGL_LAYER].session !== this) {
      throw new DOMException(
        'Base layer was created by a different XRSession',
        'InvalidStateError',
      );
    }

    if (
      state.inlineVerticalFieldOfView != null &&
      this[P_SESSION].mode !== 'inline'
    ) {
      throw new DOMException(
        'InlineVerticalFieldOfView must not be set for an immersive session',
        'InvalidStateError',
      );
    }

    if (this[P_SESSION].host) {
      this.updateHostRenderState(state);
      return;
    }

    const compoundStateInit: XRRenderStateInit = {
      // Use nullish coalescing so legitimate 0 values (e.g.
      // inlineVerticalFieldOfView=0) are preserved instead of being dropped.
      baseLayer:
        state.baseLayer ??
        this[P_SESSION].pendingRenderState?.baseLayer ??
        undefined,
      depthFar:
        state.depthFar ??
        this[P_SESSION].pendingRenderState?.depthFar ??
        undefined,
      depthNear:
        state.depthNear ??
        this[P_SESSION].pendingRenderState?.depthNear ??
        undefined,
      inlineVerticalFieldOfView:
        state.inlineVerticalFieldOfView ??
        this[P_SESSION].pendingRenderState?.inlineVerticalFieldOfView ??
        undefined,
    };
    // A 'webgpu' session presents XRGPUBinding projection layers. Other
    // emulated sessions keep `layers` undefined (see XRRenderState).
    if (this[P_SESSION].isWebGPU) {
      const requestedLayers = state.layers;
      if (requestedLayers) {
        for (let i = 0; i < requestedLayers.length; i++) {
          const layer = requestedLayers[i];
          if (!(layer instanceof XRGPUProjectionLayer)) {
            throw new TypeError(
              `updateRenderState: layers[${i}] is not an XRGPUBinding projection layer.`,
            );
          }
          if (layer[P_COMPOSITION_LAYER].session !== this) {
            throw new DOMException(
              `updateRenderState: layers[${i}] belongs to another XRSession.`,
              'InvalidStateError',
            );
          }
        }
      }
      compoundStateInit.layers =
        requestedLayers ?? this[P_SESSION].pendingRenderState?.layers;
    }

    this[P_SESSION].pendingRenderState = new XRRenderState(
      compoundStateInit,
      this[P_SESSION].renderState,
    );
  }

  // Host mode. Checks the WebXR Layers rules for `layers`, then queues the
  // new state on top of any state already queued; it becomes the active
  // render state when the next host frame starts.
  private updateHostRenderState(state: XRRenderStateInit) {
    const requestedLayers = state.layers;
    if (requestedLayers != null) {
      if (state.baseLayer) {
        throw new TypeError(
          'updateRenderState: set either baseLayer or layers, not both.',
        );
      }
      for (let i = 0; i < requestedLayers.length; i++) {
        const candidate = requestedLayers[i];
        if (!(candidate instanceof XRCompositionLayer)) {
          throw new TypeError(
            `updateRenderState: layers[${i}] is not an XRCompositionLayer.`,
          );
        }
        if (candidate[P_COMPOSITION_LAYER].session !== this) {
          throw new DOMException(
            `updateRenderState: layers[${i}] belongs to another XRSession.`,
            'InvalidStateError',
          );
        }
      }
    }
    const queued: XRRenderStateInit = {
      depthNear: state.depthNear,
      depthFar: state.depthFar,
    };
    if (state.passthroughFullyObscured !== undefined) {
      queued.passthroughFullyObscured = !!state.passthroughFullyObscured;
    }
    if (requestedLayers !== undefined) {
      // null means "no layers"
      queued.layers = requestedLayers || [];
    }
    if (state.baseLayer !== undefined) {
      queued.baseLayer = state.baseLayer;
    }
    this[P_SESSION].pendingRenderState = new XRRenderState(
      queued,
      this[P_SESSION].pendingRenderState ?? this[P_SESSION].renderState,
    );
  }

  // the nominal frame rate updates are emulated, no actual update to the
  // display frame rate of the device will be executed
  async updateTargetFrameRate(rate: number): Promise<void> {
    if (this[P_SESSION].host) {
      return this[P_SESSION].host.updateTargetFrameRate(rate);
    }
    return new Promise<void>((resolve, reject) => {
      if (this[P_SESSION].ended) {
        reject(
          new DOMException('XRSession has already ended.', 'InvalidStateError'),
        );
      } else if (!this[P_SESSION].device.supportedFrameRates.includes(rate)) {
        reject(
          new DOMException(
            'Requested frame rate not supported.',
            'InvalidStateError',
          ),
        );
      } else {
        if (this[P_SESSION].nominalFrameRate === rate) {
          console.log(
            `Requested frame rate is the same as the current nominal frame rate, no update made`,
          );
        } else {
          this[P_SESSION].nominalFrameRate = rate;
          this.dispatchEvent(
            new XRSessionEvent('frameratechange', { session: this }),
          );
          console.log(`Nominal frame rate updated to ${rate}`);
        }
        resolve();
      }
    });
  }

  async requestReferenceSpace(
    type: XRReferenceSpaceType,
  ): Promise<XRReferenceSpace> {
    return new Promise<XRReferenceSpace>((resolve, reject) => {
      if (
        this[P_SESSION].ended ||
        !this[P_SESSION].referenceSpaceIsSupported(type)
      ) {
        reject(
          new DOMException(
            'The requested reference space type is not supported.',
            'NotSupportedError',
          ),
        );
        return;
      }
      let referenceSpace: XRReferenceSpace;
      const host = this[P_SESSION].host;
      if (host) {
        const hostSpace = host.createReferenceSpace(type);
        if (!hostSpace) {
          reject(
            new DOMException(
              'The requested reference space type is not supported.',
              'NotSupportedError',
            ),
          );
          return;
        }
        this[P_SESSION].referenceSpaces.push(hostSpace);
        resolve(hostSpace);
        return;
      }
      switch (type) {
        case XRReferenceSpaceType.Viewer:
          referenceSpace = this[P_SESSION].device.viewerSpace;
          break;
        case XRReferenceSpaceType.Local:
          // creating an XRReferenceSpace with the current headset transform in global space
          referenceSpace = new XRReferenceSpace(
            type,
            this[P_SESSION].device[P_DEVICE].globalSpace,
            this[P_SESSION].device.viewerSpace[P_SPACE].offsetMatrix,
          );
          break;
        case XRReferenceSpaceType.LocalFloor:
        case XRReferenceSpaceType.BoundedFloor:
        case XRReferenceSpaceType.Unbounded:
          // TO-DO: add boundary geometry for bounded-floor
          referenceSpace = new XRReferenceSpace(
            type,
            this[P_SESSION].device[P_DEVICE].globalSpace,
          );
          break;
      }
      this[P_SESSION].referenceSpaces.push(referenceSpace);
      resolve(referenceSpace);
    });
  }

  requestAnimationFrame(callback: XRFrameRequestCallback): number {
    if (this[P_SESSION].ended) {
      return 0;
    }
    const frameHandle = ++this[P_SESSION].frameHandle;
    const host = this[P_SESSION].host;
    this[P_SESSION].frameCallbacks.push(
      host
        ? // host mode recycles registrations, so steady frames allocate nothing
          host.frameRequest(frameHandle, callback)
        : {
            handle: frameHandle,
            callback,
            cancelled: false,
          },
    );
    return frameHandle;
  }

  cancelAnimationFrame(handle: number): void {
    // Remove the callback with that handle from the queue
    let callbacks: CallbackData[] | null = this[P_SESSION].frameCallbacks;
    let index = callbacks.findIndex((d) => d && d.handle === handle);
    if (index > -1) {
      callbacks[index].cancelled = true;
      callbacks.splice(index, 1);
    }
    // If cancelAnimationFrame is called from within a frame callback, also check
    // the remaining callbacks for the current frame:
    callbacks = this[P_SESSION].currentFrameCallbacks;
    if (callbacks) {
      index = callbacks.findIndex((d) => d && d.handle === handle);
      if (index > -1) {
        callbacks[index].cancelled = true;
        // Rely on cancelled flag only; don't mutate this array while it's being iterated
      }
    }
  }

  async end(): Promise<void> {
    if (this[P_SESSION].host) {
      return this[P_SESSION].host.end();
    }
    return new Promise((resolve, reject) => {
      if (this[P_SESSION].ended) {
        reject(
          new DOMException('XRSession has already ended.', 'InvalidStateError'),
        );
      } else {
        // Mark the session as ended so the device frameloop early-returns and
        // requestAnimationFrame/updateRenderState behave per spec after end.
        this[P_SESSION].ended = true;
        globalThis.cancelAnimationFrame(this[P_SESSION].deviceFrameHandle!);
        this[P_SESSION].deviceFrameHandle = undefined;
        this[P_SESSION].teardown();

        this.dispatchEvent(new XRSessionEvent('end', { session: this }));
        resolve();
      }
    });
  }

  // anchors
  get persistentAnchors(): Readonly<string[]> {
    const host = this[P_SESSION].host;
    if (host && host.anchors.hosted) {
      return host.anchors.persistentAnchors();
    }
    return Array.from(this[P_SESSION].persistentAnchors.keys());
  }

  restorePersistentAnchor(uuid: string): Promise<XRAnchor> {
    const host = this[P_SESSION].host;
    if (host) {
      const refused = host.anchors.refuse('XRSession.restorePersistentAnchor');
      if (refused) {
        return refused;
      }
      if (host.anchors.hosted) {
        return host.anchors.restore(uuid);
      }
    }
    return new Promise<XRAnchor>((resolve, reject) => {
      if (!this[P_SESSION].persistentAnchors.has(uuid)) {
        reject(
          new DOMException(
            `Persistent anchor with uuid ${uuid} not found.`,
            'InvalidStateError',
          ),
        );
      } else if (this[P_SESSION].ended) {
        reject(
          new DOMException('XRSession has already ended.', 'InvalidStateError'),
        );
      } else {
        const anchor = this[P_SESSION].persistentAnchors.get(uuid)!;
        if (this[P_SESSION].newAnchors.has(anchor)) {
          reject(
            new DOMException(
              `Multiple concurrent attempts detected to restore the anchor with UUID: ${uuid}.`,
              'InvalidStateError',
            ),
          );
        } else {
          this[P_SESSION].trackedAnchors.add(anchor);
          this[P_SESSION].newAnchors.set(anchor, { resolve, reject });
        }
      }
    });
  }

  deletePersistentAnchor(uuid: string): Promise<undefined> {
    const host = this[P_SESSION].host;
    if (host) {
      const refused = host.anchors.refuse('XRSession.deletePersistentAnchor');
      if (refused) {
        return refused;
      }
      if (host.anchors.hosted) {
        return host.anchors.erase(uuid);
      }
    }
    return new Promise<undefined>((resolve, reject) => {
      if (!this[P_SESSION].persistentAnchors.has(uuid)) {
        reject(
          new DOMException(
            `Persistent anchor with uuid ${uuid} not found.`,
            'InvalidStateError',
          ),
        );
      } else {
        const anchor = this[P_SESSION].persistentAnchors.get(uuid)!;
        this[P_SESSION].persistentAnchors.delete(uuid);
        anchor.delete();
        resolve(undefined);
      }
    });
  }

  requestHitTestSource(options: XRHitTestOptionsInit) {
    return new Promise<XRHitTestSource>((resolve, reject) => {
      if (!this[P_SESSION].enabledFeatures.includes('hit-test')) {
        reject(
          new DOMException(
            `WebXR feature "hit-test" is not supported by current session`,
            'NotSupportedError',
          ),
        );
      } else if (this[P_SESSION].ended) {
        reject(
          new DOMException('XRSession has already ended.', 'InvalidStateError'),
        );
      } else if (
        !this[P_SESSION].host &&
        !this[P_SESSION].device[P_DEVICE].sem
      ) {
        // host mode hit-tests the host's scene (host/hit-test.ts)
        reject(
          new DOMException(
            'Synthethic Environment Module required for emulating hit-test',
            'OperationError',
          ),
        );
      } else {
        const xrHitTestSource = new XRHitTestSource(this, options);
        this[P_SESSION].hitTestSources.add(xrHitTestSource);
        resolve(xrHitTestSource);
      }
    });
  }

  /**
   * WebXR Hit Test: a source for transient input sources with the given
   * profile. Results are computed in host mode; an emulated session gets an
   * empty list each frame (its input sources are never transient).
   */
  requestHitTestSourceForTransientInput(
    options: XRTransientInputHitTestOptionsInit,
  ) {
    return new Promise<XRTransientInputHitTestSource>((resolve, reject) => {
      if (!this[P_SESSION].enabledFeatures.includes('hit-test')) {
        reject(
          new DOMException(
            `WebXR feature "hit-test" is not supported by current session`,
            'NotSupportedError',
          ),
        );
      } else if (this[P_SESSION].ended) {
        reject(
          new DOMException('XRSession has already ended.', 'InvalidStateError'),
        );
      } else {
        const source = new XRTransientInputHitTestSource(this, options);
        this[P_SESSION].transientHitTestSources.add(source);
        resolve(source);
      }
    });
  }

  // events
  get onend() {
    return this[P_SESSION].onend!;
  }

  set onend(callback: XRSessionEventHandler) {
    if (this[P_SESSION].onend) {
      this.removeEventListener('end', this[P_SESSION].onend as EventListener);
    }
    this[P_SESSION].onend = callback;
    if (callback) {
      this.addEventListener('end', callback as EventListener);
    }
  }

  get oninputsourceschange() {
    return this[P_SESSION].oninputsourceschange!;
  }

  set oninputsourceschange(callback: XRInputSourcesChangeEventHandler) {
    if (this[P_SESSION].oninputsourceschange) {
      this.removeEventListener(
        'inputsourceschange',
        this[P_SESSION].oninputsourceschange as EventListener,
      );
    }
    this[P_SESSION].oninputsourceschange = callback;
    if (callback) {
      this.addEventListener('inputsourceschange', callback as EventListener);
    }
  }

  get onselect() {
    return this[P_SESSION].onselect!;
  }

  set onselect(callback: XRInputSourceEventHandler) {
    if (this[P_SESSION].onselect) {
      this.removeEventListener(
        'select',
        this[P_SESSION].onselect as EventListener,
      );
    }
    this[P_SESSION].onselect = callback;
    if (callback) {
      this.addEventListener('select', callback as EventListener);
    }
  }

  get onselectstart() {
    return this[P_SESSION].onselectstart!;
  }

  set onselectstart(callback: XRInputSourceEventHandler) {
    if (this[P_SESSION].onselectstart) {
      this.removeEventListener(
        'selectstart',
        this[P_SESSION].onselectstart as EventListener,
      );
    }
    this[P_SESSION].onselectstart = callback;
    if (callback) {
      this.addEventListener('selectstart', callback as EventListener);
    }
  }

  get onselectend() {
    return this[P_SESSION].onselectend!;
  }

  set onselectend(callback: XRInputSourceEventHandler) {
    if (this[P_SESSION].onselectend) {
      this.removeEventListener(
        'selectend',
        this[P_SESSION].onselectend as EventListener,
      );
    }
    this[P_SESSION].onselectend = callback;
    if (callback) {
      this.addEventListener('selectend', callback as EventListener);
    }
  }

  get onsqueeze() {
    return this[P_SESSION].onsqueeze!;
  }

  set onsqueeze(callback: XRInputSourceEventHandler) {
    if (this[P_SESSION].onsqueeze) {
      this.removeEventListener(
        'squeeze',
        this[P_SESSION].onsqueeze as EventListener,
      );
    }
    this[P_SESSION].onsqueeze = callback;
    if (callback) {
      this.addEventListener('squeeze', callback as EventListener);
    }
  }

  get onsqueezestart() {
    return this[P_SESSION].onsqueezestart!;
  }

  set onsqueezestart(callback: XRInputSourceEventHandler) {
    if (this[P_SESSION].onsqueezestart) {
      this.removeEventListener(
        'squeezestart',
        this[P_SESSION].onsqueezestart as EventListener,
      );
    }
    this[P_SESSION].onsqueezestart = callback;
    if (callback) {
      this.addEventListener('squeezestart', callback as EventListener);
    }
  }

  get onsqueezeend() {
    return this[P_SESSION].onsqueezeend!;
  }

  set onsqueezeend(callback: XRInputSourceEventHandler) {
    if (this[P_SESSION].onsqueezeend) {
      this.removeEventListener(
        'squeezeend',
        this[P_SESSION].onsqueezeend as EventListener,
      );
    }
    this[P_SESSION].onsqueezeend = callback;
    if (callback) {
      this.addEventListener('squeezeend', callback as EventListener);
    }
  }

  get onvisibilitychange() {
    return this[P_SESSION].onvisibilitychange!;
  }

  set onvisibilitychange(callback: XRSessionEventHandler) {
    if (this[P_SESSION].onvisibilitychange) {
      this.removeEventListener(
        'visibilitychange',
        this[P_SESSION].onvisibilitychange as EventListener,
      );
    }
    this[P_SESSION].onvisibilitychange = callback;
    if (callback) {
      this.addEventListener('visibilitychange', callback as EventListener);
    }
  }

  get onframeratechange() {
    return this[P_SESSION].onframeratechange!;
  }

  set onframeratechange(callback: XRSessionEventHandler) {
    if (this[P_SESSION].onframeratechange) {
      this.removeEventListener(
        'frameratechange',
        this[P_SESSION].onframeratechange as EventListener,
      );
    }
    this[P_SESSION].onframeratechange = callback;
    if (callback) {
      this.addEventListener('frameratechange', callback as EventListener);
    }
  }
}
