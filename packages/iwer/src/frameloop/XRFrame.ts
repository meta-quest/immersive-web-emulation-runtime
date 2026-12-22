/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {
  P_DEVICE,
  P_FRAME,
  P_JOINT_SPACE,
  P_SESSION,
  P_SPACE,
  P_VIEW,
} from '../private.js';
import { XRAnchor, XRAnchorSet } from '../anchors/XRAnchor.js';
import { XRCPUDepthInformation } from '../depth/XRDepthInformation.js';
import { XRWebGLDepthInformation } from '../depth/XRWebGLBinding.js';
import { XREye, XRView } from '../views/XRView.js';
import {
  XRHitTestResult,
  XRHitTestSource,
  XRTransientInputHitTestResult,
  XRTransientInputHitTestSource,
} from '../hittest/XRHitTest.js';
import { XRSpace, XRSpaceUtils } from '../spaces/XRSpace.js';
import { mat4, quat, vec3 } from 'gl-matrix';

import { XRJointPose } from '../pose/XRJointPose.js';
import { XRJointSpace } from '../spaces/XRJointSpace.js';
import { XRMeshSet } from '../meshes/XRMesh.js';
import { XRPlaneSet } from '../planes/XRPlane.js';
import { XRPose } from '../pose/XRPose.js';
import { XRReferenceSpace } from '../spaces/XRReferenceSpace.js';
import { XRRigidTransform } from '../primitives/XRRigidTransform.js';
import { XRSession } from '../session/XRSession.js';
import { XRViewerPose } from '../pose/XRViewerPose.js';
import {
  hostFillPoses,
  hostGetJointPose,
  hostGetPose,
  hostGetViewerPose,
} from '../host/frame.js';

const spaceGlobalMatrix = mat4.create();
const baseSpaceGlobalMatrix = mat4.create();
const baseSpaceGlobalMatrixInverse = mat4.create();

// Scratch reused by getPose; values are copied into the returned pose's
// DOMPointInit literals before the next call, so reuse is safe.
const scratchPosition = vec3.create();
const scratchOrientation = quat.create();

// Hoisted eye lists so getViewerPose doesn't allocate a fresh array per frame.
const INLINE_EYES = [XREye.None];
const STEREO_EYES = [XREye.Left, XREye.Right];

const getOffsetMatrix = (
  offsetMatrix: mat4,
  space: XRSpace,
  baseSpace: XRSpace,
) => {
  XRSpaceUtils.calculateGlobalOffsetMatrix(space, spaceGlobalMatrix);
  XRSpaceUtils.calculateGlobalOffsetMatrix(baseSpace, baseSpaceGlobalMatrix);
  mat4.invert(baseSpaceGlobalMatrixInverse, baseSpaceGlobalMatrix);
  mat4.multiply(offsetMatrix, baseSpaceGlobalMatrixInverse, spaceGlobalMatrix);
};

// A space that cannot be located this frame (a host-driven input that lost
// tracking). Spaces without the flag, including test doubles, count as tracked.
const isUntracked = (space: XRSpace) => space[P_SPACE]?.tracked === false;

export class XRFrame {
  [P_FRAME]: {
    session: XRSession;
    id: number;
    active: boolean;
    animationFrame: boolean;
    predictedDisplayTime: number;
    tempMat4: mat4;
    detectedPlanes: XRPlaneSet;
    detectedMeshes: XRMeshSet;
    trackedAnchors: XRAnchorSet;
    hitTestResultsMap: Map<XRHitTestSource, XRHitTestResult[]>;
    transientHitTestResultsMap: Map<
      XRTransientInputHitTestSource,
      XRTransientInputHitTestResult[]
    >;
    depthDataMap: Map<XREye, XRCPUDepthInformation>;
    gpuDepthDataMap: Map<XREye, XRWebGLDepthInformation>;
  };

  constructor(
    session: XRSession,
    id: number,
    active: boolean,
    animationFrame: boolean,
    predictedDisplayTime: number,
  ) {
    this[P_FRAME] = {
      session,
      id,
      active,
      animationFrame,
      predictedDisplayTime,
      tempMat4: mat4.create(),
      detectedPlanes: new XRPlaneSet(),
      detectedMeshes: new XRMeshSet(),
      trackedAnchors: session[P_SESSION].frameTrackedAnchors,
      hitTestResultsMap: new Map(),
      transientHitTestResultsMap: new Map(),
      depthDataMap: new Map(),
      gpuDepthDataMap: new Map(),
    };
  }

  get session() {
    return this[P_FRAME].session;
  }

  get predictedDisplayTime() {
    return this[P_FRAME].predictedDisplayTime;
  }

  getPose(space: XRSpace, baseSpace: XRSpace): XRPose | null {
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    if (this[P_FRAME].session[P_SESSION].host) {
      return hostGetPose(this, space, baseSpace);
    }
    if (isUntracked(space) || isUntracked(baseSpace)) {
      return null;
    }
    getOffsetMatrix(this[P_FRAME].tempMat4, space, baseSpace);
    mat4.getTranslation(scratchPosition, this[P_FRAME].tempMat4);
    mat4.getRotation(scratchOrientation, this[P_FRAME].tempMat4);
    return new XRPose(
      new XRRigidTransform(
        {
          x: scratchPosition[0],
          y: scratchPosition[1],
          z: scratchPosition[2],
          w: 1.0,
        },
        {
          x: scratchOrientation[0],
          y: scratchOrientation[1],
          z: scratchOrientation[2],
          w: scratchOrientation[3],
        },
      ),
      space[P_SPACE].emulated,
    );
  }

  // Host mode answers null when the viewer pose is unknown this frame; the
  // declared type stays non-null for existing callers.
  getViewerPose(referenceSpace: XRReferenceSpace): XRViewerPose {
    if (!this[P_FRAME].animationFrame) {
      throw new DOMException(
        'getViewerPose can only be called on XRFrame objects passed to XRSession.requestAnimationFrame callbacks.',
        'InvalidStateError',
      );
    }
    const session = this[P_FRAME].session;
    if (session[P_SESSION].host) {
      if (!this[P_FRAME].active) {
        throw new DOMException(
          'XRFrame access outside the callback that produced it is invalid.',
          'InvalidStateError',
        );
      }
      return hostGetViewerPose(this, referenceSpace) as XRViewerPose;
    }
    const device = session[P_SESSION].device;
    const pose = this.getPose(device.viewerSpace, referenceSpace)!;
    const eyes =
      session[P_SESSION].mode === 'inline' ? INLINE_EYES : STEREO_EYES;

    // index loops, no closures: a closure capturing locals makes V8 allocate
    // a context on every call of this method, the host path included
    const views: XRView[] = [];
    for (let i = 0; i < eyes.length; i++) {
      const eye = eyes[i];
      const viewSpace = device.viewSpaces[eye];
      const viewPose = this.getPose(viewSpace, referenceSpace)!;
      const projectionMatrix = session[P_SESSION].getProjectionMatrix(eye);
      const view = new XRView(
        eye,
        new Float32Array(projectionMatrix),
        viewPose.transform,
        session,
        this,
      );
      views.push(view);
    }

    return new XRViewerPose(pose.transform, views, false);
  }

  getJointPose(joint: XRJointSpace, baseSpace: XRSpace): XRJointPose | null {
    if (this[P_FRAME].session[P_SESSION].host) {
      if (!this[P_FRAME].active) {
        throw new DOMException(
          'XRFrame access outside the callback that produced it is invalid.',
          'InvalidStateError',
        );
      }
      return hostGetJointPose(this, joint, baseSpace);
    }
    const xrPose = this.getPose(joint, baseSpace);
    if (!xrPose) {
      return null;
    }
    const radius = joint[P_JOINT_SPACE].radius;
    return new XRJointPose(xrPose.transform, radius, false);
  }

  fillJointRadii(jointSpaces: XRJointSpace[], radii: Float32Array) {
    // converting from sequence type to array; an array is only read, so it
    // is used as it is (no copy per call)
    if (!Array.isArray(jointSpaces)) {
      jointSpaces = Array.from(jointSpaces);
    }
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    if (jointSpaces.length > radii.length) {
      throw new DOMException(
        'The length of jointSpaces is larger than the number of elements in radii',
        'TypeError',
      );
    }
    let allValid = true;
    for (let offset = 0; offset < jointSpaces.length; offset++) {
      if (
        !jointSpaces[offset][P_JOINT_SPACE].radius ||
        isUntracked(jointSpaces[offset])
      ) {
        radii[offset] = NaN;
        allValid = false;
      } else {
        radii[offset] = jointSpaces[offset][P_JOINT_SPACE].radius;
      }
    }
    return allValid;
  }

  fillPoses(spaces: XRSpace[], baseSpace: XRSpace, transforms: Float32Array) {
    if (this[P_FRAME].session[P_SESSION].host && Array.isArray(spaces)) {
      // host mode: no sequence copy per call
      if (!this[P_FRAME].active) {
        throw new DOMException(
          'XRFrame access outside the callback that produced it is invalid.',
          'InvalidStateError',
        );
      }
      if (spaces.length * 16 > transforms.length) {
        throw new DOMException(
          'The length of spaces multiplied by 16 is larger than the number of elements in transforms',
          'TypeError',
        );
      }
      return hostFillPoses(spaces, baseSpace, transforms);
    }
    // converting from sequence type to array
    spaces = Array.from(spaces);
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    if (spaces.length * 16 > transforms.length) {
      throw new DOMException(
        'The length of spaces multiplied by 16 is larger than the number of elements in transforms',
        'TypeError',
      );
    }
    if (this[P_FRAME].session[P_SESSION].host) {
      return hostFillPoses(spaces, baseSpace, transforms);
    }
    let allValid = true;
    const baseUntracked = isUntracked(baseSpace);
    const tempMat4 = this[P_FRAME].tempMat4;
    for (let i = 0; i < spaces.length; i++) {
      const space = spaces[i];
      if (baseUntracked || isUntracked(space)) {
        transforms.fill(NaN, i * 16, i * 16 + 16);
        allValid = false;
        continue;
      }
      getOffsetMatrix(tempMat4, space, baseSpace);
      transforms.set(tempMat4, i * 16);
    }
    return allValid;
  }

  get detectedPlanes() {
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    return this[P_FRAME].detectedPlanes;
  }

  get detectedMeshes() {
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    return this[P_FRAME].detectedMeshes;
  }

  get trackedAnchors() {
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    return this[P_FRAME].trackedAnchors;
  }

  createAnchor(pose: XRRigidTransform, space: XRSpace) {
    const host = this[P_FRAME].session[P_SESSION].host;
    if (host && this[P_FRAME].active) {
      // host mode: the session must have enabled anchors; with the host's
      // anchor hooks the anchor is the host's
      const refused = host.anchors.refuse('XRFrame.createAnchor');
      if (refused) {
        return refused;
      }
      if (host.anchors.hosted) {
        return host.anchors.create(pose, space);
      }
    }
    return new Promise<XRAnchor>((resolve, reject) => {
      if (!this[P_FRAME].active) {
        reject(
          new DOMException(
            'XRFrame access outside the callback that produced it is invalid.',
            'InvalidStateError',
          ),
        );
      } else {
        const globalSpace =
          this[P_FRAME].session[P_SESSION].device[P_DEVICE].globalSpace;
        const tempSpace = new XRSpace(space, pose.matrix);
        const globalOffsetMatrix =
          XRSpaceUtils.calculateGlobalOffsetMatrix(tempSpace);
        const anchorSpace = new XRSpace(globalSpace, globalOffsetMatrix);
        const anchor = new XRAnchor(anchorSpace, this[P_FRAME].session);
        this[P_FRAME].session[P_SESSION].trackedAnchors.add(anchor);
        this[P_FRAME].session[P_SESSION].newAnchors.set(anchor, {
          resolve,
          reject,
        });
      }
    });
  }

  getHitTestResults(hitTestSource: XRHitTestSource) {
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    } else if (!this[P_FRAME].hitTestResultsMap.has(hitTestSource)) {
      throw new DOMException(
        'Requested hit test results are not available for current frame.',
        'InvalidStateError',
      );
    } else {
      return [...this[P_FRAME].hitTestResultsMap.get(hitTestSource)!];
    }
  }

  getHitTestResultsForTransientInput(
    hitTestSource: XRTransientInputHitTestSource,
  ) {
    if (!this[P_FRAME].active) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    const results = this[P_FRAME].transientHitTestResultsMap.get(hitTestSource);
    if (results) {
      return [...results];
    }
    // a cancelled source has no results (Chromium: InvalidStateError); one
    // made after this frame's hit tests ran has none yet
    if (
      !this[P_FRAME].session[P_SESSION].transientHitTestSources.has(
        hitTestSource,
      )
    ) {
      throw new DOMException(
        'The hit test source was cancelled.',
        'InvalidStateError',
      );
    }
    return [];
  }

  // WebXR Depth Sensing "obtain depth information": NotSupportedError without
  // depth sensing, InvalidStateError outside an animation frame callback or
  // for a session whose depthUsage is not 'cpu-optimized'
  getDepthInformation(view: XRView): XRCPUDepthInformation | null {
    const session = this[P_FRAME].session[P_SESSION];
    if (!session.enabledFeatures.includes('depth-sensing')) {
      throw new DOMException(
        'depth-sensing feature is not enabled on this session.',
        'NotSupportedError',
      );
    }
    if (!this[P_FRAME].active || !this[P_FRAME].animationFrame) {
      throw new DOMException(
        'XRFrame access outside the callback that produced it is invalid.',
        'InvalidStateError',
      );
    }
    if (session.depthSensingUsage !== 'cpu-optimized') {
      throw new DOMException(
        "XRFrame.getDepthInformation requires depthUsage 'cpu-optimized'; this session's is 'gpu-optimized' (use XRWebGLBinding.getDepthInformation).",
        'InvalidStateError',
      );
    }
    return this[P_FRAME].depthDataMap.get(view[P_VIEW].eye) ?? null;
  }
}
