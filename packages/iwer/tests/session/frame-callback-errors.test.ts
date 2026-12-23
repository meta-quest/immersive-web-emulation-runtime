/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { XRDevice, XRDeviceConfig } from '../../src/device/XRDevice';
import {
  XREnvironmentBlendMode,
  XRInteractionMode,
  XRSession,
} from '../../src/session/XRSession';
import { XRSystem } from '../../src/initialization/XRSystem';
import { XRWebGLLayer } from '../../src/layers/XRWebGLLayer';
import { metaQuestTouchPlus } from '../../src/device/configs/controller/meta';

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

async function startSession(): Promise<XRSession> {
  const device = new XRDevice(testDeviceConfig, { frameClearEnabled: false });
  const system = new XRSystem(device);
  const session = await system.requestSession('immersive-vr');
  const context = { canvas: document.createElement('canvas') };
  session.updateRenderState({
    baseLayer: new XRWebGLLayer(session, context as any),
  });
  return session;
}

type ReportingGlobal = { reportError?: (error: unknown) => void };

describe('XRSession animation frame callbacks that throw', () => {
  const g = globalThis as ReportingGlobal;
  const hadReportError = Object.prototype.hasOwnProperty.call(g, 'reportError');
  const originalReportError = g.reportError;
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    consoleError.mockRestore();
    if (hadReportError) {
      g.reportError = originalReportError;
    } else {
      delete g.reportError;
    }
  });

  test('report the exception through reportError and keep running the other callbacks', async () => {
    const reportError = jest.fn();
    g.reportError = reportError;
    const session = await startSession();

    const boom = new Error('boom in an XR frame');
    const ran: string[] = [];
    session.requestAnimationFrame(() => {
      ran.push('first');
    });
    session.requestAnimationFrame(() => {
      ran.push('thrower');
      throw boom;
    });
    session.requestAnimationFrame(() => {
      ran.push('last');
    });
    jest.advanceTimersToNextTimer();

    expect(ran).toEqual(['first', 'thrower', 'last']);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(boom);
    expect(consoleError).not.toHaveBeenCalled();

    // The frame loop goes on: a callback requested later still runs.
    let next = 0;
    session.requestAnimationFrame(() => {
      next++;
    });
    jest.advanceTimersToNextTimer();
    expect(next).toBe(1);
    session.end();
  });

  test('reportError fires the global error event', async () => {
    // jsdom's own reportError, when it has one, dispatches the window error event.
    if (typeof originalReportError !== 'function') {
      g.reportError = (error: unknown) => {
        window.dispatchEvent(
          new ErrorEvent('error', {
            error,
            message: String((error as Error)?.message ?? error),
          }),
        );
      };
    }
    const session = await startSession();
    const seen: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      seen.push(event.error);
      event.preventDefault();
    };
    window.addEventListener('error', onError);
    try {
      const boom = new Error('boom for the error event');
      session.requestAnimationFrame(() => {
        throw boom;
      });
      jest.advanceTimersToNextTimer();
      expect(seen).toEqual([boom]);
    } finally {
      window.removeEventListener('error', onError);
      session.end();
    }
  });

  test('fall back to console.error without reportError, or when it throws', async () => {
    delete g.reportError;
    const session = await startSession();
    const boom = new Error('boom without reportError');
    let after = false;
    session.requestAnimationFrame(() => {
      throw boom;
    });
    session.requestAnimationFrame(() => {
      after = true;
    });
    jest.advanceTimersToNextTimer();
    expect(after).toBe(true);
    expect(consoleError).toHaveBeenCalledWith(boom);

    consoleError.mockClear();
    g.reportError = () => {
      throw new Error('reportError broke');
    };
    const boom2 = new Error('boom with a broken reportError');
    session.requestAnimationFrame(() => {
      throw boom2;
    });
    jest.advanceTimersToNextTimer();
    expect(consoleError).toHaveBeenCalledWith(boom2);
    session.end();
  });
});
