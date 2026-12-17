/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import type {
  WebXRFeature,
  XRDeviceBase as XRDevice,
} from '../device/XRDeviceBase.js';
import {
  XRSession,
  XRSessionInit,
  XRSessionMode,
} from '../session/XRSession.js';

import { P_DEVICE, P_SYSTEM } from '../private.js';
import { negotiateHostDepth } from '../host/depth.js';
import {
  isGazeTrackingFeature,
  supportsGazeTracking,
} from '../device/XRGazeInput.js';

type SessionGrantConfig = {
  resolve: (value: XRSession) => void;
  reject: (reason?: any) => void;
  mode: XRSessionMode;
  options: XRSessionInit;
};

export class XRSystem extends EventTarget {
  [P_SYSTEM]: {
    device: XRDevice;
    activeSession?: XRSession;
    grantSession: (SessionGrantConfig: SessionGrantConfig) => void;
    offeredSessionConfig?: SessionGrantConfig;
  };

  constructor(device: XRDevice) {
    super();
    this[P_SYSTEM] = {
      device,
      grantSession: ({ resolve, reject, mode, options }) => {
        // Check for active sessions and other constraints here
        if (this[P_SYSTEM].activeSession) {
          reject(
            new DOMException(
              'An active XRSession already exists.',
              'InvalidStateError',
            ),
          );
          return;
        }

        // Handle required and optional features
        const { requiredFeatures = [], optionalFeatures = [] } = options;
        const { supportedFeatures } = this[P_SYSTEM].device;
        // a host that declares its depth sensing also needs a usage and a
        // data format the page accepts (WebXR Depth Sensing)
        const hostDepth = this[P_SYSTEM].device[P_DEVICE].host?.depthSensing;
        // A WebGPU XR session renders exclusively through XRGPUBinding /
        // XRGPUProjectionLayer (there is no XRWebGLLayer), so whenever the
        // device supports 'webgpu' and the session requests it, the 'layers'
        // feature must also be accepted for that session without advertising
        // WebGL layers on non-host WebGL sessions.
        const isWebGPUSessionRequest =
          mode !== 'inline' &&
          supportedFeatures.includes('webgpu') &&
          (requiredFeatures.includes('webgpu') ||
            optionalFeatures.includes('webgpu'));
        const isFeatureSupported = (feature: WebXRFeature): boolean =>
          isGazeTrackingFeature(feature)
            ? supportsGazeTracking(supportedFeatures)
            : feature === 'webgpu'
              ? mode !== 'inline' && supportedFeatures.includes(feature)
              : feature === 'layers' && isWebGPUSessionRequest
                ? true
                : supportedFeatures.includes(feature) &&
                  (feature !== 'depth-sensing' ||
                    !hostDepth ||
                    negotiateHostDepth(options.depthSensing, hostDepth) !==
                      null);

        // Check if all required features are supported
        const allRequiredSupported = requiredFeatures.every(isFeatureSupported);
        if (!allRequiredSupported) {
          reject(
            new DOMException(
              'One or more required features are not supported by the device.',
              'NotSupportedError',
            ),
          );
          return;
        }

        // Filter out unsupported optional features
        const supportedOptionalFeatures =
          optionalFeatures.filter(isFeatureSupported);

        // Combine required and supported optional features into enabled features
        const enabledFeatures: WebXRFeature[] = Array.from(
          new Set([
            ...requiredFeatures,
            ...supportedOptionalFeatures,
            'viewer',
            'local',
          ]),
        );

        // Proceed with session creation
        const session = new XRSession(
          this[P_SYSTEM].device,
          mode,
          enabledFeatures,
          options.depthSensing,
        );
        this[P_SYSTEM].activeSession = session;

        // Listen for session end to clear the active session
        session.addEventListener(
          'end',
          () => {
            this[P_SYSTEM].activeSession = undefined;
          },
          { once: true },
        );

        resolve(session);
      },
    };
    // Initialize device change monitoring here if applicable
  }

  isSessionSupported(mode: XRSessionMode): Promise<boolean> {
    return new Promise<boolean>((resolve, _reject) => {
      if (mode === 'inline') {
        // a host only offers inline sessions its config lists
        const device = this[P_SYSTEM].device;
        resolve(
          !device[P_DEVICE].host ||
            device.supportedSessionModes.includes('inline'),
        );
      } else {
        // Check for spatial tracking permission if necessary
        resolve(this[P_SYSTEM].device.supportedSessionModes.includes(mode));
      }
    });
  }

  requestSession(
    mode: XRSessionMode,
    options: XRSessionInit = {},
  ): Promise<XRSession> {
    return new Promise<XRSession>((resolve, reject) => {
      this.isSessionSupported(mode)
        .then((isSupported) => {
          if (!isSupported) {
            reject(
              new DOMException(
                'The requested XRSession mode is not supported.',
                'NotSupportedError',
              ),
            );
            return;
          }

          const sessionGrantConfig = {
            resolve,
            reject,
            mode,
            options,
          };

          this[P_SYSTEM].grantSession(sessionGrantConfig);
        })
        .catch(reject);
    });
  }

  offerSession(
    mode: XRSessionMode,
    options: XRSessionInit = {},
  ): Promise<XRSession> {
    return new Promise<XRSession>((resolve, reject) => {
      this.isSessionSupported(mode)
        .then((isSupported) => {
          if (!isSupported) {
            reject(
              new DOMException(
                'The requested XRSession mode is not supported.',
                'NotSupportedError',
              ),
            );
            return;
          }

          // Reject any previously pending offer so its promise settles
          // instead of being silently orphaned by this newer offer.
          this[P_SYSTEM].offeredSessionConfig?.reject(
            new Error('Offer superseded by a new offerSession call.'),
          );

          this[P_SYSTEM].offeredSessionConfig = {
            resolve,
            reject,
            mode,
            options,
          };
          // A host that enters XR on launch grants the offer right away.
          if (this[P_SYSTEM].device[P_DEVICE].host?.autoGrantOfferedSession) {
            this[P_SYSTEM].device.grantOfferedSession();
          }
        })
        .catch(reject);
    });
  }
}
